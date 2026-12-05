# Learning notes 01 — The foundation every service stands on

Each concept: **what it is → why we need it → how it works → where it lives → how we test it.**

---

## 1. Message broker (RabbitMQ)

**What.** A post office between services. A service drops a message ("application submitted") at the broker and moves on. Every service that cares has its own mailbox (a *queue*) and collects messages when it is ready.

**Why.** If registration called payment over HTTP and payment was down, the application would fail or the fee record would be lost. With a broker, registration does not care whether payment is up: the message waits in payment's queue.

**How.**
- Producers publish to one *exchange*, `ph.events`, with a *routing key* such as `application.submitted.v1`.
- Each consumer declares its own queue and *binds* it to the routing keys it wants. One event can land in many queues (fan-out).
- A consumer must *ack* a message after handling it. If the consumer crashes before acking, RabbitMQ gives the message to someone else. This is called **at-least-once delivery**: a message is never lost, but it can arrive twice.
- *Prefetch* (default 10) limits how many unacked messages one consumer holds. That is **back-pressure**: a slow consumer is not flooded, and the rest of the work waits safely in the queue.

**Where.** `packages/shared/src/broker.ts`.

**Test.** `broker.test.ts › delivers a published event…`. Manual: kill `payment-api`, submit applications, restart it; every fee row appears (see docs/STATUS.md).

---

## 2. Transactional outbox

**What.** Instead of "save to DB, then publish to broker", we save the data *and* the event as rows in the **same database transaction**. A separate loop (the *relay*) later publishes unpublished event rows.

**Why.** Two separate steps can be split by a crash:
- Saved but not published: payment never hears about the application, so no fee account is created.
- Published but not saved: payment charges for an application that doesn't exist.

The brief: *"A service's state and the events it announces must never disagree, even if it crashes between the two."* A single DB transaction is all-or-nothing, so the two can never disagree.

**How.**
1. `appendOutbox(tx, event)` inside the business transaction.
2. The relay runs `SELECT … WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`.
3. It publishes each row and waits for the broker's *confirm*.
4. It sets `published_at` and commits.

Crash after publish but before commit? The update rolls back, the rows are sent again, and the consumer's inbox removes the duplicate.

`SKIP LOCKED` lets two relays (two API replicas) run at once without ever taking the same row.

Rows are kept forever. They double as the service's **event history**, which we replay to rebuild read models (scenario 18).

**Where.** `packages/shared/src/outbox.ts`.

**Test.** `outbox.test.ts`: `rolled-back transaction publishes nothing`, `relay-crash-duplicate`, `concurrent-relays`, `publishes in commit order`.

---

## 3. Inbox / idempotent consumer

**What.** *Idempotent* means doing it twice has the same effect as doing it once. The consumer stores `(consumer name, eventId)` in an `inbox` table in the **same transaction** as its effect.

**Why.** At-least-once delivery means duplicates *will* happen: relay crashes, consumer crashes before ack, and in a later chunk payment gateway callbacks sent twice. Without this, a duplicate could create a second fee or a second refund (invariant 1).

**How.** `idempotent(db, "payment.application-submitted", handler)`:
1. Begin a transaction.
2. `INSERT INTO inbox … ON CONFLICT DO NOTHING`. If no row was inserted, we have seen this event before, so return.
3. Otherwise run the handler and commit.

If two copies arrive at the same moment, Postgres makes the second insert wait for the first transaction and then report the conflict. Exactly one effect.

**Where.** `packages/shared/src/inbox.ts`, `consumer.ts`.

**Test.** `broker.test.ts › duplicate delivery applies the effect once`.

---

## 4. Retries with back-off and the dead-letter queue (DLQ)

**What.**
- A handler that fails is retried later, with growing delays (1 s, 5 s, 30 s, 2 min).
- After the last attempt the message goes to `<queue>.dlq`, where people can inspect it.
- A message that can never work (not valid JSON, missing fields) is a *poison message* and goes straight to the DLQ.

**Why.** Temporary failures (database restarting, vendor timeout) usually fix themselves. Permanent ones must not loop forever, and must not block the messages behind them (scenario 16: a corrupt sheet image).

**How.**
- Each queue gets retry queues `<queue>.retry.<ms>`. Each retry queue has a fixed TTL; when it expires, RabbitMQ sends the message back to the main queue (a dead-letter route).
- We use **one retry queue per delay**. A single queue with per-message TTLs would let a 2-minute message block a 1-second one behind it: RabbitMQ only expires messages at the head of a queue.
- The attempt number travels in the `x-attempt` header; the last error in `x-last-error`.
- We ack the original only *after* the broker confirms the copy landed in the retry or DLQ queue. Nothing is lost in between.

**Where.** `packages/shared/src/broker.ts`.

**Test.** `broker.test.ts`: `always-failing handler ends in the DLQ`, `dead-lettered message records the last error`, `poison-json`, `retry-tiers-independent`.

---

## 5. Trace ID

**What.** One ID that follows a request through every service, queue and log line.

**Why.** The brief: *"Every request, job and event can be traced across services from a single ID."* When a candidate says "my fee never showed up", one ID finds every log line involved.

**How.**
1. The HTTP middleware reads `x-trace-id` (or creates one) and stores it in `AsyncLocalStorage`, Node's per-request context.
2. `makeEvent` copies it into the event envelope.
3. The consumer restores it before running the handler.
4. The logger adds it to every line.

**Where.** `packages/shared/src/trace.ts`, `logger.ts`.

**Test.** `skeleton.test.ts › the trace id crosses services`: the fee row written by payment carries the trace id sent to registration.

---

## 6. Settable clock

**What.** Services ask `clock.now()` instead of `new Date()`. The clock is real time plus an offset stored in Redis.

**Why.** Results must go live "at the exact minute". We must test that without waiting until the minute arrives. The scenario runner sets the time for every service at once.

**Where.** `packages/shared/src/clock.ts`.

**Test.** `clock.test.ts`.

---

## Likely interview questions
- *Why not just publish to RabbitMQ inside the request?* Because a crash between the DB commit and the publish loses the event. The outbox makes them one atomic write.
- *Isn't the outbox polling slow?* It polls every 200 ms, and immediately again when a batch was full. Delay is well under a second. A Postgres LISTEN/NOTIFY wake-up is a possible later optimisation.
- *What if the same event is delivered twice?* The inbox primary key `(consumer, event_id)` rejects the second one inside the same transaction as the effect.
- *What if a message can never be processed?* Retries with back-off, then the DLQ with the last error recorded. Poison messages skip the retries.
- *What happens if RabbitMQ goes down?* Today every process exits on connection loss, and Docker restarts it once the broker is back. Unacked messages are redelivered and committed outbox rows are published then, so nothing is lost. The cost: APIs are unavailable during a broker outage. Known limitation (docs/STATUS.md); the fix is amqplib's recovering connection, so APIs keep writing to the outbox while the broker is down.
