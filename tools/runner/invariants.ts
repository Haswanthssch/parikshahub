import { createHmac } from "node:crypto";
import { meritHash } from "../../services/results/src/merit.js";
import { http, login, pg, redis, URL } from "./env.js";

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
  // Our side: per applicant, exam-fee money taken (succeeded or being refunded as a duplicate) minus refunds done.
  const dbSide = await one<{ n: number }>("payment", `select count(*)::int n from (
    select p.applicant_id from payment_attempts p where p.purpose = 'exam_fee' and p.status in ('succeeded', 'duplicate_refunding')
    group by p.applicant_id having count(*) - (select count(*) from refunds r join payment_attempts p2 on p2.id = r.attempt_id
      where p2.applicant_id = p.applicant_id and p2.purpose = 'exam_fee' and r.status = 'refunded') > 1) x`);
  const succeeded = (await one<{ n: number }>("payment", `select count(*)::int n from payment_attempts where purpose = 'exam_fee' and status = 'succeeded'`)).n;
  // Objections (scenario 9): every upheld objection's fee refunded exactly once, rejected ones never.
  const decided = await rows<{ id: string; status: string; attempt_id: string; old: boolean }>("scoring",
    `select id, status, attempt_id, decided_at < now() - interval '2 minutes' old from objections where status in ('upheld', 'rejected')`);
  const objRefunds = new Map((await rows<{ attempt_id: string; status: string }>("payment",
    `select attempt_id, status from refunds where reason = 'objection_upheld'`)).map((r) => [r.attempt_id, r.status]));
  const upheld = decided.filter((o) => o.status === "upheld");
  const upheldAttempts = new Set(upheld.map((o) => o.attempt_id));
  const late = upheld.filter((o) => o.old && objRefunds.get(o.attempt_id) !== "refunded").length; // >2 min: not just in flight
  const inFlight = upheld.filter((o) => !o.old && objRefunds.get(o.attempt_id) !== "refunded").length;
  const wrong = [...objRefunds.keys()].filter((a) => !upheldAttempts.has(a)).length; // refunded without an upheld decision
  // Gateway side: per objection, charges minus refunds is 0 or 1 (0 once upheld and refunded); no attempt refunded twice.
  const objNet = new Map<string, number>(), refundsPerAttempt = new Map<string, number>();
  for (const c of ledger.charges) { const a = byId.get(c.attemptId); if (a?.purpose === "objection") objNet.set(a.applicant_id, (objNet.get(a.applicant_id) ?? 0) + 1); }
  for (const r of ledger.refunds) {
    const a = byId.get(r.attemptId);
    if (a?.purpose !== "objection") continue;
    objNet.set(a.applicant_id, (objNet.get(a.applicant_id) ?? 0) - 1);
    refundsPerAttempt.set(r.attemptId, (refundsPerAttempt.get(r.attemptId) ?? 0) + 1);
  }
  const objOff = [...objNet.values()].filter((n) => n < 0 || n > 1).length;
  const twice = [...refundsPerAttempt.values()].filter((n) => n > 1).length;
  // Only objections the ledger still knows (it is emptied by /sim/reset).
  const upheldCharged = upheld.filter((o) => o.old && objNet.has(o.id) && objNet.get(o.id) !== 0).length;
  const ok = !over.length && !unknown && dbSide.n === 0 && !late && !wrong && !objOff && !twice && !upheldCharged;
  // The gateway ledger is in the simulator's memory: /sim/reset or a restart empties it.
  const gwNote = ledger.charges.length === 0 && succeeded > 0 ? " (gateway ledger was reset: gateway side unchecked)" : "";
  return { invariant: "1 fee charged at most once; upheld objection refunded once", status: ok ? "PASS" : "FAIL",
    detail: `gateway: ${net.size} applicants charged, ${over.length} net >1, ${unknown} charges unknown to payment${gwNote}; payment DB: ${dbSide.n} applicants with >1 kept; ` +
      `objections: ${upheld.length} upheld (${late} not refunded after 2 min, ${inFlight} in flight), ${decided.length - upheld.length} rejected, ${wrong} refunds without an upheld decision; ` +
      `gateway: ${objNet.size} objections charged, ${objOff} net not 0/1, ${twice} attempts refunded twice, ${upheldCharged} upheld still net charged` };
}

