/**
 * Scenario runner: one command runs a brief scenario end to end against the running system, injects
 * its faults, then checks every invariant. Inputs and faults come from the seed; each run gets its own
 * namespace (a run counter in Redis) so the same seed can be run again on the same system.
 *
 *   docker compose run --rm runner <scenario|all|check> [--seed 7] [--size N]
 *   (from the host: pnpm scenario <...>)
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { closeAll, eventually, Fatal, http, pg, redis, rng, URL } from "./runner/env.js";
import { killAndRestart, startService, stopService } from "./runner/docker.js";
import { checkInvariants, printChecks } from "./runner/invariants.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { seed: { type: "string", default: "1" }, size: { type: "string" } } });
const which = positionals[0] ?? "help";
const seed = Number(values.seed);
const log = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const must = (ok: unknown, what: string) => { if (!ok) throw new Error(`scenario expectation failed: ${what}`); log(`ok: ${what}`); };

type Ctx = { seed: number; r: () => number; ns: string };

/** Scenario 1: gateway times out, then sends success twice, one copy late. */
async function s1(c: Ctx) {
  // Unique per run (candidates are unique by mobile), derived from the seed and the run namespace.
  const mobile = `${6 + (c.seed % 4)}${String(Number.parseInt(createHash("sha256").update(c.ns).digest("hex").slice(0, 8), 16) % 1e9).padStart(9, "0")}`;
  const app = await http("POST", `${URL.reg}/applications`, {
    fullName: `Scenario One ${c.ns}`, mobile, dob: "1999-04-02", districtPrefs: [1 + (c.seed % 30), 2, 3], needsGroundFloor: false, needsScribe: false, feeWaiver: false,
  }, { "idempotency-key": `s1-${c.ns}` });
  must(app.status === 201, `applied (${app.json?.id})`);
  const id = app.json.id as string;
  await eventually(async () => (await http("GET", `${URL.pay}/fees/${id}`)).status === 200, 30_000, "fee account");
  const late = 2000 + Math.floor(c.r() * 3000);
  await http("POST", `${URL.gw}/sim/faults`, { createTimeoutMs: 4000, callbackCopies: 2, lateCopyDelayMs: late });
  log(`fault: gateway create times out; success callback sent twice, second ${late} ms late`);
  try {
    const first = await http("POST", `${URL.pay}/fees/${id}/pay`, {});
    must(first.status === 201 && first.json.status === "initiated", "first pay accepted while gateway timed out");
    const again = await http("POST", `${URL.pay}/fees/${id}/pay`, {});
    must(again.json.attemptId === first.json.attemptId, "retry reuses the same attempt (no second order)");
    await http("POST", `${URL.gw}/sim/pay/${first.json.attemptId}`, { outcome: "success" });
    await eventually(async () => (await http("GET", `${URL.pay}/fees/${id}`)).json?.status === "paid", 30_000, "fee paid");
    await sleep(late + 1500);
    const ledger = (await http("GET", `${URL.gw}/sim/ledger?attemptId=${first.json.attemptId}`)).json;
    must(ledger.charges.length === 1, "gateway charged exactly once after both callbacks");
    await eventually(async () => (await http("GET", `${URL.reg}/applications/${id}`)).json?.feeSettled === true, 30_000, "registration sees fee settled");
    must(true, "registration sees the fee settled");
  } finally {
    await http("POST", `${URL.gw}/sim/faults`, { createTimeoutMs: 0, callbackCopies: 1, lateCopyDelayMs: 0 });
  }
}

function runTool(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", ...args], { stdio: "inherit", env: process.env });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${args[0]} exited with ${code}`))));
  });
}

async function allocate(label: string) {
  const runId = (await http("POST", `${URL.reg}/admin/allocation/runs`, {})).json.runId as string;
  return { runId, wait: () => eventually(async () => {
    const r = (await http("GET", `${URL.reg}/admin/allocation/runs/${runId}`)).json;
    if (r.status === "failed") throw new Fatal(`${label} failed: ${r.error}`);
    return r.status === "completed" && r;
  }, 600_000, `${label} to complete`) };
}

