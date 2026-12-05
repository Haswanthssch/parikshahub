import { index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/** A hub's batch: its manifest is fixed once declared (same id + different manifest = 409). */
export const batches = pgTable("batches", {
  id: text("id").primaryKey(),
  /** Which exam sitting the sheets belong to; scoring keeps exams apart. */
  exam: text("exam").notNull().default("pariksha-2026"),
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
  exam: text("exam").notNull().default("pariksha-2026"),
  hubId: text("hub_id").notNull(),
  shift: integer("shift").notNull(),
  sha256: text("sha256").notNull(),
  objectKey: text("object_key").notNull(),
  /** 1 = as uploaded; each staff-approved rescan of a damaged sheet is n+1 (see sheet_replacements). */
  version: integer("version").notNull().default(1),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
}, (t) => [index("sheets_batch").on(t.batchId)]);

/** Audit trail: every replacement of a held image, with who/why. */
export const sheetReplacements = pgTable("sheet_replacements", {
  sheetId: text("sheet_id").notNull(),
  version: integer("version").notNull(),
  previousSha256: text("previous_sha256").notNull(),
  sha256: text("sha256").notNull(),
  reason: text("reason").notNull(),
  replacedAt: timestamp("replaced_at", { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.sheetId, t.version] })]);