async function i2(): Promise<Check> {
  // Seats: against each run's own capacity snapshot (seat_usage), never the centre's current row.
  const bad = await rows("registration", `
    select a.run_id, a.centre_code, a.shift, count(*) n, u.capacity from allocations a
    join seat_usage u on u.run_id = a.run_id and u.centre_code = a.centre_code and u.shift = a.shift
    group by 1, 2, 3, u.capacity having count(*) > u.capacity`);
  const noSnapshot = await one<{ n: number }>("registration", `select count(*)::int n from (select distinct a.run_id, a.centre_code, a.shift from allocations a
    where not exists (select 1 from seat_usage u where u.run_id = a.run_id and u.centre_code = a.centre_code and u.shift = a.shift)) x`);
  // Ground-floor seats and scribe slots: against the same run snapshot.
  const sub = await rows("registration", `
    select a.run_id, a.centre_code, a.shift from allocations a
    join seat_usage u on u.run_id = a.run_id and u.centre_code = a.centre_code and u.shift = a.shift
    join applications p on p.id = a.applicant_id
    group by 1, 2, 3, u.ground_capacity, u.scribe_capacity
    having count(*) filter (where a.seat_type = 'ground') > u.ground_capacity or count(*) filter (where p.needs_scribe) > u.scribe_capacity`);
  const access = await one<{ n: number }>("registration", `
    select count(*)::int n from allocations a join applications p on p.id = a.applicant_id
    where (p.needs_ground_floor or p.needs_scribe) and a.seat_type <> 'ground'`);
  const runs = await one<{ n: number }>("registration", `select count(*)::int n from allocation_runs where status = 'completed'`);
  return { invariant: "2 no centre/shift over capacity", status: bad.length || noSnapshot.n || sub.length || access.n ? "FAIL" : "PASS",
    detail: `${runs.n} completed runs; ${bad.length} over-full centre-shifts (vs run snapshot); ${noSnapshot.n} without a snapshot; ${sub.length} over ground/scribe limits; ${access.n} accessibility needs unmet` };
}

async function i3(): Promise<Check> {
  const dup = await one<{ n: number }>("registration", `select count(*)::int n from (select run_id, applicant_id from allocations group by 1, 2 having count(*) > 1) x`);
  // Same input → same output, across every completed run ever.
  const diverged = await rows("registration", `select input_hash, count(distinct output_hash) n from allocation_runs
    where status = 'completed' group by 1 having count(distinct output_hash) > 1`);
  // Everyone who was settled when the latest run read its input got exactly one seat or is counted unallocated.
  const latest = await one<{ id: string; allocated: number; unallocated: number; seq: number | null }>("registration",
    `select id, allocated, unallocated, settled_seq_at_request seq from allocation_runs where status = 'completed' order by completion_seq desc nulls last limit 1`);
  let detail = "no completed run";
  let ok = dup.n === 0 && !diverged.length;
  if (latest) {
    const seats = (await one<{ n: number }>("registration", `select count(*)::int n from allocations where run_id = $1`, [latest.id])).n;
    const unsettled = (await one<{ n: number }>("registration", `select count(*)::int n from allocations a join applications p on p.id = a.applicant_id where a.run_id = $1 and not p.fee_settled`, [latest.id])).n;
    // Everyone settled before the run was requested is in its input: seated, or on its unallocated list (never dropped).
    const listed = (await one<{ n: number }>("registration", `select count(*)::int n from unallocated where run_id = $1`, [latest.id])).n;
    const dropped = latest.seq == null ? null : (await one<{ n: number }>("registration", `select count(*)::int n from applications p
      where p.fee_settled and p.fee_settled_seq <= $2 and not exists (select 1 from allocations a where a.run_id = $1 and a.applicant_id = p.id)
        and not exists (select 1 from unallocated u where u.run_id = $1 and u.applicant_id = p.id)`, [latest.id, latest.seq])).n;
    ok = ok && seats === latest.allocated && listed === latest.unallocated && unsettled === 0 && (dropped == null || dropped === 0);
    detail = `latest run: ${seats} seated (recorded ${latest.allocated}), ${listed} listed unallocated (recorded ${latest.unallocated}), ${unsettled} seated without a settled fee, ${dropped ?? "?"} settled before the request but neither seated nor listed`;
  }
  return { invariant: "3 one seat each; rerun identical", status: ok ? "PASS" : "FAIL",
    detail: `${dup.n} applicants with >1 seat in a run; ${diverged.length} inputs with differing outputs; ${detail}` };
}

