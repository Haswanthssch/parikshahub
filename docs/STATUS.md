# ParikshaHub — Status

_Updated as work lands. Plan for the current chunk: `docs/superpowers/plans/2026-12-05-c0-foundation.md`._

## Backlog
| ID | Item | Scenarios / invariants | Priority | State |
|---|---|---|---|---|
| C0 | Foundation: compose, outbox, inbox, broker retry/DLQ, trace, clock, skeleton | arch | Critical | in progress |
| C1 | Payment + gateway simulator | S1, I1 | Critical | todo |
| C2 | Allocation worker + property test | S2, I2, I3 | Critical | todo |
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

## Known issues / risks
- Local S3 gateway is anonymous; deployment must configure identities.
