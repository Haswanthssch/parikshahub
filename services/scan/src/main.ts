import { fileURLToPath } from "node:url";
import { bootService, createObjectStore, express, HttpError } from "@ph/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { batchStatus, declareBatch, receiveSheet, replaceSheet, type Deps } from "./ingest.js";

/**
 * Scan ingestion: district hubs upload answer sheet images over poor networks. Resumable at sheet
 * level: declare the batch manifest, PUT each sheet, GET the batch to see what is still missing.
 */
const svc = await bootService({
  name: "scan", database: "scan", port: Number(process.env.PORT ?? 4004),
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
});
const d: Deps = { db: svc.db, clock: svc.clock, objects: await createObjectStore() };
// 64 chars: a 5,000-sheet manifest stays well under the 1 MB JSON body limit.
const SheetId = z.string().regex(/^[\w.-]{1,64}$/);

svc.app.put("/hub/batches/:batchId", async (req, res) => {
  const batchId = SheetId.parse(req.params.batchId);
  const b = z.object({
    exam: z.string().regex(/^[\w.-]{1,40}$/).default("pariksha-2026"),
    hubId: z.string().min(1).max(40), shift: z.number().int().min(1).max(3),
    // A hub sends a night as several batches of up to 5,000 sheets.
    sheets: z.array(z.object({ sheetId: SheetId, sha256: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(5_000),
  }).parse(req.body);
  if (new Set(b.sheets.map((s) => s.sheetId)).size !== b.sheets.length) throw new HttpError(400, "duplicate sheet ids in manifest");
  const r = await declareBatch(d, batchId, b.hubId, b.shift, b.sheets, b.exam);
  res.status(r.created ? 201 : 200).json(await batchStatus(d, batchId));
});

svc.app.put("/hub/batches/:batchId/sheets/:sheetId", express.raw({ type: () => true, limit: "2mb" }), async (req, res) => {
  const body = req.body as Buffer;
  if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, "empty body");
  const r = await receiveSheet(d, SheetId.parse(req.params.batchId), SheetId.parse(req.params.sheetId), body, req.header("x-content-sha256") ?? undefined);
  res.status(r.duplicate ? 200 : 201).json(r);
});

// Staff only (auth block A1): replace a damaged held image with a rescan.
svc.app.put("/admin/scan/sheets/:sheetId/replacement", express.raw({ type: () => true, limit: "2mb" }), async (req, res) => {
  const body = req.body as Buffer;
  if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, "empty body");
  const reason = z.string().trim().min(3).max(500).safeParse(req.header("x-reason"));
  if (!reason.success) throw new HttpError(400, "x-reason header is required");
  res.json(await replaceSheet(d, SheetId.parse(req.params.sheetId), body, reason.data, req.header("x-content-sha256") ?? undefined));
});

svc.app.get("/hub/batches/:batchId", async (req, res) => {
  res.json(await batchStatus(d, SheetId.parse(req.params.batchId)));
});

// Service to service (results' publication gate): is every declared sheet of the exam held, with no conflicts?
svc.app.get("/internal/scan/exams/:exam/completeness", async (req, res) => {
  const exam = z.string().regex(/^[\w.-]{1,40}$/).parse(req.params.exam);
  const { rows } = await svc.db.execute<{ declared: number; missing: number; conflicts: number }>(sql`
    select count(*)::int as declared,
      count(*) filter (where s.sheet_id is null)::int as missing,
      count(*) filter (where s.sheet_id is not null and s.batch_id <> bs.batch_id and s.sha256 <> bs.sha256)::int as conflicts
    from batches b join batch_sheets bs on bs.batch_id = b.id left join sheets s on s.sheet_id = bs.sheet_id where b.exam = ${exam}`);
  res.json({ exam, ...rows[0] });
});

svc.app.get("/admin/scan/stats", async (_req, res) => {
  const { rows } = await svc.db.execute(sql`
    select (select coalesce(sum(declared), 0)::int from batches) as declared,
           (select count(*)::int from sheets) as received,
           (select count(*)::int from batches) as batches`);
  res.json(rows[0]);
});

svc.listen();
