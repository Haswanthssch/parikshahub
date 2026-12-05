# Learning notes 04: Hardening after a whole-project review

After C2, a fresh reviewer read the whole repo the way a hostile grader would. These are the gaps it found, why they mattered, and how each is now covered.

## 1. One candidate, one application (invariants 1 and 3)
- **Gap:** only the Idempotency-Key stopped duplicates. The same person submitting twice with two keys (two tabs, a lost key) got two applications, two fees and two seats.
- **Fix:** a required `mobile` (10-digit Indian mobile), unique in the database. A second application from the same mobile returns **409 with the existing `applicationId`**.
- **Why the database and not a check in code:** two simultaneous requests can both pass a "does it exist?" check. A unique index can't be raced. Test: 8 concurrent submissions → exactly one 201 and seven 409s.

## 2. Staying up when RabbitMQ or Postgres goes down (architecture rule: behaviour when parts are down)
- **Before:** every process exited when the broker connection dropped, so the APIs were down for the whole broker outage, which threw away the outbox's main benefit.
- **Now:** `connectBroker` reconnects on its own, with back-off.
  - `publish()` fails fast while disconnected. The relay rolls back and retries, and the events wait safely in the outbox.
  - After reconnecting it re-declares every queue and re-attaches every consumer.
- **Postgres:** the pool has an `error` listener (a Postgres restart used to crash processes), `connectionTimeoutMillis` 5 s and `statement_timeout` 120 s, so nothing hangs forever.
- **Measured:**
  - RabbitMQ stopped: `POST /applications` still returned 201 three times. Every fee account appeared 18 s after the broker came back, and no container restarted.
  - Postgres restarted: no service restarted, and the next request succeeded.
- **`/health` now checks only the database.** A Redis or RabbitMQ blip must not mark an API unhealthy: it can still serve.

## 3. No silent message loss
- **Events nobody listens to:** the exchange now has an *alternate exchange*. Any event with no bound queue (say a new `v2` nobody consumes yet) goes to the bounded queue `ph.unrouted`, instead of being confirmed and thrown away.
- **Events that arrive early:** a `fee.settled` for an application registration doesn't have yet used to be recorded as handled, and was lost forever. Now the handler throws, the inbox row rolls back with it, and the broker retries with back-off.
- **DLQ redrive:** `node --import tsx tools/redrive.ts <queue>` moves dead-lettered messages back after the cause is fixed. Each message is acked from the DLQ only after the copy is confirmed, so it can duplicate (consumers dedupe) but never lose.

## 4. One trace id end to end
- **Gap:** the gateway callback and the reconciler are new requests with new trace ids, so `fee.settled` lost the applicant's trace.
- **Fix:** payment builds its events under the trace id stored with the fee account (from the original application). Test: the `fee.settled` envelope carries the trace id sent with the application.

## 5. Scaling workers safely
- **Before:** two reconciler copies picked the same rows and asked the gateway twice.
- **Now:** each claims a batch in one statement:
  ```sql
  update payment_attempts set updated_at = now
  where id in (select id … for update skip locked limit 200)
  ```
  This is a **lease**: other copies skip the locked rows, and won't see them as stale again until `STALE_AFTER_MS` passes. No lock is held while calling the gateway.
- Test: two concurrent reconcilers → each stale attempt queried exactly once.

## 6. Throughput (measured, honest)
- The relay now sends a whole batch and waits for all confirms together. The bulk endpoint writes all outbox rows in one INSERT.
- **Measured:** about 500 applicants/s end to end on a laptop (seed → application.submitted → payment → fee.settled → registration). Queues and outboxes stayed near empty during the run, so neither the broker nor the relay is the limit. The remaining cost is the per-message database transaction in each consumer.

## 7. Security basics
- **Ports:** Postgres, Redis, RabbitMQ, S3 and the gateway simulator are bound to `127.0.0.1`. Only the APIs listen on all interfaces.
- **Gateway secret:** there is no default gateway secret in code. A known default would let anyone forge "payment succeeded" callbacks.
- **Still open:** candidate and admin authentication (invariant 10) comes with deployment.

## Interview questions
- *Your broker dies. What happens to a candidate submitting an application?* It still succeeds. The row and its event are committed together, and the relay publishes when the broker is back. Measured: 201s during the outage, fees appeared 18 s after recovery.
- *How do you stop one person applying twice?* A unique index on the mobile number. A code check can be raced; the index can't. Tested with 8 concurrent submissions.
- *An event arrives before the thing it refers to. What then?* The handler throws. The inbox insert rolls back with it, so the broker retries with back-off. Nothing is marked handled that wasn't.
- *How do you run two copies of a polling worker?* `FOR UPDATE SKIP LOCKED` inside an UPDATE that bumps `updated_at`: an atomic claim plus a lease, with no lock held across the network call.
