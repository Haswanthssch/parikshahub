import { index, integer, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/** One notification sent to many candidates, e.g. "result of exam X, revision 2 is out". */
export const campaigns = pgTable("campaigns", {
  key: text("key").primaryKey(),
  exam: text("exam").notNull(),
  revision: integer("revision").notNull(),
  /** Nothing is sent before this (settable clock). */
  publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
  status: text("status").notNull(), // enqueuing | enqueued | done
  /** Last candidate id paged in from results (pages are in id order), so a crashed enqueue resumes. */
  cursor: text("cursor"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

/** Who must be reached for a campaign. */
export const recipients = pgTable("recipients", {
  campaignKey: text("campaign_key").notNull(),
  candidateId: text("candidate_id").notNull(),
}, (t) => [primaryKey({ columns: [t.campaignKey, t.candidateId] })]);

/**
 * Invariant 9: at most one message per (candidate, campaign, channel). Its id is the vendor's
 * idempotency key, so a retried send can never become a second message.
 */
export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  candidateId: text("candidate_id").notNull(),
  campaignKey: text("campaign_key").notNull(),
  channel: text("channel").notNull(), // whatsapp | sms
  status: text("status").notNull(), // queued | sent | delivered | failed
  attempts: integer("attempts").notNull().default(0),
  /** When the status last changed (settable clock): receipt and retry timeouts count from here. */
  statusAt: timestamp("status_at", { withTimezone: true }).notNull(),
}, (t) => [
  unique("messages_once_per_channel").on(t.candidateId, t.campaignKey, t.channel),
  index("messages_campaign").on(t.campaignKey, t.candidateId),
]);
