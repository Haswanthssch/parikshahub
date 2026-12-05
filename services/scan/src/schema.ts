import { index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/** A hub's batch: its manifest is fixed once declared (same id + different manifest = 409). */
export const batches = pgTable("batches", {
  id: text("id").primaryKey(),
  hubId: text("hub_id").notNull(),
  shift: integer("shift").notNull(),
  manifestSha: text("manifest_sha").notNull(),
  declared: integer("declared").notNull(),
  declaredAt: timestamp("declared_at", { withTimezone: true }).notNull(),
});

export const batchSheets = pgTable("batch_sheets", {
  batchId: text("batch_id").notNull(),
  sheetId: text("sheet_id").notNull(),
  sha256: text("sha256").notNull(),
}, (t) => [primaryKey({ columns: [t.batchId, t.sheetId] })]);

/** Invariant 4: one row per physical sheet, ever. The image is in S3; the row and its event commit together. */
export const sheets = pgTable("sheets", {
  sheetId: text("sheet_id").primaryKey(),
  batchId: text("batch_id").notNull(),
  hubId: text("hub_id").notNull(),
  shift: integer("shift").notNull(),
  sha256: text("sha256").notNull(),
  objectKey: text("object_key").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
}, (t) => [index("sheets_batch").on(t.batchId)]);
