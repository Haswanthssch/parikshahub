import { doublePrecision, index, uniqueIndex, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { Key } from "./score.js";

export { inbox, outbox } from "@ph/shared/tables";

/** Answer keys are versioned data per (exam, shift): each shift sits a different paper. Never updated in place. */
export const answerKeys = pgTable("answer_keys", {
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  version: integer("version").notNull(),
  answers: jsonb("answers").$type<Key>().notNull(),
  reason: text("reason").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
  /** Experts mark a key version final once objections are settled; results publish only from final keys. */
  finalisedAt: timestamp("finalised_at", { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.exam, t.shift, t.version] })]);

/** One row per sheet (latest version from scan). marks = what scoring uses: machine-read, or a reviewer's. */
export const sheets = pgTable("sheets", {
  sheetId: text("sheet_id").primaryKey(),
  sheetVersion: integer("sheet_version").notNull(),
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  candidateId: text("candidate_id"),
  objectKey: text("object_key").notNull(),
  status: text("status").$type<"read" | "needs_review" | "corrupt">().notNull(),
  machineMarks: jsonb("machine_marks").$type<string[]>(),
  marks: jsonb("marks").$type<string[]>(),
  reviewer: text("reviewer"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
}, (t) => [index("sheets_exam_shift_status").on(t.exam, t.shift, t.status), index("sheets_candidate").on(t.candidateId)]);

/** One score per (sheet version, key version): a redelivered or re-run job can never score a sheet twice. */
export const scores = pgTable("scores", {
  sheetId: text("sheet_id").notNull(),
  sheetVersion: integer("sheet_version").notNull(),
  keyVersion: integer("key_version").notNull(),
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  raw: doublePrecision("raw").notNull(),
  correct: integer("correct").notNull(),
  wrong: integer("wrong").notNull(),
  blank: integer("blank").notNull(),
  scoredAt: timestamp("scored_at", { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.sheetId, t.sheetVersion, t.keyVersion] }), index("scores_exam_shift_key").on(t.exam, t.shift, t.keyVersion)]);

/** A re-score of one shift against one key version (created once, with its chunk jobs, in one transaction). */
export const rescores = pgTable("rescores", {
  seq: integer("seq").generatedAlwaysAsIdentity(),
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  keyVersion: integer("key_version").notNull(),
  total: integer("total").notNull(),
  chunks: integer("chunks").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.exam, t.shift, t.keyVersion] })]);

/** Chunks of a re-score that have finished (redelivery-safe progress: the last one triggers normalisation). */
export const rescoreChunks = pgTable("rescore_chunks", {
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  keyVersion: integer("key_version").notNull(),
  chunk: integer("chunk").notNull(),
}, (t) => [primaryKey({ columns: [t.exam, t.shift, t.keyVersion, t.chunk] })]);

/** Normalisation is versioned data: which key versions it used, the statistics, and a hash of its inputs. */
export const normalisations = pgTable("normalisations", {
  exam: text("exam").notNull(),
  version: integer("version").notNull(),
  keyVersions: jsonb("key_versions").$type<Record<string, number>>().notNull(),
  stats: jsonb("stats").notNull(),
  excluded: jsonb("excluded").$type<{ corrupt: number }>().notNull(),
  inputsHash: text("inputs_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.exam, t.version] })]);

/** Invariant 5: each mark names its sheet (and version), key version and normalisation version. */
export const normalisedMarks = pgTable("normalised_marks", {
  exam: text("exam").notNull(),
  version: integer("version").notNull(),
  candidateId: text("candidate_id").notNull(),
  sheetId: text("sheet_id").notNull(),
  sheetVersion: integer("sheet_version").notNull(),
  shift: integer("shift").notNull(),
  keyVersion: integer("key_version").notNull(),
  raw: doublePrecision("raw").notNull(),
  wrong: integer("wrong").notNull(),
  normalised: doublePrecision("normalised").notNull(),
}, (t) => [primaryKey({ columns: [t.exam, t.version, t.candidateId] }), index("normalised_candidate").on(t.candidateId)]);

/** Things a person must be told about (scenario 16: corrupt sheet images). */
export const alerts = pgTable("alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  exam: text("exam").notNull(),
  sheetId: text("sheet_id").notNull(),
  sheetVersion: integer("sheet_version").notNull(),
  kind: text("kind").notNull(),
  detail: text("detail").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (t) => [index("alerts_exam").on(t.exam), uniqueIndex("alerts_once").on(t.sheetId, t.sheetVersion, t.kind)]);

/**
 * Answer key objections (block O1). One per (candidate, exam, shift, question): filing again returns it.
 * The ₹100 fee lives in payment (fee account keyed by this id); attemptId is the payment that settled it.
 */
export const objections = pgTable("objections", {
  id: uuid("id").primaryKey().defaultRandom(),
  candidateId: text("candidate_id").notNull(),
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  question: integer("question").notNull(),
  keyVersion: integer("key_version").notNull(),
  claim: text("claim").notNull(),
  status: text("status").$type<"awaiting_payment" | "paid" | "upheld" | "rejected">().notNull(),
  attemptId: uuid("attempt_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
}, (t) => [uniqueIndex("objection_once").on(t.candidateId, t.exam, t.shift, t.question), index("objections_question").on(t.exam, t.shift, t.question, t.status)]);

/** The experts' decision on one question. Made once; it applies to every paid objection on that question, now or later. */
export const objectionDecisions = pgTable("objection_decisions", {
  exam: text("exam").notNull(),
  shift: integer("shift").notNull(),
  question: integer("question").notNull(),
  outcome: text("outcome").$type<"upheld" | "rejected">().notNull(),
  reason: text("reason").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.exam, t.shift, t.question] })]);
