# Learning notes 02: Taking money exactly once

## The problem in one picture
```
candidate ──pay──▶ payment-api ──createOrder──▶ gateway   (may time out!)
                                   gateway ──callback──▶ payment-api   (may come 0, 1 or 2 times, late)
reconciler ──status?──▶ gateway   (may disagree with the callback)
```
Invariant 1: **no applicant is charged the exam fee more than once.**

## 1. Idempotency key at the money boundary
- **What.** The *attempt id* is our merchant reference at the gateway. The gateway treats a repeated `createOrder` with the same id as the same order.
- **Why.** The candidate (or our code) retries after a timeout. Without a stable key, each retry is a new charge.
- **How.** `POST /fees/:id/pay` returns the existing `initiated` attempt instead of creating a new one. The partial unique index `one_open_attempt` makes this hold even for 4 concurrent clicks.
- **Test.** `payment.test.ts › concurrent pay requests create one attempt` and `scenario 1`.

## 2. One decision function for every signal
- **What.** `decide(attempt, otherAttemptSucceeded, signal)` is a pure function. The callback handler and the reconciler both call it, through `applySignal`.
- **Why.** If two code paths each had their own "mark as paid" logic, sooner or later they would disagree. One small pure function is easy to test exhaustively.
- **Rules.** See ADR-0004. The core idea: **success is final; failure needs confirmation; a second success becomes a refund.**
- **Test.** `decide.test.ts`: table tests, plus a **property test**.
  - fast-check generates 2000 random sequences of charges, declines, duplicate callbacks and lying status queries.
  - It checks that at most one attempt is ever paid, and that every extra charge gets a refund.
  - When we deliberately broke the function, fast-check found the shortest failing story: *gateway lies "failed" → candidate pays again → both charged*.

## 3. Row locks to serialise one applicant
- **What.** `SELECT … FOR UPDATE` on the applicant's `fee_accounts` row before touching any attempt.
- **Why.** The late callback, the reconciler and a new pay click can all arrive in the same millisecond. Locking one row per applicant makes them take turns. Locking always in the same order (fee row, then attempt) prevents deadlocks.

## 4. Reconciler (a worker that polls the truth)
- **What.** A separate process. Every second, it finds attempts stuck in `initiated` for longer than `STALE_AFTER_MS` and asks the gateway's status endpoint.
- **Why.** Callbacks get lost. Without reconciliation the candidate would have paid and we would never know.
- **Failure handling.**
  - Gateway down: the error is logged and the attempt is retried next tick.
  - Reconciler killed: work waits; on restart it continues (manual check in STATUS).
  - Two reconcilers: both are safe, because `applySignal` locks and is idempotent.

## 4b. The bug review found, and why "void" fixes it
- **The hole.** Gateway charges attempt A. The callback is lost, and the status query wrongly says "failed". We mark A failed and never look again. The candidate is charged, and either pays again (charged twice, no refund) or is shown as unpaid.
- **Why the property test missed it.** Its final step let the model "see the truth" for *every* attempt, but the real reconciler only looked at `initiated` ones. **A property test is only as good as its model of reality.** The model now does exactly what the reconciler does, and when we put the old behaviour back, fast-check found this 3-step story immediately.
- **The fix.** A failed attempt is *voided* at the gateway before any new attempt, and by the reconciler. Void answers "cancelled" (now uncharged forever) or "success" (it was charged, so it is applied as a success).

## 5. Exactly-once refund
- **What.** A duplicate charge produces a `refunds` row (unique per attempt) and a `payment.refund-requested` event in the same transaction. The refund worker consumes it and calls the gateway's refund endpoint with `refundId` as the idempotency key.
- **Why.** The refund call itself can time out after the gateway already refunded. Retrying with the same key is a no-op at the gateway.
- **Sweeper.** If the refund message itself is lost or dead-lettered, the reconciler re-publishes refunds still `requested` after a while. The refundId is the same, so this is still exactly once.
- **Test.** `payment-recovery.test.ts › a refund call that times out … is retried without refunding twice`: the ledger shows 1 refund. `payment-review-fixes.test.ts › I2`: queues purged, the sweeper re-sends, the refund completes once.

## 6. Signed webhooks (HMAC)
- **What.** The gateway signs the raw callback body with a shared secret (`HMAC-SHA256`). We recompute and compare in constant time.
- **Why.** Anyone can POST to our callback URL. Without the signature, a forged "success" would mark a fee paid.
- **Test.** `payment.test.ts › bad signature → 401`.

## Interview questions
- *Gateway says failed but actually charged. What happens?* The attempt is marked failed; the candidate pays again (attempt B). When A's real success arrives, `decide` sees B already succeeded, so A becomes `duplicate_refunding` and a refund is issued exactly once.
- *Why not trust the failed callback?* Gateways send "failed" for things that later succeed, such as bank retries. Believing it lets the candidate pay twice. Waiting for the status query costs only a short delay.
- *What if the refund worker crashes after the gateway refunded but before updating our row?* The message is unacked and redelivered. The gateway call repeats with the same refundId (no-op). Our row moves to `refunded` once.
- *How do you know invariant 1 holds?* The property test over random sequences, the database partial unique indexes, and e2e tests that count real charges in the simulator's ledger.
