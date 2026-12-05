# C0 Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One `docker compose up` brings up Postgres, Redis, RabbitMQ, MinIO and two services. An `application.submitted.v1` event travels registration → outbox → RabbitMQ → payment inbox, with crash, duplicate and poison-message cases proven by tests.

**Architecture:** pnpm monorepo. `packages/shared` holds the envelope, trace, logger, clock, outbox relay, broker topology and idempotent consumer. Every later service reuses it. Each service has its own database in one Postgres container and its own Drizzle migrations. All Node apps share one Docker image run through `tsx`; compose picks the entrypoint.

**Tech Stack:** Node 24, TypeScript, Express 5, drizzle-orm + drizzle-kit (node-postgres), amqplib, ioredis, pino, vitest, Docker Compose.

**Spec:** `docs/design.md` (and the assessment PDF).

## Global Constraints
- The stack is fixed by the brief: Express + TypeScript, PostgreSQL with Drizzle migrations, Redis, a broker of our choice (RabbitMQ), S3-compatible storage (MinIO).
- "No service reads another's database." Each service gets its own connection URL. No cross-database queries.
- "A service's state and the events it announces must never disagree, even if it crashes between the two."
- "Consumers cope with messages arriving twice, late, out of order, or in an older or newer shape."
- Workers "retry with back-off, and have somewhere for messages that keep failing to go."
- "Time is something your system can be told."
- "Every request, job and event can be traced across services from a single ID."
- A reviewer with only a container runtime can run everything: tests run in a container too.
- Money is stored in integer paise. Exam fee = 50000 paise.
- `.gitignore` excludes `.claude/`, the assessment PDF, `node_modules`, `.env`.

## Review Focus
1. Relay crashes after publishing but before marking the row → event published twice → the consumer must apply it once (Task 3 + Task 4 test `relay-crash-duplicate`).
2. Two relays run at once (scaled API) → no row is published by both in the same pass (`FOR UPDATE SKIP LOCKED`; Task 3 test `concurrent-relays`).
3. A message body that is not valid JSON → goes to the DLQ at once, does not loop (Task 4 test `poison-json`).
4. Retry of a 10-minute backoff must not block a 1-second one queued behind it (tiered retry queues; Task 4 test `retry-tiers-independent`).
5. A client retries `POST /applications` after a timeout → one application, one fee row (Task 5 test `idempotency-key`).

---