/** Scenario 2 (scaled down): allocation with a worker killed mid-run; a rerun gives the identical result. */
async function s2(c: Ctx) {
  const n = Number(values.size ?? 3000);
  log(`seeding ${n} applicants (seed ${c.seed}; idempotent) and 450 centres`);
  await runTool(["tools/seed.ts", "--applicants", String(n), "--seed", String(c.seed), "--registration", URL.reg]);
  const a = await allocate("allocation run 1");
  await sleep(300 + Math.floor(c.r() * 700));
  const before = (await http("GET", `${URL.reg}/admin/allocation/runs/${a.runId}`)).json.status as string;
  log(`fault: SIGKILL allocation-worker (run is ${before})`);
  await killAndRestart("allocation-worker");
  const r1 = await a.wait();
  if (before === "completed") log("note: the run finished before the kill landed; use a larger --size to kill it mid-run");
  else must(r1.attempts >= 2, `the killed run was redelivered and completed on attempt ${r1.attempts}`);
  must(r1.allocated > 0, `run 1 completed: ${r1.allocated} seated, ${r1.unallocated} unallocated, ${r1.outsidePreference} outside preference`);
  const b = await allocate("allocation run 2");
  const r2 = await b.wait();
  must(r1.inputHash === r2.inputHash && r1.outputHash === r2.outputHash, `rerun on the same data is identical (output ${String(r2.outputHash).slice(0, 12)})`);
  return r2.id ?? b.runId;
}

/** Scenario 4 (scaled down): admit card release with a worker crashing mid-way and another SIGKILLed. */
async function s4(c: Ctx) {
  const runId = await s2(c); // a fresh completed run gives a fresh release
  const rel = await http("POST", `${URL.admit}/admin/admit-cards/releases`, { runId });
  must([200, 202].includes(rel.status), `release requested for run ${runId}`);
  const releaseId = rel.json.releaseId as string;
  const crashAfter = 20 + Math.floor(c.r() * 60);
  const crashes0 = Number(await redis.get("faults:admitcard-worker:crashes"));
  try {
    await redis.set("faults:admitcard-worker:crashAfter", String(crashAfter));
    log(`fault: admit card worker crashes after its ${crashAfter}th card (after upload, before commit)`);
    await sleep(4000 + Math.floor(c.r() * 4000));
    const mid = (await http("GET", `${URL.admit}/admin/admit-cards/releases/${releaseId}`)).json;
    log(`fault: SIGKILL admitcard-worker (release: ${mid.generated}/${mid.total} generated)`);
    await killAndRestart("admitcard-worker");
    const done = await eventually(async () => {
      const r = (await http("GET", `${URL.admit}/admin/admit-cards/releases/${releaseId}`)).json;
      return r.status === "enqueued" && r.check?.queued === 0 && r;
    }, 1_800_000, "release to finish");
    must(Number(await redis.get("faults:admitcard-worker:crashes")) > crashes0, "the crash switch fired during this release");
    must(done.check.missing === 0 && done.check.duplicates === 0, `release finished: ${done.total} cards, missing ${done.check.missing}, duplicates ${done.check.duplicates}`);
  } finally {
    await redis.del("faults:admitcard-worker:crashAfter");
  }
}