async function i4(): Promise<Check> {
  const scan = await rows<{ sheet_id: string; version: number; exam: string; settled: boolean }>("scan",
    `select sheet_id, version, exam, received_at < now() - interval '2 minutes' settled from sheets`);
  const events = await one<{ n: number; dup: number }>("scan", `
    select count(*)::int n, count(*) filter (where c > 1)::int dup from (
      select envelope->'payload'->>'sheetId' s, coalesce((envelope->'payload'->>'sheetVersion')::int, 1) v, count(*) c
      from outbox where routing_key = 'sheet.received.v1' group by 1, 2) x`);
  const unpublished = await one<{ n: number }>("scan", `select count(*)::int n from outbox where published_at is null and created_at < now() - interval '2 minutes'`);
  const scoring = new Map((await rows<{ sheet_id: string; sheet_version: number }>("scoring", `select sheet_id, sheet_version from sheets`)).map((r) => [r.sheet_id, r.sheet_version]));
  // Lost = scan has held it for over 2 minutes and scoring still has not got it (younger ones may be in flight).
  const behind = scan.filter((s) => (scoring.get(s.sheet_id) ?? 0) < s.version);
  const lost = behind.filter((s) => s.settled);
  // Counted twice where it matters: one candidate or sheet appearing twice in one normalisation.
  const twice = await one<{ n: number }>("scoring", `select count(*)::int n from (select exam, version, sheet_id from normalised_marks group by 1, 2, 3 having count(*) > 1) x`);
  const pending = await one<{ n: number }>("scoring", `
    select count(*)::int n from sheets s where s.status = 'read' and not exists (select 1 from scores c where c.sheet_id = s.sheet_id
      and c.sheet_version = s.sheet_version and c.key_version = (select max(version) from answer_keys k where k.exam = s.exam and k.shift = s.shift))
      and exists (select 1 from answer_keys k where k.exam = s.exam and k.shift = s.shift)`);
  const ok = !lost.length && events.dup === 0 && events.n === scan.length + (await one<{ n: number }>("scan", `select coalesce(sum(version - 1), 0)::int n from sheets`)).n && twice.n === 0;
  return { invariant: "4 no sheet lost or scored twice", status: ok ? "PASS" : "FAIL",
    detail: `${scan.length} sheets held by scan; ${events.n} sheet.received (${events.dup} duplicated); ${lost.length} lost (held >2 min, not in scoring)${lost.length ? ` e.g. ${lost[0]!.sheet_id}` : ""}, ${behind.length - lost.length} in flight; ${twice.n} sheets twice in one normalisation; info only: ${pending.n} awaiting re-score, ${unpublished.n} unpublished >2 min` };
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
  // Scoring keeps the current version's image key; check marks made from that version.
  const images = await rows<{ k: string }>("scoring", `select distinct s.sheet_id || ':' || s.object_key k from normalised_marks m join sheets s on s.sheet_id = m.sheet_id and s.sheet_version = m.sheet_version`);
  const noImage = images.filter((r) => !keys.has(r.k)).length;
  return { invariant: "5 marks trace to image, key, normalisation", status: broken.n || noImage ? "FAIL" : "PASS",
    detail: `${broken.total} normalised marks; ${broken.n} with a broken link; ${noImage} whose sheet image is not the one scan holds` };
}

