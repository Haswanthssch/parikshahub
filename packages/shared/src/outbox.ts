import { inArray, sql } from "drizzle-orm";
import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { Db, Tx } from "./db.js";
import { routingKey, type EventEnvelope } from "./envelope.js";
import { withTimeout } from "./timeout.js";

/**
 * Transactional outbox. A service writes its state change AND the event announcing it in the
 * same DB transaction; the relay publishes later. Rows are never deleted: they are the
 * service's event history (used to rebuild read models).
 */
export const outbox = pgTable(
  "outbox",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    eventId: uuid("event_id").notNull().unique(),
    routingKey: text("routing_key").notNull(),
    envelope: jsonb("envelope").$type<EventEnvelope>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (t) => [index("outbox_unpublished_idx").on(t.id).where(sql`published_at is null`)],
);

export interface Publisher {
  /** Resolves only once the broker has confirmed the message is stored. */
  publish(e: EventEnvelope): Promise<void>;
}

/** Writes one or more events in the caller's transaction (one INSERT, ids in the given order). */
export async function appendOutbox(tx: Tx, e: EventEnvelope | EventEnvelope[]): Promise<void> {
  const list = Array.isArray(e) ? e : [e];
  if (!list.length) return;
  await tx.insert(outbox).values(list.map((x) => ({ eventId: x.eventId, routingKey: routingKey(x), envelope: x })));
}

export function createRelay(o: {
  db: Db;
  publisher: Publisher;
  batchSize?: number;
  intervalMs?: number;
  /** Max wait for a batch's broker confirms; on timeout the batch rolls back and is retried. */
  publishTimeoutMs?: number;
  afterPublishHook?: (e: EventEnvelope) => void;
  onError?: (err: unknown) => void;
}) {
  const batchSize = o.batchSize ?? 100;
  const intervalMs = o.intervalMs ?? 200;
  const publishTimeoutMs = o.publishTimeoutMs ?? 10_000;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let stopped = false;

  /**
   * Claims a batch with FOR UPDATE SKIP LOCKED (so parallel relays take different rows),
   * publishes in id order, then marks published in the same transaction. A crash before
   * commit rolls the marks back: the batch is re-sent (at-least-once), consumers dedupe.
   */
  async function runOnce(): Promise<number> {
    return o.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ id: number; envelope: EventEnvelope }>(
        sql`select id, envelope from outbox where published_at is null order by id limit ${batchSize} for update skip locked`,
      );
      // Send the whole batch in id order, then wait for all confirms together: one round trip per
      // batch instead of per message. Any failure or timeout rolls the whole batch back (re-sent later).
      await withTimeout(
        Promise.all(rows.map((r) => o.publisher.publish(r.envelope).then(() => o.afterPublishHook?.(r.envelope)))),
        publishTimeoutMs, "outbox publish batch",
      );
      if (rows.length) {
        const ids = rows.map((r) => Number(r.id));
        await tx.update(outbox).set({ publishedAt: sql`now()` }).where(inArray(outbox.id, ids));
      }
      return rows.length;
    });
  }

  async function loop() {
    if (stopped) return;
    try {
      running = runOnce();
      const n = (await running) as number;
      timer = setTimeout(loop, n === batchSize ? 0 : intervalMs);
    } catch (err) {
      o.onError?.(err);
      timer = setTimeout(loop, intervalMs * 5);
    }
  }

  return {
    runOnce,
    start: () => { stopped = false; void loop(); },
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await running?.catch(() => {});
    },
  };
}
