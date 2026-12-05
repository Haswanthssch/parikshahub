import { date, doublePrecision, index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/**
 * Invariant 7: a published result is never edited. Each publication or correction is a new numbered revision
 * with a reason, built from one immutable normalisation version, and visible from its publish minute.
 */
export const revisions = pgTable("revisions", {
  exam: text("exam").notNull(),
  revision: integer("revision").notNull(),
  normalisationVersion: integer("normalisation_version").notNull(),
  publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
  reason: text("reason").notNull(),
  status: text("status").$type<"building" | "ready">().notNull(),
  candidates: integer("candidates"),
  meritHash: text("merit_hash"),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
  readyAt: timestamp("ready_at", { withTimezone: true }),
  rebuiltAt: timestamp("rebuilt_at", { withTimezone: true }),
  rebuiltHash: text("rebuilt_hash"),
}, (t) => [primaryKey({ columns: [t.exam, t.revision] })]);

/** The merit list of one revision (the source the Redis read model is loaded from). */
export const entries = pgTable("entries", {
  exam: text("exam").notNull(),
  revision: integer("revision").notNull(),
  candidateId: text("candidate_id").notNull(),
  sheetId: text("sheet_id").notNull(),
  shift: integer("shift").notNull(),
  raw: doublePrecision("raw").notNull(),
  wrong: integer("wrong").notNull(),
  normalised: doublePrecision("normalised").notNull(),
  dob: date("dob"),
  rank: integer("rank").notNull(),
}, (t) => [primaryKey({ columns: [t.exam, t.revision, t.candidateId] }), index("entries_by_rank").on(t.exam, t.revision, t.rank)]);