async function i8(): Promise<Check> {
  const rel = await one<{ missing: number; total: number }>("admitcard", `
    select count(*) filter (where c.id is null)::int missing, count(*)::int total from card_requests r
    join releases l on l.id = r.release_id and l.seq = (select max(seq) from releases where status = 'enqueued')
    left join admit_cards c on c.applicant_id = r.applicant_id and c.status = 'valid' and c.run_id = l.run_id
    where r.status = 'ready'`);
  // Replaced/revoked cards must verify as invalid through the public QR endpoint (sample).
  const old = await rows<{ id: string }>("admitcard", `select id from admit_cards where status <> 'valid' order by random() limit 50`);
  const [good] = await rows<{ id: string }>("admitcard", `select id from admit_cards where status = 'valid' order by random() limit 1`);
  const secret = process.env.QR_SECRET ?? "dev-qr-secret";
  // Positive control: a valid card must verify as valid, or the checker's secret is wrong and "invalid" proves nothing.
  const tok = (id: string) => `${id}.${createHmac("sha256", secret).update(id).digest("base64url").slice(0, 22)}`;
  const control = good ? (await http("GET", `${URL.admit}/verify/${tok(good.id)}`)).json?.valid === true : true;
  let shownValid = 0;
  for (const c of old) {
    const token = `${c.id}.${createHmac("sha256", secret).update(c.id).digest("base64url").slice(0, 22)}`; // same as admitcard signToken
    const r = await http("GET", `${URL.admit}/verify/${token}`);
    if (r.json?.valid === true) shownValid++;
  }
  return { invariant: "8 replaced cards invalid everywhere", status: shownValid || rel.missing || !control ? "FAIL" : "PASS",
    detail: `${rel.missing}/${rel.total} ready requests of the latest release without a valid card; ${shownValid}/${old.length} replaced or revoked cards (random sample) verified as valid; positive control ${control ? "ok" : "FAILED (QR secret mismatch?)"}; >1 valid card per candidate is impossible (DB index)` };
}

type Revision = { exam: string; revision: number; normalisation_version: number; publish_at: Date; requested_at: Date; reason: string; status: string; candidates: number | null; merit_hash: string | null };
const revisionsOf = () => rows<Revision>("results", `select * from revisions order by exam, revision`);

/** Invariant 6: every revision came from final keys and the then-latest normalisation, with every scored sheet in it; nobody sees one early. */
async function i6(): Promise<Check> {
  const revs = await revisionsOf();
  const bad: string[] = [];
  for (const r of revs) {
    const [n] = await rows<{ key_versions: Record<string, number>; created_at: Date }>("scoring", `select key_versions, created_at from normalisations where exam = $1 and version = $2`, [r.exam, r.normalisation_version]);
    if (!n) { bad.push(`${r.exam} r${r.revision}: normalisation v${r.normalisation_version} missing`); continue; }
    for (const [shift, v] of Object.entries(n.key_versions)) {
      const [k] = await rows<{ finalised_at: Date | null }>("scoring", `select finalised_at from answer_keys where exam = $1 and shift = $2 and version = $3`, [r.exam, Number(shift), v]);
      if (!k?.finalised_at || k.finalised_at > r.requested_at) bad.push(`${r.exam} r${r.revision}: shift ${shift} key v${v} was not final when publication was requested`);
    }
    const [newer] = await rows("scoring", `select version from normalisations where exam = $1 and version > $2 and created_at < $3 limit 1`, [r.exam, r.normalisation_version, r.requested_at]);
    if (newer) bad.push(`${r.exam} r${r.revision}: a newer normalisation existed when publication was requested`);
    if (r.status === "ready") {
      const [m] = await rows<{ n: number }>("scoring", `select count(*)::int n from normalised_marks where exam = $1 and version = $2`, [r.exam, r.normalisation_version]);
      if (m!.n !== r.candidates) bad.push(`${r.exam} r${r.revision}: ${r.candidates} in the merit list vs ${m!.n} normalised marks`);
    }
  }
  // Nobody early: candidates of a revision whose minute has not come must not see it through the public lookup.
  const now = Date.now() + Number((await redis.get("clock:offsetMs")) ?? 0);
  let probed = 0;
  for (const r of revs.filter((x) => x.status === "ready" && +x.publish_at > now)) {
    for (const { candidate_id } of await rows<{ candidate_id: string }>("results", `select candidate_id from entries where exam = $1 and revision = $2 order by random() limit 10`, [r.exam, r.revision])) {
      probed++;
      const seen = (await http("GET", `${URL.results}/results/${r.exam}/candidates/${encodeURIComponent(candidate_id)}`)).json;
      if (seen?.status === "published" && seen.revision >= r.revision) bad.push(`${r.exam} r${r.revision}: ${candidate_id} saw it before ${r.publish_at.toISOString()}`);
    }
  }
  return { invariant: "6 publish only when all scored; nobody early", status: bad.length ? "FAIL" : "PASS",
    detail: `${revs.length} revisions checked against scoring's keys and normalisations; ${probed} early lookups probed; ${bad.length} problems${bad.length ? `: ${bad.slice(0, 3).join("; ")}` : ""}` };
}