/** Scenario 7: an upload breaks halfway then resumes; another hub uploads the same batch twice. */
async function s7(c: Ctx) {
  const n = Number(values.size ?? 400);
  const up = (b: object) => http("POST", `${URL.hub}/hub/upload`, b).then((r) => r.json);
  const batch = (id: string) => http("GET", `${URL.scan}/hub/batches/${id}`).then((r) => r.json);
  const b1 = `${c.ns}-hub07`, breakAt = Math.floor(n * (0.2 + c.r() * 0.6));
  const first = await up({ exam: c.ns, hubId: "hub-07", batchId: b1, shift: 1, sheets: n, seed: c.seed, breakAfter: breakAt });
  must(first.stoppedEarly && first.uploaded === breakAt, `hub-07 upload broke after ${breakAt}/${n}`);
  const resumed = await up({ exam: c.ns, hubId: "hub-07", batchId: b1, shift: 1, sheets: n, seed: c.seed });
  must(resumed.uploaded === n - breakAt, `resume sent only the ${n - breakAt} missing sheets`);
  const b2 = `${c.ns}-hub12`;
  await up({ exam: c.ns, hubId: "hub-12", batchId: b2, shift: 2, sheets: n, seed: c.seed + 1 });
  const twice = await up({ exam: c.ns, hubId: "hub-12", batchId: b2, shift: 2, sheets: n, seed: c.seed + 1, force: true });
  must(twice.duplicates === n && twice.uploaded === 0, `hub-12 uploaded the same batch twice: ${twice.duplicates} duplicates, 0 new`);
  for (const b of [b1, b2]) { const s = await batch(b); must(s.received === n && !s.missing.length && !s.conflicts.length, `${b}: ${s.received}/${n} received, none missing`); }
  const held = await eventually(async () => {
    const s = (await http("GET", `${URL.scoring}/admin/scoring/exams/${c.ns}`)).json;
    return s && s.scored + s.needsReview + s.corrupt === 2 * n && s;
  }, 120_000, "scoring to hold every sheet once");
  must(true, `scoring holds all ${2 * n} sheets exactly once (${held.scored} read, ${held.needsReview} to review, ${held.corrupt} corrupt)`);
}

const keyFor = (shift: number) => Array.from({ length: 150 }, (_, i) => ({ accept: ["ABCD"[(i * 7 + shift) % 4]!] }));

/** Runs fn over items, `width` at a time. */
async function inParallel<T>(items: T[], fn: (t: T) => Promise<void>, width = 50) {
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < items.length) await fn(items[next++]!); }));
}

