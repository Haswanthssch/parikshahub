import { createHash } from "node:crypto";
import { appendOutbox, makeEvent, type Clock, type Db, type Logger } from "@ph/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { allocationRuns, allocations, applications, centres, seatUsage } from "../schema.js";
import { allocate, type Applicant, type Centre } from "./allocate.js";

export const SHIFTS = 3;
const CHUNK = 5000;

/** Load exactly what allocation depends on, in a canonical order, plus a hash of it. */
export async function loadInputs(db: Db) {
  const cs: Centre[] = (await db.select().from(centres).where(eq(centres.status, "active")).orderBy(centres.code)).map((c) => ({
    code: c.code, district: c.district, seatsPerShift: c.seatsPerShift, groundSeatsPerShift: c.groundSeatsPerShift, scribeSlotsPerShift: c.scribeSlotsPerShift,
  }));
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

  const needs = new Map(input.applicants.map((a) => [a.id, a]));
  const usage = new Map<string, { centreCode: string; shift: number; used: number; groundUsed: number; scribeUsed: number }>();
  for (const s of result.seats) {
    const k = `${s.centreCode}|${s.shift}`;
    const u = usage.get(k) ?? { centreCode: s.centreCode, shift: s.shift, used: 0, groundUsed: 0, scribeUsed: 0 };
    u.used++;
    if (s.seatType === "ground") u.groundUsed++;
    if (needs.get(s.applicantId)!.needsScribe) u.scribeUsed++;
    usage.set(k, u);
  }
  const cap = new Map(input.centres.map((c) => [c.code, c]));

  await d.db.transaction(async (tx) => {
    const [locked] = await tx.select({ status: allocationRuns.status }).from(allocationRuns).where(eq(allocationRuns.id, runId)).for("update");
    if (locked?.status === "completed") return;
    for (let i = 0; i < result.seats.length; i += CHUNK) {
      await tx.insert(allocations).values(result.seats.slice(i, i + CHUNK).map((s) => ({ runId, ...s })));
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
      status: "completed", inputHash: input.inputHash, outputHash: result.outputHash, completedAt: d.clock.now(), ...summary,
    }).where(eq(allocationRuns.id, runId));
    await appendOutbox(tx, makeEvent({
      type: "allocation.completed", version: 1, aggregateId: runId, producer: "registration", causationId,
      payload: { runId, inputHash: input.inputHash, outputHash: result.outputHash, ...summary },
    }, d.clock));
  });
  d.log.info({ runId, computedMs, totalMs: Date.now() - t0, allocated: result.seats.length, unallocated: result.unallocated.length }, "allocation run completed");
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

export async function latestCompletedRunId(db: Db): Promise<string | undefined> {
  const [r] = await db.select({ id: allocationRuns.id }).from(allocationRuns)
    .where(eq(allocationRuns.status, "completed")).orderBy(desc(allocationRuns.completedAt)).limit(1);
  return r?.id;
}

export async function seatOf(db: Db, applicantId: string) {
  const runId = await latestCompletedRunId(db);
  if (!runId) return undefined;
  const [s] = await db.select().from(allocations).where(and(eq(allocations.runId, runId), eq(allocations.applicantId, applicantId)));
  return s;
}
