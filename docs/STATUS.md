# ParikshaHub — Status

_Updated as work lands. Plan for the current chunk: `docs/superpowers/plans/2026-12-05-c0-foundation.md`._

## Backlog
| ID | Item | Scenarios / invariants | Priority | State |
|---|---|---|---|---|
| C0 | Foundation: compose, outbox, inbox, broker retry/DLQ, trace, clock, skeleton | arch | Critical | done |
| C1 | Payment + gateway simulator | S1, I1 | Critical | done |
| C2 | Allocation worker + property test | S2, I2, I3 | Critical | done |
| C3 | Admit cards + object store + QR | S4, S5, S6, I8 | Critical | todo |
| C4 | Scan ingestion + hub simulator | S7, I4 | Critical | todo |
| C5 | Answer keys, scoring, normalisation, rescore | S10, S11, I5 | Critical | todo |
| C6 | Seeded scenario runner + invariant checker | all | Critical | todo |
| C7 | README, solution, openapi, events docs | — | Critical | todo |
| H1 | Results read model + publication minute | S12, I6 | High | todo |
| H2 | Notifications + SMS/WhatsApp simulators | S13, I9 | High | todo |
| H3 | Objections + refunds | S9, I1 | High | todo |
| H4 | Corrupt sheet → DLQ + alert | S16 | High | todo |
| H5 | Centre cancellation | S3 | High | todo |
| H6 | Deployment, k6 load test, operations doc, role UI | — | High | todo |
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

## Known issues / risks
- On RabbitMQ connection loss every process exits and is restarted by Docker, so APIs are unavailable during a broker outage. Outbox rows are not lost. Fix: amqplib recovering connection.
- Local S3 gateway is anonymous; deployment must configure identities.
- Deferred minors from review: ordering across parallel relays is not guaranteed (consumers must tolerate reordering); clock offset reaches other services up to 1 s late, bad Redis value would crash `now()`; outbox/inbox timestamps use DB `now()` not the settable clock; malformed-JSON 400 lacks trace id (json parser runs before trace middleware); consumer channels lack explicit error listener; migration lock key depends on path; idempotency concurrency not tested with parallel requests; retry tiers top out at 2 min.
- Gateway simulator state is in memory: restarting the simulators container loses the charge ledger (test oracle only).
- Reconciler uses demo timings in compose (STALE_AFTER_MS=2000); production value 30000.
- Admin endpoints (`/admin/*`) are unauthenticated until the auth chunk.
- End-to-end event pipeline ~400 msgs/s locally (relay publishes one confirm at a time); batching confirms is a known optimisation.
- Allocation worker memory at full 9 lakh not yet measured end to end (pure function measured at 900k: 1.2 s). Heap is now logged per run (`heapMb`). Planned to measure after relay batching makes a 9 lakh seed practical.
- No test forces the 'centres changed mid-run' recompute path (only the PUT guard is tested).