/** Scenario 9 (scaled with --size): objections filed and paid through a faulty gateway; upheld ones refunded exactly once. */
async function s9(c: Ctx) {
  const n = Number(values.size ?? 1200), Q = 20;
  const S = (p: string) => `${URL.scoring}${p}`;
  const upheldQs = new Set<number>(); while (upheldQs.size < 6) upheldQs.add(1 + Math.floor(c.r() * Q));
  await http("POST", S("/admin/keys"), { exam: c.ns, shift: 1, answers: keyFor(1), reason: "provisional key" });
  log(`filing ${n} objections over questions 1-${Q}`);
  const objs = Array.from({ length: n }, (_, i) => ({ i, question: 1 + (i % Q), id: "", attemptId: "" }));
  const fileOne = (o: (typeof objs)[number]) => http("POST", S("/objections"),
    { candidateId: `${c.ns}-c${o.i}`, exam: c.ns, shift: 1, question: o.question, keyVersion: 1, claim: "another option is also correct" });
  await inParallel(objs, async (o) => {
    const r = await fileOne(o);
    if (r.status !== 201) throw new Error(`filing objection ${o.i}: ${r.status} ${JSON.stringify(r.json)}`);
    o.id = r.json.id;
  });
  must((await fileOne(objs[0]!)).json.id === objs[0]!.id, `${n} objections filed; filing one again returns the same objection`);
  const ids = objs.map((o) => o.id);
  await eventually(async () => (await pg("payment").query(`select count(*)::int n from fee_accounts where applicant_id = any($1::uuid[])`, [ids])).rows[0].n === n,
    120_000, "payment to open a fee account per objection");

  const late = 500 + Math.floor(c.r() * 1500), slow = objs.slice(0, Math.max(1, Math.ceil(n * 0.05)));
  const pay = async (o: (typeof objs)[number]) => {
    const r = await http("POST", `${URL.pay}/objection-fees/${o.id}/pay`, {});
    if (r.json?.status !== "initiated") throw new Error(`paying objection ${o.i}: ${r.status} ${JSON.stringify(r.json)}`);
    if (o.attemptId && o.attemptId !== r.json.attemptId) throw new Error(`objection ${o.i}: a retry opened a second attempt`);
    o.attemptId = r.json.attemptId;
  };
  try {
    await http("POST", `${URL.gw}/sim/faults`, { createTimeoutMs: 4000, callbackCopies: 2, lateCopyDelayMs: late });
    log(`fault: gateway create times out for the first ${slow.length} payments; every success callback is sent twice, the second ${late} ms late`);
    await inParallel(slow, pay);
    await inParallel(slow, pay); // the candidate clicks pay again after the timeout
    must(true, `${slow.length} timed-out payments retried: each reused its attempt`);
    await http("POST", `${URL.gw}/sim/faults`, { createTimeoutMs: 0 });
    await inParallel(objs.slice(slow.length), pay);
    await inParallel(objs, async (o) => { await http("POST", `${URL.gw}/sim/pay/${o.attemptId}`, { outcome: "success" }); });
    const paid = await eventually(async () => {
      const k = (await http("GET", S(`/admin/objections?exam=${c.ns}&shift=1&limit=1`))).json.counts;
      return k.paid === n && k;
    }, 300_000, "every objection paid");
    must(paid.paid === n, `all ${n} objections paid`);
    await sleep(late + 1500); // the late duplicate callbacks land
  } finally {
    await http("POST", `${URL.gw}/sim/faults`, { createTimeoutMs: 0, callbackCopies: 1, lateCopyDelayMs: 0 });
  }

  for (let q = 1; q <= Q; q++) {
    const r = await http("POST", S("/admin/objections/decisions"), { exam: c.ns, shift: 1, question: q, upheld: upheldQs.has(q), reason: upheldQs.has(q) ? "key corrected" : "key stands" });
    if (r.status !== 200) throw new Error(`deciding q${q}: ${r.status} ${JSON.stringify(r.json)}`);
  }
  const [uq] = [...upheldQs];
  const dup = await http("POST", S("/admin/objections/decisions"), { exam: c.ns, shift: 1, question: uq, upheld: true, reason: "key corrected" });
  must(dup.json?.decided === 0, `experts upheld q${[...upheldQs].sort((a, b) => a - b).join(", q")}, rejected the rest; repeating q${uq}'s decision changed nothing`);

  const upheld = objs.filter((o) => upheldQs.has(o.question)), rejected = objs.filter((o) => !upheldQs.has(o.question));
  const refunded = (list: typeof objs) => pg("payment").query(`select count(*)::int n from refunds where status = 'refunded' and attempt_id = any($1::uuid[])`,
    [list.map((o) => o.attemptId)]).then((r) => r.rows[0].n as number);
  await eventually(async () => (await refunded(upheld)) === upheld.length, 600_000, `${upheld.length} upheld objections refunded`);
  await sleep(3000); // any wrong extra refund has time to show up
  const ledger = (await http("GET", `${URL.gw}/sim/ledger`)).json as { charges: { attemptId: string }[]; refunds: { attemptId: string }[] };
  const count = (xs: { attemptId: string }[]) => xs.reduce((m, x) => m.set(x.attemptId, (m.get(x.attemptId) ?? 0) + 1), new Map<string, number>());
  const [charges, refunds] = [count(ledger.charges), count(ledger.refunds)];
  must(objs.every((o) => charges.get(o.attemptId) === 1), `gateway: each of the ${n} objections charged ₹100 exactly once`);
  must(upheld.every((o) => refunds.get(o.attemptId) === 1), `gateway: each of the ${upheld.length} upheld objections refunded exactly once`);
  must(rejected.every((o) => !refunds.has(o.attemptId)) && (await refunded(rejected)) === 0, `gateway: none of the ${rejected.length} rejected objections refunded`);
}

