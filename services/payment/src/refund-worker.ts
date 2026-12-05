import { appendOutbox, makeEvent, PoisonMessageError } from "@ph/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { bootPayment } from "./deps.js";
import { refunds } from "./schema.js";

/**
 * Refund worker: pays back duplicate charges. Exactly-once comes from two keys:
 * the gateway is idempotent on refundId, and our row moves requested → refunded only once.
 * A failed or timed-out gateway call throws, so the broker retries with back-off.
 */
const { svc, deps } = await bootPayment("payment-refund-worker", 4013);
const { broker, db, clock, log } = svc;
const RefundRequestedV1 = z.object({ refundId: z.uuid(), attemptId: z.uuid(), amountPaise: z.number().int().positive() });
const queue = "payment.refund-worker";

await broker.consume(queue, async (e) => {
  const p = RefundRequestedV1.safeParse(e.payload);
  if (!p.success) throw new PoisonMessageError(`bad payment.refund-requested.v1 payload: ${p.error.message}`);
  const [row] = await db.select().from(refunds).where(eq(refunds.id, p.data.refundId));
  if (!row) throw new Error(`refund ${p.data.refundId} not found`);
  if (row.status === "refunded") return; // duplicate delivery

  // Network call outside any transaction; idempotent at the gateway by refundId.
  await deps.gateway.refund({ refundId: row.id, attemptId: row.attemptId, amountPaise: row.amountPaise });

  await db.transaction(async (tx) => {
    const done = await tx.update(refunds).set({ status: "refunded", completedAt: clock.now() })
      .where(and(eq(refunds.id, row.id), eq(refunds.status, "requested"))).returning();
    if (done.length) {
      await appendOutbox(tx, makeEvent({
        type: "payment.refunded", version: 1, aggregateId: row.attemptId, producer: "payment", causationId: e.eventId,
        payload: { refundId: row.id, attemptId: row.attemptId, amountPaise: row.amountPaise },
      }, clock));
      log.info({ refundId: row.id, attemptId: row.attemptId }, "refund completed");
    }
  });
}, { prefetch: 5 });

svc.listen();
