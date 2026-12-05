import { createHash } from "node:crypto";
import { appendOutbox, makeEvent, type Clock, type Db, type Logger, type Tx } from "@ph/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { allocationRuns, allocations, applications, centres, seatUsage, unallocated } from "../schema.js";
import { allocate, type Applicant, type Centre } from "./allocate.js";

export const SHIFTS = 3;
export const MAX_RUN_ATTEMPTS = 3;
const CHUNK = 5000;

async function loadCentres(db: Db | Tx, lock = false): Promise<Centre[]> {
  const q = db.select().from(centres).where(eq(centres.status, "active")).orderBy(centres.code);
  const rows = lock ? await q.for("share") : await q;
  return rows.map((c) => ({
    code: c.code, district: c.district, seatsPerShift: c.seatsPerShift, groundSeatsPerShift: c.groundSeatsPerShift, scribeSlotsPerShift: c.scribeSlotsPerShift,
  }));
}

/** Load exactly what allocation depends on, in a canonical order, plus a hash of it. */
export async function loadInputs(db: Db) {
  const cs = await loadCentres(db);
  const rows = await db.select({
    id: applications.id, appliedAt: applications.appliedAt, prefs: applications.districtPrefs,
    needsGroundFloor: applications.needsGroundFloor, needsScribe: applications.needsScribe,
  }).from(applications).where(eq(applications.feeSettled, true)).orderBy(applications.id);
  const as: Applicant[] = rows.map((r) => ({
    id: r.id, appliedAt: r.appliedAt.toISOString(), prefs: r.prefs as [number, number, number],
    needsGroundFloor: r.needsGroundFloor, needsScribe: r.needsScribe,
  }));
  const h = createHash("sha256");
  for (const c of cs) h.update(`C|${c.code}|${c.district}|${c.seatsPerShift}|${c.groundSeatsPerShift}|${c.scribeSlotsPerShift}\n`);
  for (const a of as) h.update(`A|${a.id}|${a.appliedAt}|${a.prefs.join(",")}|${+a.needsGroundFloor}|${+a.needsScribe}\n`);
  return { centres: cs, applicants: as, inputHash: h.digest("hex") };
}

/**
 * Compute and persist one run in a single transaction: either every seat, the usage rows (whose
 * CHECKs re-verify capacity) and the completion event commit together, or nothing does.
 */