/** Scenarios 10 + 16 (and 11 with crash=true): sheets → review → normalise → revised key → re-score → re-normalise. */
async function s10(c: Ctx, crash = false) {
  const n = Number(values.size ?? (crash ? 1500 : 200));
  const S = (p: string) => `${URL.scoring}${p}`;
  const stats = () => http("GET", S(`/admin/scoring/exams/${c.ns}`)).then((r) => r.json);
  for (const shift of [1, 2, 3]) await http("POST", S("/admin/keys"), { exam: c.ns, shift, answers: keyFor(shift), reason: "provisional key" });
  log(`uploading ${3 * n} sheets (every 25th has a smudged mark, every 97th image is corrupt)`);
  for (const shift of [1, 2, 3]) {
    const r = (await http("POST", `${URL.hub}/hub/upload`, { exam: c.ns, hubId: `hub-${shift}`, batchId: `${c.ns}-s${shift}`, shift, sheets: n, seed: c.seed + shift, unreadableEvery: 25, corruptEvery: 97 })).json;
    must(!r.errors?.length, `shift ${shift}: ${r.uploaded} sheets uploaded`);
  }
  const s1 = await eventually(async () => { const s = await stats(); return s.scored + s.needsReview + s.corrupt === 3 * n && s; }, 600_000, "every sheet handled");
  must(true, `scored ${s1.scored}, to review ${s1.needsReview}, corrupt ${s1.corrupt}`);
  const alerts = (await http("GET", S(`/admin/scoring/alerts?exam=${c.ns}`))).json.alerts;
  must(alerts.length === s1.corrupt && s1.corrupt > 0, `scenario 16: ${alerts.length} corrupt sheets reported, nothing behind them blocked`);
  must((await http("POST", S("/admin/normalisations"), { exam: c.ns })).status === 409, "scenario 8: normalisation refuses while reviews are open");
  for (;;) {
    const reviews = (await http("GET", S(`/admin/scoring/reviews?exam=${c.ns}`))).json.reviews as { sheetId: string; marks: string[] }[];
    if (!reviews.length) break;
    for (const r of reviews) await http("POST", S(`/admin/scoring/reviews/${encodeURIComponent(r.sheetId)}`), { marks: r.marks.map((m) => (m === "?" ? "B" : m)), reviewer: "expert-1" });
  }
  const v1 = await eventually(async () => { const s = await stats(); return s.normalisationVersion >= 1 && s; }, 120_000, "normalisation after last review");
  must(true, `normalisation v${v1.normalisationVersion} after the last review`);
  // Revised key for shift 2: 3 answers changed, 1 question dropped (positions from the seed).
  const qs = new Set<number>(); while (qs.size < 4) qs.add(Math.floor(c.r() * 150));
  const [d, ...changed] = [...qs];
  const revised = keyFor(2).map((q, i) => (i === d ? { accept: [], dropped: true } : changed.includes(i) ? { accept: [q.accept[0] === "A" ? "B" : "A"] } : q));
  const crashes0 = Number(await redis.get("faults:scoring-worker:crashes"));
  if (crash) await redis.set("faults:scoring-worker:crashAfter", String(100 + Math.floor(c.r() * 200)));
  try {
  await http("POST", S("/admin/keys"), { exam: c.ns, shift: 2, answers: revised, reason: `objections upheld: q${changed.map((x) => x + 1).join(", q")} corrected, q${d! + 1} dropped` });
  log(`revised key for shift 2: q${changed.map((x) => x + 1).join(", q")} changed, q${d! + 1} dropped`);
  if (crash) {
    await sleep(300 + Math.floor(c.r() * 700));
    const mid = await stats();
    log(`fault: SIGKILL scoring-worker during the re-score (${mid.rescore?.keyVersion === 2 ? `${mid.rescore.missing} of ${mid.rescore.total} still to score` : "re-score not started yet"}), plus a crash switch after N sheets`);
    await killAndRestart("scoring-worker");
  }
  const v2 = await eventually(async () => { const s = await stats(); return s.normalisationVersion > v1.normalisationVersion && s.rescore?.keyVersion === 2 && s; }, 900_000, "re-score and re-normalisation");
  must(v2.rescore.missing === 0, `shift 2 re-scored against key v2 (${v2.rescore.total} sheets, 0 missing); normalisation v${v2.normalisationVersion}`);
  const cand = (await http("GET", S(`/admin/scoring/exams/${c.ns}/candidates?shift=2&limit=1`))).json.candidates[0];
  const why = (await http("GET", S(`/scoring/candidates/${cand}?exam=${c.ns}`))).json;
  must(why.current.keyVersion === 2 && why.changes.length === 4 && why.changes.some((x: { change: string }) => x.change === "dropped"),
    `candidate ${cand} sees why: ${why.changes.map((x: { question: number; change: string; before: number; after: number }) => `q${x.question} ${x.change} ${x.before}→${x.after}`).join("; ")}`);
  if (crash) must(Number(await redis.get("faults:scoring-worker:crashes")) > crashes0, "the scoring worker crash switch fired during this re-score");
  } finally {
    await redis.del("faults:scoring-worker:crashAfter");
  }
}

