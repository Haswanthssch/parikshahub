import { appendOutbox, HttpError, makeEvent, runWithTrace, type Clock, type Db, type Logger, type Tx } from "@ph/shared";
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { decide, type AttemptStatus, type Signal } from "./decide.js";
import type { GatewayClient } from "./gateway-client.js";
import { feeAccounts, paymentAttempts, refunds } from "./schema.js";

export const EXAM_FEE = "exam_fee";
/** Answer key objection fee. Its fee account and attempts use the objection id as the payer id (applicant_id). */
export const OBJECTION = "objection";
export const OBJECTION_FEE_PAISE = 10_000;
export interface Deps { db: Db; clock: Clock; log: Logger; gateway: GatewayClient; callbackUrl: string }

const lockFee = async (tx: Tx, applicantId: string) =>
  (await tx.select().from(feeAccounts).where(eq(feeAccounts.applicantId, applicantId)).for("update"))[0];

const unclosedFailed = (applicantId: string, purpose: string) => and(
  eq(paymentAttempts.applicantId, applicantId), eq(paymentAttempts.purpose, purpose),
  eq(paymentAttempts.status, "failed"), eq(paymentAttempts.gatewayClosed, false),
);

/**
 * Ask the gateway to void a failed attempt's order. Its answer is authoritative:
 * "success" means it was charged after all (applied as a success signal);
 * "cancelled" means it can never be charged, so the attempt is closed.
 */
export async function closeAtGateway(d: Deps, a: { id: string; amountPaise: number }) {
  const r = await d.gateway.cancel(a.id);
  if (r.status === "success") {
    return applySignal(d, a.id, { source: "status", status: "success", amountPaise: r.amountPaise ?? -1, gatewayTxnId: r.gatewayTxnId });
  }
  await d.db.update(paymentAttempts).set({ gatewayClosed: true, updatedAt: d.clock.now() }).where(eq(paymentAttempts.id, a.id));
  return { code: 200 as const, status: "failed" as AttemptStatus };
}

/**
 * Start (or resume) paying a fee (the exam fee, or an objection fee). Never creates a second open attempt, and
 * never creates a new one while an earlier "failed" attempt could still be charged: those are voided first.
 */
export async function startPayment(d: Deps, applicantId: string, purpose = EXAM_FEE) {
  // Phase 1: reuse an open attempt, or find earlier failed attempts that are not yet voided.
  const first = await d.db.transaction(async (tx) => {
    const fee = await lockFee(tx, applicantId);
    if (!fee || fee.purpose !== purpose) throw new HttpError(404, "no fee account for this applicant");
    if (fee.status !== "awaiting_payment") throw new HttpError(409, `fee is ${fee.status}`);
    const [open] = await tx.select().from(paymentAttempts).where(and(
      eq(paymentAttempts.applicantId, applicantId), eq(paymentAttempts.purpose, purpose), eq(paymentAttempts.status, "initiated"),
    ));
    if (open) return { open };
    return { toClose: await tx.select().from(paymentAttempts).where(unclosedFailed(applicantId, purpose)) };
  });

  let result: { status: number; attempt: typeof paymentAttempts.$inferSelect };
  if (first.open) {
    result = { status: 200, attempt: first.open };
  } else {
    // Phase 2 (no transaction held across the network): void earlier failed orders.
    for (const a of first.toClose ?? []) {
      try {
        await closeAtGateway(d, a);
      } catch (err) {
        d.log.warn({ err, attemptId: a.id }, "could not void earlier attempt at gateway");
        throw new HttpError(503, "an earlier payment attempt is still being verified with the gateway; try again shortly");
      }
    }
    // Phase 3: re-check under the lock (an earlier attempt may have turned out paid) and create.
    result = await d.db.transaction(async (tx) => {
      const fee = await lockFee(tx, applicantId);
      if (fee!.status !== "awaiting_payment") throw new HttpError(409, `fee is ${fee!.status}`);
      const [open] = await tx.select().from(paymentAttempts).where(and(
        eq(paymentAttempts.applicantId, applicantId), eq(paymentAttempts.purpose, purpose), eq(paymentAttempts.status, "initiated"),
      ));
      if (open) return { status: 200, attempt: open };
      const [stillOpen] = await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(unclosedFailed(applicantId, purpose));
      if (stillOpen) throw new HttpError(503, "an earlier payment attempt is still being verified with the gateway; try again shortly");
      const now = d.clock.now();
      const [created] = await tx.insert(paymentAttempts).values({
        applicantId, purpose, amountPaise: fee!.amountPaise, status: "initiated", createdAt: now, updatedAt: now,
      }).returning();
      return { status: 201, attempt: created! };
    });
  }

  try {
    await d.gateway.createOrder({ attemptId: result.attempt.id, amountPaise: result.attempt.amountPaise, callbackUrl: d.callbackUrl });
  } catch (err) {
    // A timeout does not mean the order failed; the reconciler will ask the gateway later.
    d.log.warn({ err, attemptId: result.attempt.id }, "gateway createOrder failed or timed out; attempt stays initiated");
  }
  return result;
}