/** Invariant 7: revisions are numbered 1..n with a reason, go live in order, and each merit list still matches its published hash. */
async function i7(): Promise<Check> {
  const revs = await revisionsOf();
  const bad: string[] = [];
  revs.forEach((r, i) => {
    const prev = revs[i - 1]?.exam === r.exam ? revs[i - 1] : undefined;
    if (r.revision !== (prev ? prev.revision + 1 : 1)) bad.push(`${r.exam}: revision ${r.revision} out of sequence`);
    if (prev && r.publish_at <= prev.publish_at) bad.push(`${r.exam} r${r.revision} goes live before r${prev.revision}`);
    if (r.reason.trim().length < 3) bad.push(`${r.exam} r${r.revision} has no reason`);
  });
  for (const r of revs.filter((x) => x.status === "ready")) {
    const list = await rows<{ rank: number; candidate_id: string; normalised: number; wrong: number; dob: string | null }>("results",
      `select rank, candidate_id, normalised, wrong, to_char(dob, 'YYYY-MM-DD') dob from entries where exam = $1 and revision = $2 order by rank`, [r.exam, r.revision]);
    const h = meritHash(list.map((e) => ({ rank: e.rank, candidateId: e.candidate_id, normalised: Number(e.normalised), wrong: e.wrong, dob: e.dob, sheetId: "", shift: 0, raw: 0 })));
    if (h !== r.merit_hash) bad.push(`${r.exam} r${r.revision}: merit list ${list.length ? "changed" : "missing"} since publication`);
  }
  return { invariant: "7 corrections are numbered revisions", status: bad.length ? "FAIL" : "PASS",
    detail: `${revs.length} revisions; ${bad.length} problems${bad.length ? `: ${bad.slice(0, 3).join("; ")}` : ""} (departments: N/A, not built)` };
}

/** Invariant 9: every candidate of a settled campaign was reached on some channel; no phone got the same message twice on one channel. */
async function i9(): Promise<Check> {
  const now = Date.now() + Number((await redis.get("clock:offsetMs")) ?? 0);
  const camps = await rows<{ key: string; publish_at: Date; recipients: number; unreached: number }>("notification", `
    select c.key, c.publish_at, count(r.*)::int recipients,
      count(r.*) filter (where not exists (select 1 from messages m where m.campaign_key = r.campaign_key and m.candidate_id = r.candidate_id and m.status = 'delivered'))::int unreached
    from campaigns c left join recipients r on r.campaign_key = c.key group by c.key, c.publish_at`);
  // A campaign gets 30 minutes from its minute (the brief's target); younger ones are still in flight.
  const settled = camps.filter((c) => +c.publish_at < now - 30 * 60_000);
  const unreached = settled.filter((c) => c.unreached > 0);
  const inFlight = camps.filter((c) => +c.publish_at >= now - 30 * 60_000).reduce((n, c) => n + c.unreached, 0);
  // Vendor side (the simulators' ledgers): one notification is one (recipient, text); delivered at most once per channel.
  const dups: string[] = [];
  let seen = 0;
  for (const [ch, url] of [["sms", URL.sms], ["whatsapp", URL.wa]] as const) {
    const per = new Map<string, number>();
    for (const m of ((await http("GET", `${url}/sim/ledger`)).json?.messages ?? []) as { to: string; text: string; delivered: number }[]) {
      seen++;
      per.set(`${m.to}|${m.text}`, (per.get(`${m.to}|${m.text}`) ?? 0) + m.delivered);
    }
    for (const [k, n] of per) if (n > 1) dups.push(`${ch}: ${k} delivered ${n} times`);
  }
  return { invariant: "9 notified once per channel", status: unreached.length || dups.length ? "FAIL" : "PASS",
    detail: `${camps.length} campaigns (${settled.length} past 30 min, ${unreached.length} of them with unreached candidates${unreached.length ? `, e.g. ${unreached[0]!.key}: ${unreached[0]!.unreached}` : ""}; ${inFlight} still in flight); ${seen} vendor ledger entries, ${dups.length} duplicates${dups.length ? `: ${dups[0]}` : ""}` };
}

