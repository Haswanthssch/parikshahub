import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/**
 * One row per thing to pay for: an applicant's exam fee, or one answer key objection (purpose "objection",
 * keyed by the objection id). Amounts are integer paise.
 */
export const feeAccounts = pgTable(
  "fee_accounts",
  {
    applicantId: uuid("applicant_id").primaryKey(),
    purpose: text("purpose").notNull().default("exam_fee"),
    amountPaise: integer("amount_paise").notNull(),
    status: text("status").notNull(),
    traceId: text("trace_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("fee_status_valid", sql`${t.status} in ('awaiting_payment', 'waived', 'paid')`),
    check("fee_amount_non_negative", sql`${t.amountPaise} >= 0`),
  ],
);

/**
 * One row per attempt to pay at the gateway. The attempt id is the merchant reference the gateway
 * sees, so retries of the same attempt can never become a second charge.
 */
export const paymentAttempts = pgTable(
  "payment_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicantId: uuid("applicant_id").notNull(),
    purpose: text("purpose").notNull(),
    amountPaise: integer("amount_paise").notNull(),
    status: text("status").notNull(),
    gatewayTxnId: text("gateway_txn_id"),
    /** True once the gateway confirmed this order can never be charged (cancelled/voided). */
    gatewayClosed: boolean("gateway_closed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("attempt_status_valid", sql`${t.status} in ('initiated', 'succeeded', 'failed', 'duplicate_refunding')`),
    // At most one open attempt per applicant and purpose: a retry reuses it instead of charging again.
    uniqueIndex("one_open_attempt").on(t.applicantId, t.purpose).where(sql`status = 'initiated'`),
    // At most one successful attempt per applicant and purpose (invariant 1, enforced by the database).
    uniqueIndex("one_successful_attempt").on(t.applicantId, t.purpose).where(sql`status = 'succeeded'`),
    index("attempts_initiated_by_age").on(t.updatedAt).where(sql`status = 'initiated'`),
  ],
);

/** A refund (a duplicate charge, or an upheld objection's fee). One per attempt, so it can be requested only once. */
export const refunds = pgTable(
  "refunds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    attemptId: uuid("attempt_id").notNull().unique(),
    amountPaise: integer("amount_paise").notNull(),
    status: text("status").notNull(),
    reason: text("reason").notNull().default("duplicate_charge"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** When the refund-requested event was last (re)published; the sweeper re-sends stale ones. */
    lastPublishedAt: timestamp("last_published_at", { withTimezone: true }),
  },
  (t) => [check("refund_status_valid", sql`${t.status} in ('requested', 'refunded')`)],
);