/**
 * Apply one gateway signal (callback, status query or cancel answer) to an attempt. Locks the
 * applicant's fee row first, then the attempt, so all signals for one applicant are applied one at a time.
 */
export async function applySignal(d: Deps, attemptId: string, s: Signal & { gatewayTxnId?: string | null }) {
  return d.db.transaction(async (tx) => {
    const [peek] = await tx.select({ applicantId: paymentAttempts.applicantId }).from(paymentAttempts).where(eq(paymentAttempts.id, attemptId));
    if (!peek) return { code: 404 as const };
    const fee = await lockFee(tx, peek.applicantId);
    // Gateway callbacks and reconciler polls are new requests with new trace ids. Events about this
    // fee carry the trace id of the original application, so one id follows the candidate end to end.
    const traced = <T>(fn: () => T): T => (fee ? runWithTrace(fee.traceId, fn) : fn());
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
        await appendOutbox(tx, traced(() => makeEvent(a.purpose === OBJECTION ? {
          type: "objection-fee.settled", version: 1, aggregateId: a.applicantId, producer: "payment",
          payload: { objectionId: a.applicantId, attemptId: a.id, amountPaise: a.amountPaise },
        } : {
          type: "fee.settled", version: 1, aggregateId: a.applicantId, producer: "payment",
          payload: { applicantId: a.applicantId, method: "payment", attemptId: a.id, amountPaise: a.amountPaise },
        }, d.clock)));
      } else {
        const [refund] = await tx.insert(refunds).values({
          attemptId: a.id, amountPaise: a.amountPaise, status: "requested", createdAt: now, lastPublishedAt: now,
        }).onConflictDoNothing().returning();
        if (refund) await appendOutbox(tx, traced(() => refundRequested(d.clock, refund, a.applicantId)));
      }
    }
    if (decision.next !== a.status) d.log.info({ attemptId, from: a.status, to: decision.next, source: s.source }, "attempt transition");
    return { code: 200 as const, status: decision.next };
  });
}

const refundRequested = (clock: Clock, r: { id: string; attemptId: string; amountPaise: number; reason: string }, applicantId: string) =>
  makeEvent({
    type: "payment.refund-requested", version: 1, aggregateId: applicantId, producer: "payment",
    payload: { refundId: r.id, attemptId: r.attemptId, applicantId, amountPaise: r.amountPaise, reason: r.reason },
  }, clock);

/**
 * An upheld objection's fee goes back: one refund on its successful attempt. The refund is unique per attempt,
 * so a repeated "upheld" event (or a second decision run) can never request it twice; the refund worker
 * and the gateway's refundId key make paying it out exactly once.
 */
export async function refundUpheldObjection(tx: Tx, clock: Clock, objectionId: string) {
  const [a] = await tx.select().from(paymentAttempts).where(and(
    eq(paymentAttempts.applicantId, objectionId), eq(paymentAttempts.purpose, OBJECTION), eq(paymentAttempts.status, "succeeded"),
  ));
  // Scoring decides only objections whose payment succeeded, so this is a bug or a race: retry, then DLQ.
  if (!a) throw new Error(`objection ${objectionId} has no successful payment to refund`);
  const now = clock.now();
  const [refund] = await tx.insert(refunds).values({
    attemptId: a.id, amountPaise: a.amountPaise, status: "requested", reason: "objection_upheld", createdAt: now, lastPublishedAt: now,
  }).onConflictDoNothing().returning();
  if (refund) await appendOutbox(tx, refundRequested(clock, refund, objectionId));
  return refund ?? null;
}

