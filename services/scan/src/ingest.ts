import { createHash } from "node:crypto";
import { appendOutbox, HttpError, makeEvent, type Clock, type Db, type ObjectStore } from "@ph/shared";
import { and, eq, sql } from "drizzle-orm";
import { batches, batchSheets, sheetReplacements, sheets } from "./schema.js";

export interface Deps { db: Db; clock: Clock; objects: ObjectStore }
export type ManifestSheet = { sheetId: string; sha256: string };

/** Declare a batch's manifest. Idempotent; a different manifest under the same id is refused. */
export async function declareBatch(d: Deps, batchId: string, hubId: string, shift: number, list: ManifestSheet[], exam = "pariksha-2026") {
  const sorted = [...list].sort((a, b) => (a.sheetId < b.sheetId ? -1 : 1));
  const manifestSha = createHash("sha256").update(`${exam}|${hubId}|${shift}|${sorted.map((s) => `${s.sheetId}:${s.sha256}`).join(",")}`).digest("hex");
  return d.db.transaction(async (tx) => {
    const [created] = await tx.insert(batches).values({ id: batchId, exam, hubId, shift, manifestSha, declared: list.length, declaredAt: d.clock.now() })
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
 * The image goes to S3 first under a content-addressed key (sheet id + hash), so no upload can
 * ever overwrite another's bytes; then the row and sheet.received commit together.
 */
export async function receiveSheet(d: Deps, batchId: string, sheetId: string, body: Buffer, sentSha?: string) {
  const sha = createHash("sha256").update(body).digest("hex");
  if (sentSha && sentSha.toLowerCase() !== sha) throw new HttpError(422, "bytes do not match x-content-sha256 (transfer corrupted); resend");
  const [b] = await d.db.select().from(batches).where(eq(batches.id, batchId));
  if (!b) throw new HttpError(404, "declare the batch first");
  const [expected] = await d.db.select().from(batchSheets).where(and(eq(batchSheets.batchId, batchId), eq(batchSheets.sheetId, sheetId)));
  if (!expected) throw new HttpError(404, "sheet is not in this batch's manifest");
  const held = await heldSha(d.db, sheetId);
  if (held) {
    if (held !== sha) throw new HttpError(409, "a different image is already held for this sheet; a rescan goes through the replacement endpoint");
    return { duplicate: true };
  }
  if (expected.sha256 !== sha) throw new HttpError(409, "bytes do not match the manifest hash for this sheet");
  const objectKey = `sheets/${sheetId}/${sha}.png`;
  await d.objects.put(objectKey, body, "image/png"); // content-addressed: a retried or concurrent put writes identical bytes
  return d.db.transaction(async (tx) => {
    const [row] = await tx.insert(sheets).values({
      sheetId, batchId, exam: b.exam, hubId: b.hubId, shift: b.shift, sha256: sha, objectKey, receivedAt: d.clock.now(),
    }).onConflictDoNothing().returning();
    if (!row) {
      // A concurrent upload of this sheet won: only "duplicate" if it holds the same bytes.
      if ((await heldSha(tx, sheetId)) !== sha) throw new HttpError(409, "a different image is already held for this sheet");
      return { duplicate: true };
    }
    await appendOutbox(tx, makeEvent({
      type: "sheet.received", version: 1, aggregateId: sheetId, producer: "scan",
      payload: { sheetId, sheetVersion: 1, exam: b.exam, batchId, hubId: b.hubId, shift: b.shift, objectKey, sha256: sha },
    }, d.clock));
    return { duplicate: false };
  });
}

const heldSha = async (db: Pick<Db, "select">, sheetId: string) =>
  (await db.select({ sha256: sheets.sha256 }).from(sheets).where(eq(sheets.sheetId, sheetId)))[0]?.sha256;

/**
 * Staff replace a held image (a damaged sheet rescanned). Versioned and audited; scoring is told
 * through a new sheet.received with sheetVersion n+1. The same bytes again change nothing.
 */
export async function replaceSheet(d: Deps, sheetId: string, body: Buffer, reason: string, sentSha?: string) {
  const sha = createHash("sha256").update(body).digest("hex");
  if (sentSha && sentSha.toLowerCase() !== sha) throw new HttpError(422, "bytes do not match x-content-sha256 (transfer corrupted); resend");
  if (!(await heldSha(d.db, sheetId))) throw new HttpError(404, "no such sheet; upload it through its batch");
  const objectKey = `sheets/${sheetId}/${sha}.png`;
  await d.objects.put(objectKey, body, "image/png");
  return d.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(sheets).where(eq(sheets.sheetId, sheetId)).for("update");
    if (cur!.sha256 === sha) return { sheetVersion: cur!.version, replaced: false };
    const version = cur!.version + 1;
    await tx.update(sheets).set({ sha256: sha, objectKey, version }).where(eq(sheets.sheetId, sheetId));
    await tx.insert(sheetReplacements).values({ sheetId, version, previousSha256: cur!.sha256, sha256: sha, reason, replacedAt: d.clock.now() });
    await appendOutbox(tx, makeEvent({
      type: "sheet.received", version: 1, aggregateId: sheetId, producer: "scan",
      payload: { sheetId, sheetVersion: version, exam: cur!.exam, batchId: cur!.batchId, hubId: cur!.hubId, shift: cur!.shift, objectKey, sha256: sha },
    }, d.clock));
    return { sheetVersion: version, replaced: true };
  });
}

export async function batchStatus(d: Deps, batchId: string) {
  const [b] = await d.db.select().from(batches).where(eq(batches.id, batchId));
  if (!b) throw new HttpError(404, "no such batch");
  // received: held from this batch (possibly replaced since) or with exactly this batch's bytes.
  // conflict: held, but with other bytes from another batch: this batch's sheet is NOT stored and a person must look.
  const { rows } = await d.db.execute<{ sheet_id: string; state: "received" | "missing" | "conflict" }>(sql`
    select bs.sheet_id, case when s.sheet_id is null then 'missing'
      when s.batch_id = bs.batch_id or s.sha256 = bs.sha256 then 'received' else 'conflict' end as state
    from batch_sheets bs left join sheets s on s.sheet_id = bs.sheet_id where bs.batch_id = ${batchId} order by bs.sheet_id`);
  const by = (st: string) => rows.filter((r) => r.state === st).map((r) => r.sheet_id);
  return {
    batchId, hubId: b.hubId, shift: b.shift, declared: b.declared,
    received: by("received").length, missing: by("missing"), conflicts: by("conflict"),
    sheets: rows.map((r) => r.sheet_id),
  };
}