### Task 1: Repo scaffold and infrastructure compose

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore`, `.env.example`, `vitest.config.ts`
- Create: `docker-compose.yml`, `infra/postgres/init.sql`
- Create: `docs/STATUS.md`, `docs/adr/0001-rabbitmq.md`, `docs/adr/0002-drizzle-db-per-service.md`

**Interfaces:**
- Produces: hosts `postgres:5432` (user `ph`/`ph`, databases `registration`, `payment`, `scoring`, `results`, `notification`, `shared_test`), `redis:6379`, `rabbitmq:5672` (+15672 UI), `minio:9000` (+9001 console). All are also published to localhost for host-side tests.
- Produces: root scripts `test` (vitest run), `typecheck` (tsc --noEmit -p .).

- [ ] **Step 1:** `git init -b main`. Write `.gitignore`, the workspace files (`packages/*`, `services/*`, `simulators`), and the base tsconfig (`strict`, `module`/`moduleResolution: NodeNext`, `target ES2023`).
- [ ] **Step 2:** Write `docker-compose.yml` with the four infra containers. Each gets a healthcheck: `pg_isready`, `redis-cli ping`, `rabbitmq-diagnostics -q ping`, `mc ready local`. Give each a `mem_limit`, because the laptop has 8 GB. `init.sql` creates the six databases.
- [ ] **Step 3:** Verify: `docker compose up -d --wait` exits 0. `docker compose ps` shows all four healthy.
- [ ] **Step 4:** Write the ADRs, 10 lines each: why RabbitMQ over BullMQ/Kafka, and why Drizzle with one DB per service. Write `docs/STATUS.md` with the backlog from the design conversation.
- [ ] **Step 5:** Commit `chore: monorepo scaffold and infrastructure compose`.

### Task 2: Shared envelope, trace, logger, clock

**Files:**
- Create: `packages/shared/package.json` (name `@ph/shared`), `packages/shared/src/{envelope,trace,logger,clock,index}.ts`
- Test: `packages/shared/test/envelope.test.ts`, `packages/shared/test/clock.test.ts`

**Interfaces:**
- Produces:
  - `type EventEnvelope<T> = { eventId: string; type: string; version: number; occurredAt: string; traceId: string; causationId: string | null; aggregateId: string; producer: string; payload: T }`
  - `makeEvent<T>(p: { type: string; version: number; aggregateId: string; payload: T; producer: string; causationId?: string | null }, clock?: Clock): EventEnvelope<T>`. `traceId` comes from `currentTraceId()`; `eventId` is `crypto.randomUUID()`.
  - `routingKey(e: EventEnvelope<unknown>): string` → `` `${e.type}.v${e.version}` ``
  - `parseEnvelope(raw: Buffer): EventEnvelope<unknown>` throws `PoisonMessageError` on bad JSON or missing fields
  - `runWithTrace<R>(traceId: string, fn: () => R): R`, `currentTraceId(): string` (generates a new one if none is set), `traceMiddleware: express.RequestHandler` (reads or creates `x-trace-id` and echoes it back)
  - `createLogger(service: string): pino.Logger`. Every line includes `traceId` via a pino mixin.
  - `interface Clock { now(): Date }`, `fixedClock(d: Date): Clock & { set(d: Date): void }`, `createRedisClock(redis: Redis, pollMs = 1000): Promise<Clock & { setNow(d: Date | null): Promise<void>; close(): void }>`. Key `clock:offsetMs`.

- [ ] **Step 1: Write failing tests**
  - `makeEvent inside runWithTrace("t-1") has traceId "t-1"`
  - `routingKey({type:"application.submitted",version:1}) === "application.submitted.v1"`
  - `parseEnvelope(Buffer.from("not json")) throws PoisonMessageError`
  - `redis clock: setNow(2027-01-01T00:00:00Z) then now() within 50 ms of that; setNow(null) returns to real time` (uses the compose Redis)
- [ ] **Step 2:** Run `pnpm vitest run packages/shared` → FAIL (modules missing).
- [ ] **Step 3:** Implement. The Redis clock caches the offset and re-reads it every `pollMs`, so `now()` stays synchronous. `setNow` writes the key and updates the local cache at once.
- [ ] **Step 4:** Run again → PASS.
- [ ] **Step 5:** Commit `feat(shared): event envelope, trace context, logger, settable clock`.

### Task 3: Outbox table, inbox table, relay

**Files:**
- Create: `packages/shared/src/{db,outbox,inbox}.ts`
- Test: `packages/shared/test/outbox.test.ts` (uses a throwaway database `shared_test`, created by `init.sql`)

**Interfaces:**
- Consumes: `EventEnvelope`, `routingKey` (Task 2).
- Produces:
  - `outbox` pgTable: `id bigserial pk`, `event_id uuid unique not null`, `routing_key text`, `envelope jsonb`, `created_at timestamptz default now()`, `published_at timestamptz null`. Partial index on `id` where `published_at is null`.
  - `inbox` pgTable: `consumer text`, `event_id uuid`, `processed_at timestamptz default now()`, primary key `(consumer, event_id)`.
  - `createDb(url: string): { db: NodePgDatabase; pool: pg.Pool }`
  - `type Tx` = Drizzle transaction type
  - `appendOutbox(tx: Tx, e: EventEnvelope<unknown>): Promise<void>`
  - `interface Publisher { publish(e: EventEnvelope<unknown>): Promise<void> }` (resolves only after the broker confirms)
  - `createRelay(o: { db; publisher: Publisher; batchSize?: number /*100*/; intervalMs?: number /*200*/; afterPublishHook?: (e) => void }): { runOnce(): Promise<number>; start(): void; stop(): Promise<void> }`
  - `claimInbox(tx: Tx, consumer: string, eventId: string): Promise<boolean>`: `insert … on conflict do nothing`; true if this delivery is the first.
  - `migrateWithLock(db, folder: string): Promise<void>`: takes `pg_advisory_lock(hashtext(folder))` around Drizzle's `migrate()` so that scaled replicas don't race.

- [ ] **Step 1: Write failing tests** (fake `Publisher` that records events)
  - `rolled-back transaction publishes nothing`: append in a tx that throws; `runOnce()` → 0 published.
  - `committed row is published and marked`: `runOnce()` → 1, `published_at` not null, second `runOnce()` → 0.
  - `relay-crash-duplicate`: `afterPublishHook` throws once → the row stays unpublished → the next `runOnce()` publishes it again (the fake records the same `eventId` twice). This proves at-least-once delivery.
  - `concurrent-relays`: 500 rows, two relays `runOnce()` in parallel, batch size 100 → no `eventId` recorded twice within that pass.
  - `claimInbox` returns true then false for the same `(consumer, eventId)`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. The relay runs in one transaction: `select … where published_at is null order by id limit $n for update skip locked` → publish each in order → `update … set published_at = now()` → commit. If publishing throws, roll back so the rows go back to unpublished.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(shared): transactional outbox relay and inbox dedupe`.

