# ParikshaHub — Status

_Updated as work lands. Plan for the current chunk: `docs/superpowers/plans/2026-12-05-c0-foundation.md`._

## Backlog
| ID | Item | Scenarios / invariants | Priority | State |
|---|---|---|---|---|
| C0 | Foundation: compose, outbox, inbox, broker retry/DLQ, trace, clock, skeleton | arch | Critical | done |
| C1 | Payment + gateway simulator | S1, I1 | Critical | done |
| C2 | Allocation worker + property test | S2, I2, I3 | Critical | done |
| C3 | Admit cards + object store + QR | S4, S5, S6, I8 | Critical | done |
| C4 | Scan ingestion + hub simulator | S7, I4 | Critical | done |
| C5 | Answer keys, scoring, normalisation, rescore | S10, S11, I5 | Critical | done |
| C6 | Seeded scenario runner + invariant checker | all | Critical | done |
| C7 | README, solution, openapi, events docs | — | Critical | solution.md done (D1); rest in D2 |
| H1 | Results read model + publication minute | S12, I6 | High | done (R1) |
| H2 | Notifications + SMS/WhatsApp simulators | S13, I9 | High | todo |
| H3 | Objections + refunds (O1) | S9, I1 | High | done |
| H1 | Results read model + publication minute | S12, I6 | High | todo |
| H2 | Notifications + SMS/WhatsApp simulators | S13, I9 | High | done (N1) |
| H3 | Objections + refunds | S9, I1 | High | todo |
| H4 | Corrupt sheet → DLQ + alert | S16 | High | done (alert row) |
| H5 | Centre cancellation | S3 | High | todo |
| H6 | ~~Deployment~~ (dropped by Algohire), local k6 load test, operations doc, role UI | — | High | todo |
| A* | Revisions + departments (S14), attendance (S15), merit rebuild (S18), review queue (S8), versioning (S17), trace view | — | Additional | todo |

## Done
- C0 Task 1: infra compose (Postgres with 6 DBs, Redis, RabbitMQ, SeaweedFS) healthy via `docker compose up -d --wait`.

- C0 Tasks 2-4: shared envelope, trace, logger, clock, outbox relay, inbox, RabbitMQ topology with tiered retry and DLQ, idempotent consumer (20 tests).
- C0 Task 5: registration -> payment walking skeleton; `docker compose down -v && docker compose up -d --build --wait && docker compose run --rm tests` gives 26/26 from clean state.
- Manual crash check (2026-12-05): killed payment-api (Exited 137), submitted 3 applications, restarted; all 3 fee accounts appeared. The events waited in `payment.application-submitted`.

- Final review fixes (2026-12-05): shared TOPOLOGY declared by every service at boot (no event lost before its consumer starts); RabbitMQ fixed hostname + volume (verified: queued message survives `--force-recreate`); handler timeout; unroutable retry/DLQ forward is requeued, not lost; relay publish timeout + `idle_in_transaction_session_timeout`. Suite 30/30 from clean state.

- C1 (2026-12-05):
  - gateway simulator with fault switches
  - pure `decide()` with a property test (2000 random sequences; a mutation check proved the test catches a double charge)
  - start payment and HMAC callbacks
  - reconciler worker and idempotent refund worker
  - scenario 1 e2e
  - Clean-state container suite: 61/61.
- Manual (2026-12-05): killed payment-reconciler, dropped the callback, the candidate paid. The fee stayed unconfirmed while the reconciler was down and became paid within 8 s of restarting it.

- C2 (2026-12-05):
  - pure deterministic `allocate()`: 9 lakh in 1.2 s in memory; property tests for invariants 2–3, accessibility and shuffle invariance
  - allocation worker with one-transaction runs and DB CHECKs on seat usage
  - admin seeding and the `tools/seed.ts` generator
  - Clean container suite 79/79.