export async function executeRun(d: { db: Db; clock: Clock; log: Logger }, runId: string, causationId: string | null) {
  const [run] = await d.db.select().from(allocationRuns).where(eq(allocationRuns.id, runId));
  if (!run) throw new Error(`allocation run ${runId} not found`);
  if (run.status === "completed") return run; // duplicate delivery

  const t0 = Date.now();
  const input = await loadInputs(d.db);
  const result = allocate(input.centres, input.applicants, SHIFTS);
  const computedMs = Date.now() - t0;

  const scribes = new Set(input.applicants.filter((a) => a.needsScribe).map((a) => a.id));
  const usage = new Map<string, { centreCode: string; shift: number; used: number; groundUsed: number; scribeUsed: number }>();
  for (const s of result.seats) {
    const k = `${s.centreCode}|${s.shift}`;
    const u = usage.get(k) ?? { centreCode: s.centreCode, shift: s.shift, used: 0, groundUsed: 0, scribeUsed: 0 };
    u.used++;
    if (s.seatType === "ground") u.groundUsed++;
    if (scribes.has(s.applicantId)) u.scribeUsed++;
    usage.set(k, u);
  }
  const cap = new Map(input.centres.map((c) => [c.code, c]));

  await d.db.transaction(async (tx) => {
    const [locked] = await tx.select({ status: allocationRuns.status }).from(allocationRuns).where(eq(allocationRuns.id, runId)).for("update");
    if (locked?.status === "completed") return;
    // Centres may have changed while we computed. Re-read them under a share lock (which also blocks
    // PUT /admin/centres until we commit); if anything differs, start over from the new data.
    const now = await loadCentres(tx, true);
    if (JSON.stringify(now) !== JSON.stringify(input.centres)) {
      throw new Error("centres changed while the run was computing; recomputing from the new data");
    }
    for (let i = 0; i < result.seats.length; i += CHUNK) {
      await tx.insert(allocations).values(result.seats.slice(i, i + CHUNK).map((s) => ({ runId, ...s })));
    }
    const byId = new Map(input.applicants.map((a) => [a.id, a]));
    const why = (id: string) => {
      const a = byId.get(id)!;
      return a.needsScribe ? "no ground-floor seat with a scribe slot left in any district" : a.needsGroundFloor ? "no ground-floor seat left in any district" : "no general seat left in any district";
    };
    for (let i = 0; i < result.unallocated.length; i += CHUNK) {
      await tx.insert(unallocated).values(result.unallocated.slice(i, i + CHUNK).map((applicantId) => ({ runId, applicantId, reason: why(applicantId) })));
    }
    const usageRows = [...usage.values()].map((u) => {
      const c = cap.get(u.centreCode)!;
      return { runId, ...u, capacity: c.seatsPerShift, groundCapacity: c.groundSeatsPerShift, scribeCapacity: c.scribeSlotsPerShift };
    });
    for (let i = 0; i < usageRows.length; i += CHUNK) await tx.insert(seatUsage).values(usageRows.slice(i, i + CHUNK));
    const summary = {
      allocated: result.seats.length,
      unallocated: result.unallocated.length,
      outsidePreference: result.seats.filter((s) => s.outsidePreference).length,
    };
    await tx.update(allocationRuns).set({
      status: "completed", completionSeq: sql`nextval('allocation_completion_seq')`, inputHash: input.inputHash, outputHash: result.outputHash, completedAt: d.clock.now(), ...summary,
    }).where(eq(allocationRuns.id, runId));
    await appendOutbox(tx, makeEvent({
      type: "allocation.completed", version: 1, aggregateId: runId, producer: "registration", causationId,
      payload: { runId, inputHash: input.inputHash, outputHash: result.outputHash, ...summary },
    }, d.clock));
  });
  const heapMb = Math.round(process.memoryUsage().heapUsed / 1e6);
  d.log.info({ runId, computedMs, totalMs: Date.now() - t0, heapMb, allocated: result.seats.length, unallocated: result.unallocated.length }, "allocation run completed");
  return (await d.db.select().from(allocationRuns).where(eq(allocationRuns.id, runId)))[0]!;
}

/** Independent re-verification of a stored run against the invariants (used by the API and scenario runner). */
export async function checkRun(db: Db, runId: string) {
  const one = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0]?.n ?? 0);
  return {
    overfilledSlots: await one(sql`select count(*)::int as n from seat_usage where run_id = ${runId}
      and (used > capacity or ground_used > ground_capacity or scribe_used > scribe_capacity)`),
    // Recount from the seats themselves, so the usage rows cannot hide anything.
    overfilledByRecount: await one(sql`select count(*)::int as n from (
      select a.centre_code, a.shift, count(*) as used, c.seats_per_shift from allocations a
      join centres c on c.code = a.centre_code where a.run_id = ${runId}
      group by a.centre_code, a.shift, c.seats_per_shift having count(*) > c.seats_per_shift) x`),
    accessibilityViolations: await one(sql`select count(*)::int as n from allocations a join applications p on p.id = a.applicant_id
      where a.run_id = ${runId} and (p.needs_ground_floor or p.needs_scribe) and a.seat_type <> 'ground'`),
    duplicateSeats: await one(sql`select count(*)::int as n from (select applicant_id from allocations where run_id = ${runId}
      group by applicant_id having count(*) > 1) x`),
  };
}

export async function latestCompletedRunId(db: Db | Tx): Promise<string | undefined> {
  const [r] = await db.select({ id: allocationRuns.id }).from(allocationRuns)
    .where(eq(allocationRuns.status, "completed")).orderBy(sql`${allocationRuns.completionSeq} desc nulls last`).limit(1);
  return r?.id;
}

