import { sql } from "drizzle-orm";
import { pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { Tx } from "./db.js";

/** Records which events each consumer has already applied. Written in the same tx as the effect. */
export const inbox = pgTable(
  "inbox",
  {
    consumer: text("consumer").notNull(),
    eventId: uuid("event_id").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);

/** True if this is the first time `consumer` sees `eventId` (the row is inserted); false for a duplicate. */
export async function claimInbox(tx: Tx, consumer: string, eventId: string): Promise<boolean> {
  const r = await tx.execute(
    sql`insert into inbox (consumer, event_id) values (${consumer}, ${eventId}) on conflict do nothing`,
  );
  return (r.rowCount ?? 0) === 1;
}