### Task 4: Broker topology, retry tiers, DLQ, idempotent consumer

**Files:**
- Create: `packages/shared/src/{broker,consumer}.ts`
- Test: `packages/shared/test/broker.test.ts` (uses the compose RabbitMQ; queue names get a random suffix per test)

**Interfaces:**
- Consumes: `Publisher`, `parseEnvelope`, `runWithTrace`, `claimInbox`, `Tx` (Tasks 2–3).
- Produces:
  - `connectBroker(url: string, log: Logger): Promise<Broker>`
  - `Broker implements Publisher`. It publishes to topic exchange `ph.events` with a persistent message, header `x-trace-id`, and waits on a confirm channel. It also has `close(): Promise<void>`.
  - `broker.declareQueue(name: string, bindings: string[], o?: { maxPriority?: number; retryTiersMs?: number[] /*[1000,5000,30000,120000]*/ }): Promise<void>`. This declares:
    - `name`, durable, bound to `ph.events` by each binding key
    - `name.retry.<ms>`, one per tier: `x-message-ttl` = ms, `x-dead-letter-exchange` = `""`, `x-dead-letter-routing-key` = name
    - `name.dlq`
  - `broker.consume(queue: string, handler: (e: EventEnvelope<unknown>) => Promise<void>, o?: { prefetch?: number /*10*/; maxAttempts?: number /*5*/ }): Promise<{ cancel(): Promise<void> }>`
    - Success → ack.
    - `PoisonMessageError` → send to `.dlq`, ack.
    - Other error with attempt < maxAttempts → send to `name.retry.<tier[attempt-1]>` with header `x-attempt` = attempt+1, then ack.
    - Otherwise → `.dlq` with header `x-last-error`, ack.
    - The handler runs inside `runWithTrace(e.traceId)`.
  - `idempotent(db, consumer: string, fn: (e, tx: Tx) => Promise<void>): (e) => Promise<void>`. It opens a transaction, runs `claimInbox`, and skips if the event was seen before; otherwise it runs `fn(e, tx)` and commits. Effect and inbox row commit together.

- [ ] **Step 1: Write failing tests** (tiers `[100, 300]`, maxAttempts 3, to keep the tests fast)
  - `delivers published event to bound queue` with `traceId` preserved.
  - `duplicate delivery applies once`: publish the same envelope twice → `idempotent` handler inserts into a test table → 1 row.
  - `always-failing handler ends in dlq after 3 attempts`: handler call count === 3; the `.dlq` message carries `x-last-error`.
  - `poison-json`: raw publish of `"{{"` → in `.dlq`, handler never called.
  - `retry-tiers-independent`: message A fails into tier 300, message B fails into tier 100 → B is redelivered before A.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with amqplib. Use one confirm channel for publishing and one channel per consumer with `prefetch`.
- [ ] **Step 4:** Run → PASS. Also run `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(shared): rabbitmq topology with tiered retry, DLQ and idempotent consumer`.

### Task 5: Walking skeleton (registration → payment), one-command up, tests in a container