/**
 * One reconciler pass:
 * - stale "initiated" attempts: ask the gateway's status query;
 * - "failed" attempts not yet voided (within the recheck window): void them at the gateway, which
 *   also reveals a charge hidden behind a wrong "failed" status.
 */
export async function reconcileOnce(d: Deps, staleAfterMs: number, failedRecheckWindowMs = 72 * 3600_000, batch = 200): Promise<number> {
  const now = d.clock.now().getTime();
  const stale = new Date(now - staleAfterMs).toISOString();
  const windowStart = new Date(now - failedRecheckWindowMs).toISOString();
  // Claim a batch atomically: SKIP LOCKED + bumping updated_at is a lease, so other reconciler
  // copies neither wait on these rows nor see them as stale until staleAfterMs passes again.
  const { rows: due } = await d.db.execute<{ id: string; status: string; amountPaise: number }>(sql`
    update payment_attempts set updated_at = ${d.clock.now().toISOString()}
    where id in (
      select id from payment_attempts
      where updated_at < ${stale}
        and (status = 'initiated' or (status = 'failed' and gateway_closed = false and created_at > ${windowStart}))
      order by updated_at limit ${batch}
      for update skip locked)
    returning id, status, amount_paise as "amountPaise"`);

  for (const a of due) {
    try {
      if (a.status === "failed") {
        await closeAtGateway(d, a);
        continue;
      }
      const st = await d.gateway.status(a.id);
      // A non-pending answer without an amount cannot be checked, so it is rejected (-1 never matches).
      const amountPaise = st.status === "pending" ? a.amountPaise : (st.amountPaise ?? -1);
      const r = await applySignal(d, a.id, { source: "status", status: st.status, amountPaise, gatewayTxnId: st.gatewayTxnId });
      if (r.code !== 200 || r.status === "initiated") {
        // Push it to the back of the queue so a stuck attempt cannot starve the others.
        await d.db.update(paymentAttempts).set({ updatedAt: d.clock.now() }).where(and(eq(paymentAttempts.id, a.id), eq(paymentAttempts.status, "initiated")));
      }
    } catch (err) {
      d.log.warn({ err, attemptId: a.id }, "reconcile: gateway call failed; will retry next tick");
    }
  }
  return due.length;
}

/**
 * Refund sweeper: a refund still "requested" whose event was last published long ago is published
 * again (same refundId, so the worker and gateway stay idempotent). Covers messages lost or parked in a DLQ.
 */
export async function sweepRefunds(d: Deps, resendAfterMs: number, batch = 100): Promise<number> {
  const cutoff = new Date(d.clock.now().getTime() - resendAfterMs).toISOString();
  return d.db.transaction(async (tx) => {
    const stuck = await tx.select().from(refunds)
      .where(and(eq(refunds.status, "requested"), or(isNull(refunds.lastPublishedAt), lt(refunds.lastPublishedAt, sql`${cutoff}::timestamptz`))))
      .limit(batch).for("update", { skipLocked: true });
    if (!stuck.length) return 0;
    const attempts = await tx.select({ id: paymentAttempts.id, applicantId: paymentAttempts.applicantId }).from(paymentAttempts)
      .where(inArray(paymentAttempts.id, stuck.map((r) => r.attemptId)));
    const applicantOf = new Map(attempts.map((a) => [a.id, a.applicantId]));
    for (const r of stuck) {
      await appendOutbox(tx, refundRequested(d.clock, r, applicantOf.get(r.attemptId)!));
      d.log.warn({ refundId: r.id }, "refund still pending; re-publishing request");
    }
    await tx.update(refunds).set({ lastPublishedAt: d.clock.now() }).where(inArray(refunds.id, stuck.map((r) => r.id)));
    return stuck.length;
  });
}