- Manual (2026-12-05), 203,012 applicants:
  - worker killed 3 s into a run → 0 rows; after restart, completed with 0 overfill, 0 accessibility violations, 0 duplicates (compute 3.8 s, total 13.5 s)
  - a rerun gave the identical outputHash
  - seeding through the real pipeline took ~400 applicants/s end to end

- C2 review fixes:
  - centre changes guarded against the current allocation (409)
  - worker re-reads centres under a share lock before committing
  - runs ordered by `completion_seq`
  - attempts counted in the database, with `failed` after 3
  - Clean container suite 82/82.

- H0 hardening (2026-12-05), after a whole-project review:
  - one application per mobile (unique, 409 with the existing id)
  - broker reconnect instead of exit; pg pool error handler and timeouts
  - alternate exchange → `ph.unrouted`; early `fee.settled` retried; DLQ redrive tool
  - trace id kept through payment; reconciler `SKIP LOCKED` lease
  - batched relay confirms and bulk outbox inserts; loopback-only infra ports; no default gateway secret
  - Clean container suite 93/93, twice.
- Manual (2026-12-05):
  - RabbitMQ stopped → POST /applications 201 ×3, no restarts; fee accounts 18 s after restart
  - Postgres restarted → no restarts, next request 201
  - pipeline ~500 applicants/s end to end

- C3 admit cards (2026-12-05):
  - new `admitcard` service and worker; photo upload in registration
  - priority queue for urgent reissues; card id derived from its inputs; QR verify
  - Review fixes: release ordering plus revocation, run must be completed, photo upload outside the transaction, no silent gaps, 100-card chunks.
  - Clean container suite 99/99, twice.
- Manual, 2 lakh (2026-12-05):
  - allocation of 206,031: worker killed at +3 s → 0 rows; completed on attempt 2, 0 violations; rerun hash identical; heap 123 MB
  - admit card release of 206,031 with 4 workers: one worker crashed by the fault switch (after upload, before commit), one SIGKILLed
    → 206,031 valid cards, 0 missing, 0 duplicates, all DLQs empty; ~200 cards/s (≈17 min)

- C4 scan ingestion (2026-12-05):
  - `scan` service with resumable sheet-level upload, manifest, dedup by sheet id, hash checks
  - hub simulator (break, re-upload, unreadable, corrupt)
  - property test for invariant 4 (60 random sequences) plus a mutation check
  - ~210 sheets/s per hub

- C5 scoring (2026-12-05):
  - `scoring` service and worker: versioned keys per (exam, shift), review queue, corrupt-sheet alerts, chunked idempotent re-score, versioned normalisation, candidate trace with reasons
  - scan carries `exam`
  - 3-lakh run (SIGKILL mid-way): scored and normalised in 94 s; a revised key for one shift (1 lakh) re-scored and re-normalised in 53 s; 0 duplicates, DLQs empty

- C6 scenario runner (2026-12-05):
  - `docker compose run --rm runner <1|2|4|7|10|11|16|all|check> --seed N`, with faults through simulators, Redis switches and Docker API SIGKILL
  - the invariant checker audits the whole system (I1–5 and I8 checked; the rest N/A until built) and was tested by planting violations
  - `all --seed 7`: every scenario passed and every built invariant held
  - tests now use scratch DBs, so they no longer pollute the live service databases

