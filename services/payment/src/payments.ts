import { appendOutbox, HttpError, makeEvent, type Clock, type Db, type Logger, type Tx } from "@ph/shared";
import { and, eq, ne, sql } from "drizzle-orm";
import { decide, type AttemptStatus, type Signal } from "./decide.js";
import type { GatewayClient } from "./gateway-client.js";
import { feeAccounts, paymentAttempts, refunds } from "./schema.js";

export const EXAM_FEE = "exam_fee";
export interface Deps { db: Db; clock: Clock; log: Logger; gateway: GatewayClient; callbackUrl: string }

const lockFee = async (tx: Tx, applicantId: string) =>
  (await tx.select().from(feeAccounts).where(eq(feeAccounts.applicantId, applicantId)).for("update"))[0];

/**
 * Start (or resume) paying the exam fee. Never creates a second open attempt: a retry after a
 * timeout gets the same attempt, and the gateway is idempotent on the attempt id.
 */
export async function startPayment(d: Deps, applicantId: string) {
  const { status, attempt } = await d.db.transaction(async (tx) => {
    const fee = await lockFee(tx, applicantId);
    if (!fee) throw new HttpError(404, "no fee account for this applicant");
    if (fee.status !== "awaiting_payment") throw new HttpError(409, `fee is ${fee.status}`);
    const [open] = await tx.select().from(paymentAttempts).where(and(
      eq(paymentAttempts.applicantId, applicantId), eq(paymentAttempts.purpose, EXAM_FEE), eq(paymentAttempts.status, "initiated"),
    ));
    if (open) return { status: 200, attempt: open };
    const now = d.clock.now();
    const [created] = await tx.insert(paymentAttempts).values({
      applicantId, purpose: EXAM_FEE, amountPaise: fee.amountPaise, status: "initiated", createdAt: now, updatedAt: now,
    }).returning();
    return { status: 201, attempt: created! };
  });

  // Outside the transaction: never hold row locks while waiting on the network.
  try {
    await d.gateway.createOrder({ attemptId: attempt.id, amountPaise: attempt.amountPaise, callbackUrl: d.callbackUrl });
  } catch (err) {
    // A timeout does not mean the order failed; the reconciler will ask the gateway later.
    d.log.warn({ err, attemptId: attempt.id }, "gateway createOrder failed or timed out; attempt stays initiated");
  }
  return { status, attempt };
}

/**
 * Apply one gateway signal (callback or status query) to an attempt. Locks the applicant's fee
 * row first, then the attempt, so all signals for one applicant are applied one at a time.
 */
export async function applySignal(d: Deps, attemptId: string, s: Signal & { gatewayTxnId?: string | null }) {
  return d.db.transaction(async (tx) => {
    const [peek] = await tx.select({ applicantId: paymentAttempts.applicantId }).from(paymentAttempts).where(eq(paymentAttempts.id, attemptId));
    if (!peek) return { code: 404 as const };
    await lockFee(tx, peek.applicantId);
    const [attempt] = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attemptId)).for("update");
    const a = attempt!;
    const [other] = await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(and(
      eq(paymentAttempts.applicantId, a.applicantId), eq(paymentAttempts.purpose, a.purpose),
      eq(paymentAttempts.status, "succeeded"), ne(paymentAttempts.id, a.id),
    ));

    const decision = decide({ status: a.status as AttemptStatus, amountPaise: a.amountPaise }, !!other, s);
    if ("reject" in decision) {
      d.log.error({ attemptId, signal: s, reason: decision.reject }, "gateway signal rejected");
      return { code: 422 as const, reason: decision.reject };
    }
    const now = d.clock.now();
    await tx.update(paymentAttempts).set({
      status: decision.next,
      gatewayTxnId: s.gatewayTxnId ?? a.gatewayTxnId,
      updatedAt: now,
    }).where(eq(paymentAttempts.id, a.id));

    for (const effect of decision.effects) {
      if (effect === "mark_fee_paid") {
        await tx.update(feeAccounts).set({ status: "paid" }).where(eq(feeAccounts.applicantId, a.applicantId));
        await appendOutbox(tx, makeEvent({
          type: "fee.settled", version: 1, aggregateId: a.applicantId, producer: "payment",
          payload: { applicantId: a.applicantId, method: "payment", attemptId: a.id, amountPaise: a.amountPaise },
        }, d.clock));
      } else {
        const [refund] = await tx.insert(refunds).values({ attemptId: a.id, amountPaise: a.amountPaise, status: "requested", createdAt: now })
          .onConflictDoNothing().returning();
        if (refund) {
          await appendOutbox(tx, makeEvent({
            type: "payment.refund-requested", version: 1, aggregateId: a.applicantId, producer: "payment",
            payload: { refundId: refund.id, attemptId: a.id, applicantId: a.applicantId, amountPaise: a.amountPaise, reason: "duplicate_charge" },
          }, d.clock));
        }
      }
    }
    if (decision.next !== a.status) d.log.info({ attemptId, from: a.status, to: decision.next, source: s.source }, "attempt transition");
    return { code: 200 as const, status: decision.next };
  });
}

/** Re-check stale initiated attempts against the gateway's status query. Returns how many were checked. */
export async function reconcileOnce(d: Deps, staleAfterMs: number, batch = 200): Promise<number> {
  const cutoff = new Date(d.clock.now().getTime() - staleAfterMs);
  const stale = await d.db.select({ id: paymentAttempts.id, amountPaise: paymentAttempts.amountPaise }).from(paymentAttempts)
    .where(and(eq(paymentAttempts.status, "initiated"), sql`${paymentAttempts.updatedAt} < ${cutoff.toISOString()}`))
    .orderBy(paymentAttempts.updatedAt).limit(batch);
  for (const a of stale) {
    try {
      const st = await d.gateway.status(a.id);
      const r = await applySignal(d, a.id, { source: "status", status: st.status, amountPaise: st.amountPaise ?? a.amountPaise, gatewayTxnId: st.gatewayTxnId });
      if (r.code === 200 && r.status === "initiated") {
        await d.db.update(paymentAttempts).set({ updatedAt: d.clock.now() }).where(and(eq(paymentAttempts.id, a.id), eq(paymentAttempts.status, "initiated")));
      }
    } catch (err) {
      d.log.warn({ err, attemptId: a.id }, "reconcile: gateway status query failed; will retry next tick");
    }
  }
  return stale.length;
}
