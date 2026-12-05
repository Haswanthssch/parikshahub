import { sql } from "drizzle-orm";
import { index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/** One release = admit cards for every seat of one (frozen) allocation run. */
export const releases = pgTable("releases", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Release order: a card from an older release never replaces one from a newer release. */
  seq: integer("seq").generatedAlwaysAsIdentity(),
  runId: uuid("run_id").notNull().unique(),
  status: text("status").notNull(), // enqueuing | enqueued
  /** Last applicant id enqueued (pages are in id order), so a crashed enqueue resumes. */
  cursor: uuid("cursor"),
  total: integer("total").notNull().default(0),
  generated: integer("generated").notNull().default(0),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
  enqueuedAt: timestamp("enqueued_at", { withTimezone: true }),
});

/** Every card a release must produce: the "no gaps" check compares these with admit_cards. */
export const cardRequests = pgTable("card_requests", {
  releaseId: uuid("release_id").notNull(),
  applicantId: uuid("applicant_id").notNull(),
  /** Position in the bulk run, for "about N ahead of you". */
  seq: integer("seq").notNull(),
  status: text("status").notNull(), // queued | ready
}, (t) => [primaryKey({ columns: [t.releaseId, t.applicantId] }), index("card_requests_applicant").on(t.applicantId)]);

export const admitCards = pgTable("admit_cards", {
  /** Derived from the card's inputs, so regenerating the same card yields the same id and QR. */
  id: uuid("id").primaryKey(),
  applicantId: uuid("applicant_id").notNull(),
  version: integer("version").notNull(),
  runId: uuid("run_id").notNull(),
  releaseSeq: integer("release_seq").notNull(),
  centreCode: text("centre_code").notNull(),
  shift: integer("shift").notNull(),
  seatType: text("seat_type").notNull(),
  photoVersion: integer("photo_version").notNull(),
  objectKey: text("object_key").notNull(),
  status: text("status").notNull(), // valid | replaced | revoked
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  replacedAt: timestamp("replaced_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("admit_cards_version").on(t.applicantId, t.version),
  // Invariant: at most one valid card per candidate, enforced by the database.
  uniqueIndex("one_valid_card").on(t.applicantId).where(sql`status = 'valid'`),
]);