**Files:**
- Create: `docker/node.Dockerfile` (pnpm install; `CMD` overridden per compose service)
- Create: `packages/shared/src/http.ts`: `createHttpApp(service: string): express.Express`. It sets up json, `traceMiddleware`, `GET /health` (checks DB and broker) and an error handler returning `{error, traceId}`.
- Create: `services/registration/{package.json,drizzle.config.ts,src/schema.ts,src/main.ts,drizzle/*}`
- Create: `services/payment/{package.json,drizzle.config.ts,src/schema.ts,src/main.ts,src/consumers.ts,drizzle/*}`
- Modify: `docker-compose.yml`: add `registration-api` (:4001), `payment-api` (:4002), and a `tests` service under profile `tools`.
- Test: `tests/e2e/skeleton.test.ts`
- Create: `README.md` (quick start only), `docs/learn/01-foundation.md`, `docs/events.md` (first entry)

**Interfaces:**
- Consumes: everything from Tasks 2–4.
- Produces:
  - registration table `applications`: `id uuid pk`, `idempotency_key text unique not null`, `full_name text`, `dob date`, `applied_at timestamptz` (from Clock), `district_prefs smallint[3]`, `needs_ground_floor bool`, `needs_scribe bool`, `fee_waiver bool`.
  - `POST /applications` with an `Idempotency-Key` header. In one tx it inserts the application and appends `application.submitted.v1` with payload `{applicationId, feeWaiver}`; it returns 201. Same key again → 200 with the same body.
  - payment table `fee_accounts`: `applicant_id uuid pk`, `amount_paise int not null`, `status text check in ('awaiting_payment','waived')`, `created_at`.
  - Payment queue `payment.application-submitted` is bound to `application.submitted.v1`. An `idempotent` handler inserts a `fee_accounts` row: 0 paise and `waived` if `feeWaiver`, else 50000 and `awaiting_payment`.
  - `GET /fees/:applicantId` (payment) for tests. Auth arrives in a later task.
  - Each API runs `migrateWithLock` on start, then starts its relay.

- [ ] **Step 1: Write failing e2e tests** (against `REGISTRATION_URL`/`PAYMENT_URL`, polling up to 5 s)
  - `application creates exactly one fee row`: POST → `GET /fees/:id` → `{amount_paise: 50000, status: "awaiting_payment"}`.
  - `idempotency-key`: the same POST twice → same `id` both times; exactly one fee row.
  - `fee waiver`: `feeWaiver: true` → `{amount_paise: 0, status: "waived"}`.
  - `trace id crosses services`: POST with `x-trace-id: e2e-trace-1` → the payment log line for that event contains `e2e-trace-1` (the test reads it from `GET /debug/last-trace` on payment; dev-only route).
- [ ] **Step 2:** `docker compose up -d --build --wait`, then `docker compose run --rm tests` → FAIL.
- [ ] **Step 3:** Implement the schemas, run `drizzle-kit generate` per service and commit the migrations. Then implement the routes, consumer and compose wiring.
- [ ] **Step 4:** Run `docker compose down -v && docker compose up -d --build --wait && docker compose run --rm tests` → all pass from a clean state.
- [ ] **Step 5:** Manual crash check: `docker compose kill payment-api`, POST 3 applications, `docker compose start payment-api` → all 3 fee rows appear. The messages waited in the queue. Write the result in `docs/STATUS.md`.
- [ ] **Step 6:** Write `docs/learn/01-foundation.md`, explaining each concept as Concept → Why → How → Where → Test: broker, outbox, inbox, retry/DLQ, trace. Add the `application.submitted.v1` entry to `docs/events.md`.
- [ ] **Step 7:** Commit `feat: walking skeleton registration→payment via outbox and inbox`.

---

## After C0: backlog (one plan per item, written when we reach it)
**Critical:**
- C1 payment + gateway simulator (scenario 1)
- C2 allocation (scenario 2, property test for invariants 2–3)
- C3 admit cards + MinIO + QR (scenarios 4, 5, 6)
- C4 scan ingestion + hub simulator (scenario 7)
- C5 keys, scoring, normalisation, rescore (scenarios 10, 11)
- C6 seeded scenario runner + invariant checker
- C7 docs set

**High impact:**
- results read model + publish minute (scenario 12)
- notifications (scenario 13)
- objections and refunds (scenario 9)
- corrupt-sheet DLQ alert (scenario 16)
- centre cancel (scenario 3)
- deploy
- k6
- operations doc
- UI with role logins

**Additional:** scenarios 14, 15, 18, 8 and 17, plus a trace view.
