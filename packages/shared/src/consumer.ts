import type { Db, Tx } from "./db.js";
import type { EventEnvelope } from "./envelope.js";
import { claimInbox } from "./inbox.js";

/**
 * Wraps a handler so its effect and the inbox record commit in one transaction.
 * A redelivered event finds its inbox row and does nothing.
 */
export function idempotent(db: Db, consumer: string, fn: (e: EventEnvelope, tx: Tx) => Promise<void>) {
  return (e: EventEnvelope) =>
    db.transaction(async (tx) => {
      if (!(await claimInbox(tx, consumer, e.eventId))) return;
      await fn(e, tx);
    });
}
