import { sql } from "drizzle-orm";
import { check, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

/** One row per applicant: what they owe for the exam fee. Amounts are integer paise. */
export const feeAccounts = pgTable(
  "fee_accounts",
  {
    applicantId: uuid("applicant_id").primaryKey(),
    amountPaise: integer("amount_paise").notNull(),
    status: text("status").notNull(),
    traceId: text("trace_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("fee_status_valid", sql`${t.status} in ('awaiting_payment', 'waived')`),
    check("fee_amount_non_negative", sql`${t.amountPaise} >= 0`),
  ],
);
