import { createHmac } from "node:crypto";
import { http, pg, URL } from "./env.js";

/**
 * Invariant checker: recounts every invariant from each service's own data (read-only) and the
 * simulators' ledgers. Global, not per scenario: it audits the whole running system.
 */
export type Check = { invariant: string; status: "PASS" | "FAIL" | "N/A"; detail: string };

const one = async <T = any>(db: string, q: string, p: unknown[] = []) => (await pg(db).query(q, p)).rows[0] as T;
const rows = async <T = any>(db: string, q: string, p: unknown[] = []) => (await pg(db).query(q, p)).rows as T[];

async function i1(): Promise<Check> {
  // Gateway side (the money that actually moved): net exam-fee charges per applicant must be ≤ 1.
  const ledger = (await http("GET", `${URL.gw}/sim/ledger`)).json as { charges: { attemptId: string }[]; refunds: { attemptId: string; status?: string }[] };
  const attempts = await rows<{ id: string; applicant_id: string; purpose: string }>("payment", `select id, applicant_id, purpose from payment_attempts`);
  const byId = new Map(attempts.map((a) => [a.id, a]));
  const net = new Map<string, number>();
  for (const c of ledger.charges) { const a = byId.get(c.attemptId); if (a?.purpose === "exam_fee") net.set(a.applicant_id, (net.get(a.applicant_id) ?? 0) + 1); }
  for (const r of ledger.refunds) { const a = byId.get(r.attemptId); if (a?.purpose === "exam_fee") net.set(a.applicant_id, (net.get(a.applicant_id) ?? 0) - 1); }
  const over = [...net].filter(([, n]) => n > 1);
  const unknown = ledger.charges.filter((c) => !byId.has(c.attemptId)).length;
  // Our side: never two settled (paid) attempts kept for one fee.
  const dbSide = await one<{ n: number }>("payment", `select count(*)::int n from (select applicant_id from payment_attempts
    where purpose = 'exam_fee' and status = 'succeeded' group by applicant_id having count(*) -
      (select count(*) from refunds r join payment_attempts p2 on p2.id = r.attempt_id where p2.applicant_id = payment_attempts.applicant_id and r.status = 'refunded') > 1) x`);
  const ok = !over.length && !unknown && dbSide.n === 0;
  return { invariant: "1 fee charged at most once", status: ok ? "PASS" : "FAIL",
    detail: `${net.size} applicants charged at gateway; ${over.length} net >1; ${unknown} charges unknown to payment; ${dbSide.n} double-kept in payment DB (objection refunds: not built)` };
}

async function i2(): Promise<Check> {
  const bad = await rows("registration", `
    select a.run_id, a.centre_code, a.shift, count(*) n, c.seats_per_shift cap,
      count(*) filter (where a.seat_type = 'ground') g, c.ground_seats_per_shift gcap
    from allocations a join centres c on c.code = a.centre_code
    group by 1, 2, 3, c.seats_per_shift, c.ground_seats_per_shift
    having count(*) > c.seats_per_shift or count(*) filter (where a.seat_type = 'ground') > c.ground_seats_per_shift`);
  const access = await one<{ n: number }>("registration", `
    select count(*)::int n from allocations a join applications p on p.id = a.applicant_id
    where (p.needs_ground_floor or p.needs_scribe) and a.seat_type <> 'ground'`);
  const runs = await one<{ n: number }>("registration", `select count(*)::int n from allocation_runs where status = 'completed'`);
  return { invariant: "2 no centre/shift over capacity", status: bad.length || access.n ? "FAIL" : "PASS",
    detail: `${runs.n} completed runs checked; ${bad.length} over-full centre-shifts; ${access.n} accessibility needs unmet` };
}

async function i3(): Promise<Check> {
  const dup = await one<{ n: number }>("registration", `select count(*)::int n from (select run_id, applicant_id from allocations group by 1, 2 having count(*) > 1) x`);
  // Same input → same output, across every completed run ever.
  const diverged = await rows("registration", `select input_hash, count(distinct output_hash) n from allocation_runs
    where status = 'completed' group by 1 having count(distinct output_hash) > 1`);
  // Everyone who was settled when the latest run read its input got exactly one seat or is counted unallocated.
  const latest = await one<{ id: string; allocated: number; unallocated: number }>("registration",
    `select id, allocated, unallocated from allocation_runs where status = 'completed' order by completion_seq desc nulls last limit 1`);
  let seats = 0;
  if (latest) seats = (await one<{ n: number }>("registration", `select count(*)::int n from allocations where run_id = $1`, [latest.id])).n;
  const ok = dup.n === 0 && !diverged.length && (!latest || seats === latest.allocated);
  return { invariant: "3 one seat each; rerun identical", status: ok ? "PASS" : "FAIL",
    detail: `${dup.n} applicants with >1 seat in a run; ${diverged.length} inputs with differing outputs; latest run seats ${seats} vs recorded ${latest?.allocated ?? "-"}` };
}

