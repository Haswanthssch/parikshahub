import { fileURLToPath } from "node:url";
import { appendOutbox, bootService, createObjectStore, express, HttpError, makeEvent, requireSelf } from "@ph/shared";
import { authRoutes } from "./auth.js";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { adminRoutes } from "./admin.js";
import { internalRoutes } from "./internal.js";
import { startConsumers } from "./consumers.js";
import { applications } from "./schema.js";

const svc = await bootService({
  name: "registration",
  database: "registration",
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  port: Number(process.env.PORT ?? 4001),
});
const { app, db, clock, broker } = svc;

await startConsumers(broker, db);
adminRoutes(app, db, clock);
internalRoutes(app, db);
authRoutes(app, db, svc.redis);
const objects = await createObjectStore();

const Mobile = z.string().regex(/^[6-9]\d{9}$/, "a 10-digit Indian mobile number");
const NewApplication = z.object({
  fullName: z.string().trim().min(1).max(200),
  mobile: Mobile,
  dob: z.iso.date(),
  districtPrefs: z
    .array(z.number().int().min(1).max(30))
    .length(3)
    .refine((p) => new Set(p).size === 3, "district preferences must be distinct"),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  feeWaiver: z.boolean(),
});
type NewApplication = z.infer<typeof NewApplication>;

const sameRequest = (row: typeof applications.$inferSelect, b: NewApplication) =>
  row.fullName === b.fullName && row.mobile === b.mobile && row.dob === b.dob && row.districtPrefs.join() === b.districtPrefs.join() &&
  row.needsGroundFloor === b.needsGroundFloor && row.needsScribe === b.needsScribe && row.feeWaiver === b.feeWaiver;

/**
 * Submit an application. The Idempotency-Key makes client retries safe: the same key returns the
 * original application; the same key with a different body is a 409. The row and its
 * application.submitted event commit together (outbox).
 */
app.post("/applications", async (req, res) => {
  const key = req.header("idempotency-key");
  if (!key || key.length > 200) throw new HttpError(400, "Idempotency-Key header is required");
  const body = NewApplication.parse(req.body);

  const result = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(applications)
      .values({ ...body, idempotencyKey: key, appliedAt: clock.now() })
      .onConflictDoNothing()
      .returning();
    if (created) {
      await appendOutbox(tx, makeEvent({
        type: "application.submitted",
        version: 1,
        aggregateId: created.id,
        producer: "registration",
        payload: { applicationId: created.id, feeWaiver: created.feeWaiver },
      }, clock));
      return { status: 201, row: created };
    }
    // Conflict on the Idempotency-Key (a retry) or on the mobile (the same candidate again).
    const [existing] = await tx.select().from(applications).where(eq(applications.idempotencyKey, key));
    if (existing) {
      if (!sameRequest(existing, body)) throw new HttpError(409, "Idempotency-Key was already used with a different request");
      return { status: 200, row: existing };
    }
    const [mine] = await tx.select({ id: applications.id }).from(applications).where(eq(applications.mobile, body.mobile));
    if (mine) return { status: 409, conflict: mine.id };
    throw new HttpError(409, "conflicting application; retry");
  });

  if ("conflict" in result) {
    return void res.status(409).json({ error: "an application already exists for this mobile number", applicationId: result.conflict });
  }
  const { idempotencyKey: _k, ...publicRow } = result.row!;
  res.status(result.status).json(publicRow);
});

app.get("/applications/:id", requireSelf("id"), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const [row] = await db.select().from(applications).where(eq(applications.id, id));
  if (!row) return void res.status(404).json({ error: "not found" });
  const { idempotencyKey: _k, ...publicRow } = row;
  res.json(publicRow);
});

const imageType = (b: Buffer) =>
  b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? { ext: "jpg", type: "image/jpeg" }
  : b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? { ext: "png", type: "image/png" }
  : undefined;

/**
 * Upload or replace the candidate's photo. Each upload is a new numbered object; the row update
 * and candidate.photo-updated.v1 commit together, so admit cards are regenerated exactly when
 * the photo really changed.
 */
app.put("/applications/:id/photo", requireSelf("id"), express.raw({ type: ["image/*", "application/octet-stream"], limit: "2mb" }), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const body = req.body as Buffer;
  const kind = Buffer.isBuffer(body) ? imageType(body) : undefined;
  if (!kind) throw new HttpError(415, "photo must be a JPEG or PNG image");
  const [exists] = await db.select({ id: applications.id }).from(applications).where(eq(applications.id, id));
  if (!exists) throw new HttpError(404, "no such application");
  // Upload first to a unique key, outside any transaction (no DB connection held across S3).
  // A failed commit leaves only an unreferenced object, never a row pointing at a missing one.
  const photoKey = `photos/${id}/${randomUUID()}.${kind.ext}`;
  await objects.put(photoKey, body, kind.type);
  const out = await db.transaction(async (tx) => {
    const [row] = await tx.update(applications).set({ photoVersion: sql`${applications.photoVersion} + 1`, photoKey })
      .where(eq(applications.id, id)).returning({ photoVersion: applications.photoVersion });
    const photoVersion = row!.photoVersion;
    await appendOutbox(tx, makeEvent({
      type: "candidate.photo-updated", version: 1, aggregateId: id, producer: "registration",
      payload: { applicantId: id, photoVersion, photoKey },
    }, clock));
    return { photoVersion };
  });
  res.json(out);
});

svc.listen();