/**
 * Scenario 12 (+ 18): results go live at the announced minute for everyone at once, and lookups keep working at
 * a burst with scoring stopped. Then the merit list is deleted and rebuilt from history, matching exactly.
 */
async function s12(c: Ctx) {
  const n = Number(values.size ?? 1000);
  const S = (p: string) => `${URL.scoring}${p}`, R = (p: string) => `${URL.results}${p}`;
  for (const shift of [1, 2, 3]) {
    await http("POST", S("/admin/keys"), { exam: c.ns, shift, answers: keyFor(shift), reason: "provisional key" });
    const r = (await http("POST", `${URL.hub}/hub/upload`, { exam: c.ns, hubId: `hub-${shift}`, batchId: `${c.ns}-s${shift}`, shift, sheets: n, seed: c.seed + shift })).json;
    must(!r.errors?.length, `shift ${shift}: ${r.uploaded} sheets uploaded`);
  }
  await eventually(async () => (await http("GET", S(`/admin/scoring/exams/${c.ns}`))).json.scored === 3 * n, 600_000, "every sheet scored");
  const v = (await http("POST", S("/admin/normalisations"), { exam: c.ns })).json.version;
  const now = new Date((await http("GET", R(`/admin/results/${c.ns}`))).json.now);
  const publishAt = new Date(now.getTime() + 3_600_000 + Math.floor(c.r() * 3_600_000));
  const refused = await http("POST", R("/admin/results/publications"), { exam: c.ns, normalisationVersion: v, publishAt: publishAt.toISOString(), reason: "result announcement" });
  must(refused.status === 409, `publication refused while keys are provisional (${refused.json.error.slice(0, 60)}…)`);
  for (const shift of [1, 2, 3]) await http("POST", S(`/admin/keys/${c.ns}/${shift}/1/final`));
  const p = await http("POST", R("/admin/results/publications"), { exam: c.ns, normalisationVersion: v, publishAt: publishAt.toISOString(), reason: "result announcement" });
  must(p.status === 202, `revision ${p.json.revision} requested to go live at ${publishAt.toISOString()} (settable clock)`);
  const rev = await eventually(async () => ((await http("GET", R(`/admin/results/${c.ns}`))).json.revisions as any[]).find((x) => x.revision === p.json.revision && x.status === "ready"), 600_000, "merit list built");
  const ids = (await http("GET", R(`/internal/results/${c.ns}/revisions/${rev.revision}/candidates?limit=500`))).json.candidateIds as string[];
  const before = await Promise.all(ids.slice(0, 100).map((id) => http("GET", R(`/results/${c.ns}/candidates/${id}`))));
  must(before.every((x) => x.json.status === "not-published"), "one minute early: 100 lookups, nobody sees a result");

  const burst = Number(values.size ? n * 5 : 5000);
  try {
    log("fault: stopping scoring-api and scoring-worker for the whole result window");
    await stopService("scoring-api"); await stopService("scoring-worker");
    await redis.set("clock:offsetMs", String(publishAt.getTime() - Date.now()));
    await sleep(1500); // services poll the clock offset every second
    const t0 = Date.now(), lat: number[] = [];
    let ok = 0;
    for (let i = 0; i < burst; i += 200) {
      await Promise.all(Array.from({ length: Math.min(200, burst - i) }, async (_, j) => {
        const s = Date.now();
        const r = await http("GET", R(`/results/${c.ns}/candidates/${ids[(i + j) % ids.length]}`));
        lat.push(Date.now() - s);
        if (r.status === 200 && r.json.revision === rev.revision) ok++;
      }));
    }
    lat.sort((a, b) => a - b);
    must(ok === burst, `at the minute, with scoring stopped: ${ok}/${burst} lookups served in ${((Date.now() - t0) / 1000).toFixed(1)} s (p50 ${lat[Math.floor(burst / 2)]} ms, p95 ${lat[Math.floor(burst * 0.95)]} ms)`);
  } finally {
    await startService("scoring-api"); await startService("scoring-worker");
    await redis.del("clock:offsetMs");
  }
  // Scenario 18: the merit list is deleted and rebuilt from history (scoring's immutable normalisation + DOBs).
  const del = (await http("DELETE", R(`/admin/results/${c.ns}/revisions/${rev.revision}/merit`))).json.deleted;
  await eventually(async () => (await http("GET", `${URL.scoring}/health`)).status === 200, 60_000, "scoring back");
  await http("POST", R(`/admin/results/${c.ns}/revisions/${rev.revision}/rebuild`));
  const re = await eventually(async () => ((await http("GET", R(`/admin/results/${c.ns}`))).json.revisions as any[]).find((x) => x.revision === rev.revision && x.rebuiltHash), 600_000, "merit list rebuilt");
  must(re.rebuiltHash === rev.meritHash, `scenario 18: ${del} merit rows deleted, rebuilt from history; hash ${re.rebuiltHash.slice(0, 12)} matches the published one`);
}