async function i4(): Promise<Check> {
  const scan = await rows<{ sheet_id: string; version: number; exam: string }>("scan", `select sheet_id, version, exam from sheets`);
  const events = await one<{ n: number; dup: number }>("scan", `
    select count(*)::int n, count(*) filter (where c > 1)::int dup from (
      select envelope->'payload'->>'sheetId' s, coalesce((envelope->'payload'->>'sheetVersion')::int, 1) v, count(*) c
      from outbox where routing_key = 'sheet.received.v1' group by 1, 2) x`);
  const unpublished = await one<{ n: number }>("scan", `select count(*)::int n from outbox where published_at is null and created_at < now() - interval '2 minutes'`);
  const scoring = new Map((await rows<{ sheet_id: string; sheet_version: number }>("scoring", `select sheet_id, sheet_version from sheets`)).map((r) => [r.sheet_id, r.sheet_version]));
  const lost = scan.filter((s) => (scoring.get(s.sheet_id) ?? 0) < s.version);
  const twice = await one<{ n: number }>("scoring", `select count(*)::int n from (select sheet_id, sheet_version, key_version from scores group by 1, 2, 3 having count(*) > 1) x`);
  const pending = await one<{ n: number }>("scoring", `
    select count(*)::int n from sheets s where s.status = 'read' and not exists (select 1 from scores c where c.sheet_id = s.sheet_id
      and c.sheet_version = s.sheet_version and c.key_version = (select max(version) from answer_keys k where k.exam = s.exam and k.shift = s.shift))
      and exists (select 1 from answer_keys k where k.exam = s.exam and k.shift = s.shift)`);
  const ok = !lost.length && events.dup === 0 && events.n === scan.length + (await one<{ n: number }>("scan", `select coalesce(sum(version - 1), 0)::int n from sheets`)).n && twice.n === 0;
  return { invariant: "4 no sheet lost or scored twice", status: ok ? "PASS" : "FAIL",
    detail: `${scan.length} sheets held by scan; ${events.n} sheet.received (${events.dup} duplicated); ${lost.length} not (yet) in scoring${lost.length ? ` e.g. ${lost[0]!.sheet_id}` : ""}; ${twice.n} scored twice; ${pending.n} awaiting re-score; ${unpublished.n} stale unpublished events` };
}

async function i5(): Promise<Check> {
  const broken = await one<{ n: number; total: number }>("scoring", `
    select count(*) filter (where s.sheet_id is null or k.version is null or n.version is null or c.sheet_id is null)::int n, count(*)::int total
    from normalised_marks m
    left join sheets s on s.sheet_id = m.sheet_id
    left join answer_keys k on k.exam = m.exam and k.shift = m.shift and k.version = m.key_version
    left join normalisations n on n.exam = m.exam and n.version = m.version
    left join scores c on c.sheet_id = m.sheet_id and c.sheet_version = m.sheet_version and c.key_version = m.key_version`);
  const keys = new Set((await rows<{ k: string }>("scan", `select sheet_id || ':' || object_key k from sheets`)).map((r) => r.k));
  const images = await rows<{ k: string }>("scoring", `select distinct s.sheet_id || ':' || s.object_key k from normalised_marks m join sheets s on s.sheet_id = m.sheet_id`);
  const noImage = images.filter((r) => !keys.has(r.k)).length;
  return { invariant: "5 marks trace to image, key, normalisation", status: broken.n || noImage ? "FAIL" : "PASS",
    detail: `${broken.total} normalised marks; ${broken.n} with a broken link; ${noImage} whose sheet image is not the one scan holds` };
}

async function i8(): Promise<Check> {
  const two = await one<{ n: number }>("admitcard", `select count(*)::int n from (select applicant_id from admit_cards where status = 'valid' group by 1 having count(*) > 1) x`);
  const rel = await one<{ missing: number; total: number }>("admitcard", `
    select count(*) filter (where c.id is null)::int missing, count(*)::int total from card_requests r
    join releases l on l.id = r.release_id and l.seq = (select max(seq) from releases where status = 'enqueued')
    left join admit_cards c on c.applicant_id = r.applicant_id and c.status = 'valid' and c.run_id = l.run_id
    where r.status = 'ready'`);
  // Replaced/revoked cards must verify as invalid through the public QR endpoint (sample).
  const old = await rows<{ id: string }>("admitcard", `select id from admit_cards where status <> 'valid' order by created_at desc limit 20`);
  const secret = process.env.QR_SECRET ?? "dev-qr-secret";
  let shownValid = 0;
  for (const c of old) {
    const token = `${c.id}.${createHmac("sha256", secret).update(c.id).digest("base64url").slice(0, 22)}`; // same as admitcard signToken
    const r = await http("GET", `${URL.admit}/verify/${token}`);
    if (r.json?.valid === true) shownValid++;
  }
  return { invariant: "8 replaced cards invalid everywhere", status: two.n || shownValid || rel.missing ? "FAIL" : "PASS",
    detail: `${two.n} applicants with >1 valid card; ${rel.missing}/${rel.total} ready requests of the latest release without a valid card; ${shownValid}/${old.length} replaced or revoked cards verified as valid` };
}

const notYet = (invariant: string, block: string): Check => ({ invariant, status: "N/A", detail: `not built yet (${block})` });

export async function checkInvariants(): Promise<Check[]> {
  const run = async (f: () => Promise<Check>, name: string) => f().catch((err: Error) => ({ invariant: name, status: "FAIL" as const, detail: `checker error: ${err.message}` }));
  return [
    await run(i1, "1"), await run(i2, "2"), await run(i3, "3"), await run(i4, "4"), await run(i5, "5"),
    notYet("6 publish only when all scored; nobody early", "results, R1"),
    notYet("7 corrections are numbered revisions", "results, R1"),
    await run(i8, "8"),
    notYet("9 notified once per channel", "notifications, N1"),
    notYet("10 nobody sees another's data", "auth, A1"),
  ];
}

export function printChecks(checks: Check[]) {
  const w = Math.max(...checks.map((c) => c.invariant.length));
  for (const c of checks) console.log(`${c.status.padEnd(4)}  ${c.invariant.padEnd(w)}  ${c.detail}`);
  return checks.every((c) => c.status !== "FAIL");
}