- Clarifications (2026-12-05, Algohire's answers):
  - unseatable applicants go to the district nearest their first preference, else the run's `unallocated` list with a reason (`GET /admin/allocation/runs/:id/unallocated`)
  - the checker now proves exactly that nobody is dropped
  - ADR 0005 #7–10 record the shift split, fallback, WhatsApp rate and start time
- D1 `docs/solution.md` written: minimum level complete.

- R1 results (2026-12-05):
  - `results` service and worker: publication gate (scan complete, keys final and latest, nothing pending, fresh inputs hash), the announced minute on the settable clock, numbered revisions with reasons and history, Redis read model with database fallback, rebuild from history
  - runner 12 (+18): 5,000/5,000 lookups at the minute with scoring stopped (p50 90 ms, p95 192 ms); deleted merit list rebuilt with the identical hash
  - checker I6 and I7 added; a planted silent change made I7 FAIL
- O1 answer key objections (2026-12-05), see `docs/learn/10-objections.md`:
  - scoring files objections (one per candidate and question, only against provisional key v1 while it is the latest) and decides per question; payment takes ₹100 per objection through the same gateway flow and refunds upheld ones exactly once (refund unique per attempt, `refundId` at the gateway)
  - pure `nextStatus()` with a property test; a DB property test (random interleavings of duplicated payments and repeated decisions, 25 runs) on a scratch DB; payment integration test (duplicate callback, triple `objection.upheld` → one refund)
  - invariant 1 checker now covers objections; scenario 9 in the runner (`--size`, default 1200); e2e `objections.test.ts` (not yet run by the author: needs the stack)
- N1 notifications (2026-12-05):
  - `notification` service (API 4007, worker 4027) and SMS (4102) / WhatsApp (4103) vendor simulators with rate, silent drop, late receipts, down, and a per-message ledger
  - WhatsApp first (500/s, a setting), SMS fallback (100/s) through Redis token buckets; a sweeper on the settable clock waits for `publishAt` and falls back when no receipt came within the timeout
  - unique (candidate, campaign, channel) row whose id is the vendor idempotency key; idempotent receipts
  - consumes `result.published.v1` (contract in events.md); `POST /admin/notifications/campaigns` starts one directly
  - property test of `nextStep` (2,000 runs, mutation check), integration test with in-process simulators (WhatsApp down, SMS dropping: everyone reached, 0 duplicates); e2e for compose written, not yet run

## Known issues / risks
- On RabbitMQ connection loss every process exits and is restarted by Docker, so APIs are unavailable during a broker outage. Outbox rows are not lost. Fix: amqplib recovering connection.
- Local S3 gateway is anonymous; deployment must configure identities.
- Deferred minors from review: ordering across parallel relays is not guaranteed (consumers must tolerate reordering); clock offset reaches other services up to 1 s late, bad Redis value would crash `now()`; outbox/inbox timestamps use DB `now()` not the settable clock; malformed-JSON 400 lacks trace id (json parser runs before trace middleware); consumer channels lack explicit error listener; migration lock key depends on path; idempotency concurrency not tested with parallel requests; retry tiers top out at 2 min.
- Gateway simulator state is in memory: restarting the simulators container loses the charge ledger (test oracle only).
- Reconciler uses demo timings in compose (STALE_AFTER_MS=2000); production value 30000.
- Admin endpoints (`/admin/*`) are unauthenticated until the auth chunk.
- End-to-end pipeline ~500 applicants/s locally. The limit is one DB transaction per consumed message; batching consumers is the next lever if needed.
- Allocation worker memory at full 9 lakh not yet measured end to end (pure function measured at 900k: 1.2 s). Heap is now logged per run (`heapMb`). Planned to measure after relay batching makes a 9 lakh seed practical.
- No test forces the 'centres changed mid-run' recompute path (only the PUT guard is tested).
- Fee waiver is self-declared (`feeWaiver: true` settles without payment). The brief does not say how a waiver is verified. Accepted gap: a real system would hold it as pending until a document is checked.
- APIs bind fixed host ports, so scale them behind a load balancer (Caddy on the VM). Workers scale with `--scale`.
- `run-attempts.test.ts` commits a real run in the live registration DB (it becomes the latest run). Harmless for the suite; the scenario runner will use its own data.
- No periodic cross-service check that every paid fee is `fee_settled` in registration. DLQ plus redrive cover lost messages today.
- The refund sweeper re-publishes with a fresh trace id (applySignal keeps the original).
- The admit card release progress counter (`generated`) is approximate: it undercounts after a crash (205,555 shown vs 206,031 real). The exact checks use `card_requests`.
- Allocation is not yet frozen after a release (ADR 0005 decision 4); comes with scenario 3.
- `/internal/*` routes on registration are reachable on the API port locally; the deployment proxy must not expose them.
