import { appendOutbox, HttpError, makeEvent, requireSelf, type Clock, type Db, type Express } from "@ph/shared";
import { eq, sql } from "drizzle-orm";

import { z } from "zod";
import { assertCentreChangeAllowed, checkRun, seatOf } from "./allocation/store.js";
import { allocationRuns, applications, centres, unallocated } from "./schema.js";

const CentreIn = z.object({
  code: z.string().min(1).max(40),
  district: z.number().int().min(1).max(30),
  seatsPerShift: z.number().int().min(0).max(5000),
  groundSeatsPerShift: z.number().int().min(0),
  scribeSlotsPerShift: z.number().int().min(0),
}).refine((c) => c.groundSeatsPerShift <= c.seatsPerShift, "ground seats cannot exceed seats");

const BulkApplicant = z.object({
  id: z.uuid(),
  fullName: z.string().min(1).max(200),
  mobile: z.string().regex(/^[6-9]\d{9}$/),
  dob: z.iso.date(),
  appliedAt: z.iso.datetime(),
  districtPrefs: z.array(z.number().int().min(1).max(30)).length(3).refine((p) => new Set(p).size === 3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  feeWaiver: z.boolean(),
});

/** Admin / demo routes. The auth gate (packages/shared/src/auth.ts) allows /admin to staff only. */
export function adminRoutes(app: Express, db: Db, clock: Clock) {
  app.put("/admin/centres", async (req, res) => {
    const list = z.object({ centres: z.array(CentreIn).min(1).max(2000) }).parse(req.body).centres;
    if (new Set(list.map((c) => c.code)).size !== list.length) throw new HttpError(400, "duplicate centre codes in request");
    await db.transaction(async (tx) => {
      const problems = await assertCentreChangeAllowed(tx, list);
      if (problems) throw new HttpError(409, `change would undercut the current allocation: ${problems.slice(0, 5).join("; ")}`);
      await tx.insert(centres).values(list).onConflictDoUpdate({
        target: centres.code,
        set: {
          district: sql`excluded.district`, seatsPerShift: sql`excluded.seats_per_shift`,
          groundSeatsPerShift: sql`excluded.ground_seats_per_shift`, scribeSlotsPerShift: sql`excluded.scribe_slots_per_shift`,
        },
      });
    });
    res.json({ upserted: list.length });
  });

  /**
   * Demo seeding: inserts applications with explicit ids and application times, through the same
   * outbox event as POST /applications, so fees settle via the real pipeline. Idempotent on id.
   */
  app.post("/admin/applications/bulk", async (req, res) => {
    const list = z.object({ applicants: z.array(BulkApplicant).min(1).max(5000) }).parse(req.body).applicants;
    const inserted = await db.transaction(async (tx) => {
      const rows = await tx.insert(applications).values(list.map((a) => ({
        id: a.id, idempotencyKey: `bulk:${a.id}`, fullName: a.fullName, mobile: a.mobile, dob: a.dob, appliedAt: new Date(a.appliedAt),
        districtPrefs: a.districtPrefs, needsGroundFloor: a.needsGroundFloor, needsScribe: a.needsScribe, feeWaiver: a.feeWaiver,
      }))).onConflictDoNothing().returning({ id: applications.id, feeWaiver: applications.feeWaiver });
      await appendOutbox(tx, rows.map((r) => makeEvent({
        type: "application.submitted", version: 1, aggregateId: r.id, producer: "registration",
        payload: { applicationId: r.id, feeWaiver: r.feeWaiver },
      }, clock)));
      return rows.length;
    });
    res.json({ inserted, skipped: list.length - inserted });
  });

  app.get("/admin/stats", async (_req, res) => {
    const [r] = (await db.execute<{ applications: number; settled: number; centres: number }>(sql`
      select (select count(*)::int from applications) as applications,
             (select count(*)::int from applications where fee_settled) as settled,
             (select count(*)::int from centres where status = 'active') as centres`)).rows;
    res.json(r);
  });

  app.post("/admin/allocation/runs", async (_req, res) => {
    const runId = await db.transaction(async (tx) => {
      const [run] = await tx.insert(allocationRuns).values({ status: "requested", requestedAt: clock.now(),
        settledSeqAtRequest: sql`(select case when is_called then last_value else 0 end from fee_settled_seq)` }).returning();
      await appendOutbox(tx, makeEvent({
        type: "allocation.run-requested", version: 1, aggregateId: run!.id, producer: "registration", payload: { runId: run!.id },
      }, clock));
      return run!.id;
    });
    res.status(202).json({ runId });
  });

  // Manual-action list: everyone this run could not seat, with the reason.
  app.get("/admin/allocation/runs/:id/unallocated", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    res.json({ runId: id, unallocated: await db.select({ applicantId: unallocated.applicantId, reason: unallocated.reason }).from(unallocated)
      .where(eq(unallocated.runId, id)).orderBy(unallocated.applicantId) });
  });

  app.get("/admin/allocation/runs/:id", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, id));
    if (!run) throw new HttpError(404, "no such run");
    res.json({ ...run, check: run.status === "completed" ? await checkRun(db, id) : null });
  });

  app.get("/applications/:id/seat", requireSelf("id"), async (req, res) => {
    const seat = await seatOf(db, z.uuid().parse(req.params.id));
    if (!seat) throw new HttpError(404, "no seat allocated (yet)");
    res.json(seat);
  });
}