export async function seatOf(db: Db, applicantId: string) {
  const runId = await latestCompletedRunId(db);
  if (!runId) return undefined;
  const [s] = await db.select().from(allocations).where(and(eq(allocations.runId, runId), eq(allocations.applicantId, applicantId)));
  return s;
}

/**
 * Worker entry for one delivery of allocation.run-requested. The attempt is counted in its own
 * committed transaction BEFORE any work, so even a crash (OOM, kill) uses up an attempt; after
 * MAX_RUN_ATTEMPTS the run is marked failed with the reason instead of retrying forever.
 */
export async function handleRunRequest(d: { db: Db; clock: Clock; log: Logger }, runId: string, causationId: string | null) {
  const [run] = await d.db.update(allocationRuns).set({ attempts: sql`${allocationRuns.attempts} + 1` })
    .where(and(eq(allocationRuns.id, runId), eq(allocationRuns.status, "requested")))
    .returning({ attempts: allocationRuns.attempts, error: allocationRuns.error });
  if (!run) return; // already completed or failed (duplicate delivery), or unknown
  if (run.attempts > MAX_RUN_ATTEMPTS) {
    await d.db.update(allocationRuns).set({
      status: "failed",
      error: `gave up after ${MAX_RUN_ATTEMPTS} attempts; last error: ${run.error ?? "worker crashed (no error recorded)"}`,
    }).where(eq(allocationRuns.id, runId));
    d.log.error({ runId }, "allocation run failed permanently");
    return;
  }
  try {
    await executeRun(d, runId, causationId);
  } catch (err) {
    await d.db.update(allocationRuns).set({ error: String(err instanceof Error ? err.message : err).slice(0, 1000) }).where(eq(allocationRuns.id, runId));
    throw err; // broker retries with back-off
  }
}

/**
 * Refuse centre changes that would undercut the current allocation: seats, ground seats or scribe
 * slots below what is already used in any shift, or moving a centre that has seated candidates to
 * another district. Must be called inside the transaction that applies the change.
 */
export async function assertCentreChangeAllowed(tx: Tx, incoming: Centre[]) {
  const codes = incoming.map((c) => c.code);
  await tx.select({ code: centres.code }).from(centres).where(sql`${centres.code} in ${codes}`).for("update");
  const runId = await latestCompletedRunId(tx);
  if (!runId) return;
  const used = await tx.select({
    code: seatUsage.centreCode,
    used: sql<number>`max(${seatUsage.used})::int`,
    ground: sql<number>`max(${seatUsage.groundUsed})::int`,
    scribe: sql<number>`max(${seatUsage.scribeUsed})::int`,
  }).from(seatUsage).where(and(eq(seatUsage.runId, runId), sql`${seatUsage.centreCode} in ${codes}`)).groupBy(seatUsage.centreCode);
  const current = new Map((await tx.select({ code: centres.code, district: centres.district }).from(centres)
    .where(sql`${centres.code} in ${codes}`)).map((c) => [c.code, c.district]));
  const problems: string[] = [];
  for (const u of used) {
    const c = incoming.find((x) => x.code === u.code)!;
    if (c.seatsPerShift < u.used) problems.push(`${c.code}: ${u.used} seated in a shift, cannot reduce seats to ${c.seatsPerShift}`);
    if (c.groundSeatsPerShift < u.ground) problems.push(`${c.code}: ${u.ground} on ground floor, cannot reduce ground seats to ${c.groundSeatsPerShift}`);
    if (c.scribeSlotsPerShift < u.scribe) problems.push(`${c.code}: ${u.scribe} with scribes, cannot reduce scribe slots to ${c.scribeSlotsPerShift}`);
    if (u.used > 0 && current.get(c.code) !== undefined && current.get(c.code) !== c.district) problems.push(`${c.code}: has seated candidates, cannot move to district ${c.district}`);
  }
  if (problems.length) return problems;
}