/**
 * Scenario 13: everyone goes through an SMS vendor limited to 100/s that silently drops 2% (WhatsApp is down at
 * first). Candidates with no receipt are found and reached on WhatsApp once it is back; nobody twice per channel.
 */
async function s13(c: Ctx) {
  const n = Number(values.size ?? 1500);
  const ids = Array.from({ length: n }, (_, i) => `${c.ns}-c${String(i).padStart(6, "0")}`);
  const key = `${c.ns}-result`;
  const N = (p: string) => `${URL.notify}${p}`;
  try {
    await http("POST", `${URL.wa}/sim/faults`, { down: true });
    await http("POST", `${URL.sms}/sim/faults`, { dropRate: 0.02, rate: 100 });
    log(`fault: WhatsApp down; SMS at 100/s silently dropping 2%; ${n} candidates`);
    const t0 = Date.now();
    must((await http("POST", N("/admin/notifications/campaigns"), { key, exam: c.ns, revision: 1, candidateIds: ids })).status === 201, `campaign ${key} started`);
    await eventually(async () => { const s = (await http("GET", N(`/admin/notifications/campaigns/${key}`))).json; return s.channels.sms.sent + s.channels.sms.delivered === n && s; }, 600_000, "everyone sent by SMS");
    must(true, `all ${n} sent by SMS in ${((Date.now() - t0) / 1000).toFixed(1)} s (vendor limit 100/s)`);
    let dropped = 0; // the ledger filter goes in the URL: 100 ids per request
    for (let i = 0; i < n; i += 100) dropped += ((await http("GET", `${URL.sms}/sim/ledger?to=${ids.slice(i, i + 100).join(",")}`)).json.messages as { dropped: boolean }[]).filter((m) => m.dropped).length;
    must(dropped > 0, `the SMS vendor silently dropped ${dropped} (accepted, never delivered, no receipt)`);
    await http("POST", `${URL.wa}/sim/faults`, { down: false });
    log("WhatsApp back up");
    const done = await eventually(async () => { const s = (await http("GET", N(`/admin/notifications/campaigns/${key}`))).json; return s.unreached === 0 && s; }, 600_000, "everyone reached");
    must(done.channels.whatsapp.delivered >= dropped, `everyone reached: ${done.channels.sms.delivered} by SMS, ${done.channels.whatsapp.delivered} by WhatsApp (the unreached were found by missing receipts) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    await http("POST", `${URL.wa}/sim/faults`, { down: false });
    await http("POST", `${URL.sms}/sim/faults`, { dropRate: 0.02 });
  }
}

const SCENARIOS: Record<string, { title: string; run: (c: Ctx) => Promise<unknown> }> = {
  "1": { title: "fee: gateway timeout, duplicate and late callbacks", run: s1 },
  "2": { title: "allocation (scaled down, --size), worker killed, rerun identical", run: s2 },
  "4": { title: "admit card release, worker crash + SIGKILL, no gaps or duplicates", run: s4 },
  "7": { title: "hub upload breaks and resumes; same batch uploaded twice", run: s7 },
  "9": { title: "objections filed and paid (--size, default 1200) through gateway faults; upheld refunded exactly once", run: s9 },
  "10": { title: "revised key: 3 changed, 1 dropped; re-score, re-normalise, explain (includes 8 and 16)", run: (c) => s10(c) },
  "11": { title: "scoring worker killed mid re-score", run: (c) => s10(c, true) },
  "12": { title: "results live at the minute; lookups keep working with scoring stopped (then 18)", run: s12 },
  "18": { title: "merit list deleted and rebuilt from history, matching exactly (runs scenario 12)", run: s12 },
  "13": { title: "SMS at 100/s silently dropping 2% (WhatsApp down at first); unreached found and reached; no duplicates", run: s13 },
  "16": { title: "corrupt sheet images reported, nothing blocked (runs scenario 10)", run: (c) => s10(c) },
};

async function main() {
  if (which === "help" || (!SCENARIOS[which] && which !== "check" && which !== "all")) {
    console.log("usage: runner <scenario|all|check> [--seed N] [--size N]\n");
    for (const [k, v] of Object.entries(SCENARIOS)) console.log(`  ${k.padEnd(3)} ${v.title}`);
    console.log("  all run 1, 2, 4, 7, 9, 10, 11, 12, 13 in order\n  check  only check the invariants");
    return which === "help";
  }
  await redis.connect();
  const list = which === "all" ? ["1", "2", "4", "7", "9", "10", "11", "12", "13"] : which === "check" ? [] : [which];
  let ok = true;
  for (const s of list) {
    const run = await redis.incr(`runner:${s}:${seed}`);
    const ns = `s${s}-seed${seed}-run${run}`;
    // Seeded generator: same seed → same inputs and fault timings (ids are namespaced per run).
    const r = rng(Number.parseInt(createHash("sha256").update(`${s}|${seed}`).digest("hex").slice(0, 8), 16));
    log(`=== scenario ${s}: ${SCENARIOS[s]!.title} (seed ${seed}, namespace ${ns}) ===`);
    try { await SCENARIOS[s]!.run({ seed, r, ns }); log(`scenario ${s}: PASS`); }
    catch (err) { ok = false; log(`scenario ${s}: FAIL: ${(err as Error).message}`); }
  }
  log("=== invariants (whole system) ===");
  await sleep(list.length ? 3000 : 0); // let in-flight events settle
  return printChecks(await checkInvariants()) && ok;
}

main().then(async (ok) => { await closeAll(); process.exit(ok ? 0 : 1); }, async (err) => { console.error(err); await closeAll(); process.exit(1); });
