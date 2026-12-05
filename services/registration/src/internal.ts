import type { Db, Express } from "@ph/shared";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";
import { allocationRuns, allocations, applications } from "./schema.js";
import { HttpError } from "@ph/shared";

/**
 * Service-to-service endpoints (other services never read this database). Kept off the public
 * edge by the reverse proxy in deployment; see docs/operations.md.
 */
export function internalRoutes(app: Express, db: Db) {
  /** Page through the applicant ids seated in one allocation run, in id order. */
  app.get("/internal/allocation/runs/:id/applicants", async (req, res) => {
    const runId = z.uuid().parse(req.params.id);
    const q = z.object({ after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(20_000).default(10_000) }).parse(req.query);
    const [run] = await db.select({ status: allocationRuns.status }).from(allocationRuns).where(eq(allocationRuns.id, runId));
    // Only a completed run has a seat list; anything else must not look like an empty one.
    if (!run) throw new HttpError(404, "no such allocation run");
    if (run.status !== "completed") throw new HttpError(409, `allocation run is ${run.status}`);
    const rows = await db.select({ id: allocations.applicantId }).from(allocations)
      .where(and(eq(allocations.runId, runId), q.after ? gt(allocations.applicantId, q.after) : undefined))
      .orderBy(asc(allocations.applicantId)).limit(q.limit);
    const applicantIds = rows.map((r) => r.id);
    res.json({ applicantIds, next: applicantIds.length === q.limit ? applicantIds.at(-1) : null });
  });

  /** Date of birth for merit tie-breaks (results). Unknown ids are simply absent. */
  app.post("/internal/applicants/dob", async (req, res) => {
    const b = z.object({ ids: z.array(z.string().max(100)).max(20_000) }).parse(req.body);
    const ids = b.ids.filter((id) => z.uuid().safeParse(id).success);
    const rows = ids.length ? await db.select({ id: applications.id, dob: applications.dob }).from(applications).where(inArray(applications.id, ids)) : [];
    res.json({ dobs: rows });
  });

  /** Everything an admit card needs, for a batch of applicants in one run. */
  app.post("/internal/admit-data", async (req, res) => {
    const b = z.object({ runId: z.uuid(), applicantIds: z.array(z.uuid()).min(1).max(1000) }).parse(req.body);
    const rows = await db.select({
      applicantId: applications.id, fullName: applications.fullName, dob: applications.dob,
      photoVersion: applications.photoVersion, photoKey: applications.photoKey,
      centreCode: allocations.centreCode, shift: allocations.shift, seatType: allocations.seatType,
    }).from(allocations).innerJoin(applications, eq(applications.id, allocations.applicantId))
      .where(and(eq(allocations.runId, b.runId), inArray(allocations.applicantId, b.applicantIds)));
    res.json({ cards: rows });
  });
}