/**
 * Invariant 10: log in as one real applicant and ask for other people's records that exist (admin sees them):
 * every one must be refused (403/404). Also: no session is 401 and a candidate on a staff route is 403.
 */
async function i10(): Promise<Check> {
  const [me] = await rows<{ id: string; dob: string }>("registration", `select id, to_char(dob, 'YYYY-MM-DD') dob from applications order by random() limit 1`);
  if (!me) return { invariant: "10 nobody sees another's data", status: "N/A", detail: "no applications yet" };
  const cookie = await login("/auth/candidate", { applicationId: me.id, dob: me.dob });
  const others = async (db: string, q: string) => (await rows<{ id: string; exam?: string }>(db, q, [me.id]));
  const targets = [
    ...(await others("registration", `select id from applications where id <> $1 order by random() limit 3`)).flatMap((o) =>
      [`${URL.reg}/applications/${o.id}`, `${URL.reg}/applications/${o.id}/seat`, `${URL.pay}/fees/${o.id}`]),
    ...(await others("admitcard", `select applicant_id id from admit_cards where status = 'valid' and applicant_id::text <> $1 order by random() limit 3`)).flatMap((o) =>
      [`${URL.admit}/admit-cards/${o.id}`, `${URL.admit}/admit-cards/${o.id}/pdf`]),
    ...(await others("results", `select candidate_id id, exam from entries where candidate_id <> $1 order by random() limit 3`)).map((o) =>
      `${URL.results}/results/${o.exam}/candidates/${encodeURIComponent(o.id)}`),
    ...(await others("scoring", `select candidate_id id, exam from sheets where candidate_id is not null and candidate_id <> $1 order by random() limit 3`)).map((o) =>
      `${URL.scoring}/scoring/candidates/${encodeURIComponent(o.id)}?exam=${o.exam}`),
  ];
  const bad: string[] = [];
  let real = 0;
  for (const u of targets) {
    if ((await http("GET", u)).status === 200) real++; // as admin: the record exists, so a refusal below is the auth check
    const st = (await http("GET", u, undefined, { cookie })).status;
    if (st !== 403 && st !== 404) bad.push(`${new globalThis.URL(u).pathname} -> ${st}`);
  }
  if ((await http("GET", `${URL.reg}/applications/${me.id}`, undefined, { cookie })).status !== 200) bad.push("own application not visible");
  const anon = (await fetch(`${URL.reg}/admin/stats`)).status, asCand = (await http("GET", `${URL.reg}/admin/stats`, undefined, { cookie })).status;
  if (anon !== 401) bad.push(`no session on /admin/stats -> ${anon}`);
  if (asCand !== 403) bad.push(`candidate on /admin/stats -> ${asCand}`);
  return { invariant: "10 nobody sees another's data", status: bad.length ? "FAIL" : "PASS",
    detail: `as candidate ${me.id.slice(0, 8)}: ${targets.length} requests for others' records (${real} exist for admin), ${bad.length} let through${bad.length ? `: ${bad.slice(0, 3).join("; ")}` : ""}; staff route 401 without session, 403 as candidate` };
}


export async function checkInvariants(): Promise<Check[]> {
  const run = async (f: () => Promise<Check>, name: string) => f().catch((err: Error) => ({ invariant: name, status: "FAIL" as const, detail: `checker error: ${err.message}` }));
  return [
    await run(i1, "1"), await run(i2, "2"), await run(i3, "3"), await run(i4, "4"), await run(i5, "5"),
    await run(i6, "6"), await run(i7, "7"),
    await run(i8, "8"),
    await run(i9, "9"),
    await run(i10, "10"),
  ];
}

export function printChecks(checks: Check[]) {
  const w = Math.max(...checks.map((c) => c.invariant.length));
  for (const c of checks) console.log(`${c.status.padEnd(4)}  ${c.invariant.padEnd(w)}  ${c.detail}`);
  return checks.every((c) => c.status !== "FAIL");
}
