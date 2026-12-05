import { createHash } from "node:crypto";
import { appendOutbox, HttpError, makeEvent, type Clock, type Db, type ObjectStore } from "@ph/shared";
import { and, eq, sql } from "drizzle-orm";
import { batches, batchSheets, sheets } from "./schema.js";

export interface Deps { db: Db; clock: Clock; objects: ObjectStore }
export type ManifestSheet = { sheetId: string; sha256: string };

/** Declare a batch's manifest. Idempotent; a different manifest under the same id is refused. */
export async function declareBatch(d: Deps, batchId: string, hubId: string, shift: number, list: ManifestSheet[]) {
  const sorted = [...list].sort((a, b) => (a.sheetId < b.sheetId ? -1 : 1));
  const manifestSha = createHash("sha256").update(`${hubId}|${shift}|${sorted.map((s) => `${s.sheetId}:${s.sha256}`).join(",")}`).digest("hex");
  return d.db.transaction(async (tx) => {
    const [created] = await tx.insert(batches).values({ id: batchId, hubId, shift, manifestSha, declared: list.length, declaredAt: d.clock.now() })
      .onConflictDoNothing().returning();
    if (!created) {
      const [b] = await tx.select().from(batches).where(eq(batches.id, batchId));
      if (b!.manifestSha !== manifestSha) throw new HttpError(409, "batch already declared with a different manifest");
      return { created: false };
    }
    for (let i = 0; i < sorted.length; i += 5000) {
      await tx.insert(batchSheets).values(sorted.slice(i, i + 5000).map((s) => ({ batchId, ...s })));
    }
    return { created: true };
  });
}

/**
 * Receive one sheet image. Safe to call any number of times, concurrently, in any order:
 * - the bytes must match the hash in the manifest and the hash the hub sent;
 * - a sheet already held with the same bytes is a no-op ("duplicate");
 * - a sheet already held with different bytes is refused (409), never overwritten.
 * The image goes to S3 under the sheet id first; the row and sheet.received commit together.
 */
export async function receiveSheet(d: Deps, batchId: string, sheetId: string, body: Buffer, sentSha?: string) {
  const sha = createHash("sha256").update(body).digest("hex");
  if (sentSha && sentSha !== sha) throw new HttpError(422, "bytes do not match x-content-sha256 (transfer corrupted); resend");
  const [b] = await d.db.select().from(batches).where(eq(batches.id, batchId));
  if (!b) throw new HttpError(404, "declare the batch first");
  const [held] = await d.db.select({ sha256: sheets.sha256 }).from(sheets).where(eq(sheets.sheetId, sheetId));
  if (held) {
    if (held.sha256 !== sha) throw new HttpError(409, "a different image is already held for this sheet");
    return { duplicate: true };
  }
  const [expected] = await d.db.select().from(batchSheets).where(and(eq(batchSheets.batchId, batchId), eq(batchSheets.sheetId, sheetId)));
  if (!expected) throw new HttpError(404, "sheet is not in this batch's manifest");
  if (expected.sha256 !== sha) throw new HttpError(422, "bytes do not match the manifest hash; resend");
  const objectKey = `sheets/${sheetId}.png`;
  await d.objects.put(objectKey, body, "image/png"); // same key + same bytes: a retried put is harmless
  return d.db.transaction(async (tx) => {
    const [row] = await tx.insert(sheets).values({
      sheetId, batchId, hubId: b.hubId, shift: b.shift, sha256: sha, objectKey, receivedAt: d.clock.now(),
    }).onConflictDoNothing().returning();
    if (!row) return { duplicate: true }; // a concurrent upload of the same sheet won
    await appendOutbox(tx, makeEvent({
      type: "sheet.received", version: 1, aggregateId: sheetId, producer: "scan",
      payload: { sheetId, batchId, hubId: b.hubId, shift: b.shift, objectKey, sha256: sha },
    }, d.clock));
    return { duplicate: false };
  });
}

export async function batchStatus(d: Deps, batchId: string) {
  const [b] = await d.db.select().from(batches).where(eq(batches.id, batchId));
  if (!b) throw new HttpError(404, "no such batch");
  const { rows } = await d.db.execute<{ sheet_id: string; received: boolean }>(sql`
    select bs.sheet_id, (s.sheet_id is not null) as received from batch_sheets bs
    left join sheets s on s.sheet_id = bs.sheet_id where bs.batch_id = ${batchId} order by bs.sheet_id`);
  return {
    batchId, hubId: b.hubId, shift: b.shift, declared: b.declared,
    received: rows.filter((r) => r.received).length,
    missing: rows.filter((r) => !r.received).map((r) => r.sheet_id),
    sheets: rows.map((r) => r.sheet_id),
  };
}
