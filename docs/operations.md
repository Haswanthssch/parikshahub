# Operations: how it runs, scales and fails

Per Algohire's update of 5 Dec, there is no live deployment. Everything runs locally with `docker compose`, as a scaled-down copy of the production shape. This page explains how that copy grows to full size, using numbers measured on the laptop.

## The local shape
- Seven services, each with its own Postgres database: registration, payment, admitcard, scan, scoring, results and notification.
- Separate worker processes: allocation, payment-reconciler, payment-refund, admitcard, scoring, results and notification.
- One RabbitMQ (`ph.events`), one Redis (the settable clock, fault switches and the results read model), and SeaweedFS as S3.
- Simulators stand in for the payment gateway, the scan hubs and the SMS and WhatsApp vendors.

Every service writes its events through an outbox in the same transaction as its data, and every consumer dedups through an inbox. A message can therefore be delivered twice or late, but it never takes effect twice. This is what keeps marks and money correct (invariants 1 and 4 to 5, checked by `runner check`).

## Measured: result lookups (k6)
Setup: `docker compose --profile tools run --rm k6` (`tools/load/results.js`). One `results-api` container, exam `s12-seed21-run1` (3,000 candidates), settable clock past the publish minute. Every lookup was authenticated and returned 200. Measured on 6 Dec 2026 on a 20-thread laptop that ran the whole stack and k6 together.

| Offered rate (req/s, 20 s each) | p50 | p95 | p99 | Failed | Completed |
|---|---|---|---|---|---|
| 250 | 1.9 ms | 6.5 ms | 23 ms | 0% | all |
| 500 | 1.4 ms | 9.0 ms | 30 ms | 0% | all |
| 1,000 | 1.3 ms | 17 ms | 35 ms | 0% | all |
| 2,000 | 6.6 ms | 205 ms | 344 ms | 0% | 39,540 / 40,000 |
| 4,000 | 145 ms | 364 ms | 12.1 s | 0% | 48,214 / 80,000 (~2,400/s) |

**What breaks first:** a single Node process for `results-api` tops out at about **2,000–2,400 lookups/s**. Its one CPU core saturates (JSON plus JWT verification per request), requests queue up and the tail latency explodes. Redis and Postgres are not the limit: a lookup is one Redis `GET` plus one `MGET`, and it falls back to Postgres only for an entry Redis has lost.

Scenario 12 adds two more numbers:
- 5,000 lookups were served in 9.4 s at the publish minute, with p95 345 ms, while scoring was stopped.
- The merit list is rebuilt from history after its rows are deleted (scenario 18).

## Growing to full size (9 lakh candidates)
| Part | Local | Full size | Why it works |
|---|---|---|---|
| Result lookups | 1 `results-api` | 8–12 replicas behind a load balancer, plus a CDN for static pages | Stateless: the read model is in Redis and the session is checked locally, so throughput grows linearly. A 9-lakh result rush is about 15–20k req/s at peak, and 10 replicas at ~2k/s each cover it. |
| Results read model | Redis capped at **256 MB** | Redis 2–4 GB with a replica, or Redis Cluster | Each entry measured 184 B (`MEMORY USAGE`), so 9 lakh × 2 revisions is **~0.4–0.5 GB** with overhead. **The local 256 MB cap is too small at full size; it must be raised.** |
| Workers | 1 each | `docker compose up -d --scale scoring-worker=4`, Kubernetes HPA on queue depth | Consumers compete on one queue, and the inbox makes redelivery safe. |
| Allocation | 1 worker, deterministic | Same | Runs once per exam; a run is a pure function of a snapshot, rerun-safe. |
| Postgres | 1 container, 7 databases | 1 managed primary per service (or per group) with read replicas; partition `sheets` / `normalised_marks` by exam | Each service already owns its database, so splitting them is deployment work, not code change. |
| RabbitMQ | 1 node | 3-node cluster with quorum queues | The outbox holds events while the broker is down, so nothing is lost. |
| Object store | SeaweedFS | S3 / GCS | Same S3 API. |
| Notifications | SMS simulator 100/s, WhatsApp 500/s | Several vendors, each with its own rate | Notifications are sent at the rate the vendor allows. Unreached candidates are found from missing receipts and retried on the other channel (scenario 13). |

## Queues and how they drain
- Every consumer acknowledges only after commit.
- Failures retry with backoff, then go to the queue's `.dlq` (see [events.md](events.md)).
- A crashed worker's unacknowledged messages are redelivered to the others, and the inbox drops duplicates (scenarios 4 and 11 kill workers mid-run).
- `tools/redrive.ts` moves DLQ messages back once the cause is fixed.
- To drain faster, add consumers (`--scale`). The bottleneck then moves to the database that worker writes to.

## Money and marks stay correct
- **Fees:** the gateway is the source of truth (ADR 0004). The reconciler finds charges whose status was lost or wrong. Extra charges are refunded exactly once. Invariant 1 compares the gateway's ledger with ours.
- **Marks:** every mark traces to the sheet image hash, key version and normalisation version (invariant 5). Re-scoring creates new versions and never edits old ones. Published results are numbered revisions with a merit hash (invariant 7).

## Security in operation
- Sessions are HS256 JWTs in an HttpOnly cookie, signed with `AUTH_SECRET`. The demo value is in compose; production loads it from a secret manager and rotates it.
- Every non-public route requires a session (deny by default), and candidates only reach their own records (invariant 10).
- `/internal/*` routes are open only inside the compose network. In production they sit on a private network or behind mTLS and are never exposed at the load balancer.
- Gateway callbacks and admit card QR codes are HMAC-signed.

## Monitoring and alerts (what to watch)
- **Lookups:** p95 latency and 5xx rate per service. Alert when p95 is above 500 ms or 5xx above 1% for 5 minutes.
- **Queues:** queue depth and age of the oldest message per queue. Alert when any `.dlq` is non-empty or when a queue has been growing for 10 minutes.
- **Outbox lag:** age of the oldest unpublished outbox row.
- **Money:** reconciler findings, refunds pending for more than 2 minutes, and gateway/ledger mismatches. Any mismatch pages someone.
- **Notifications:** share of a campaign still unreached 30 minutes after its minute.
- **Invariants:** `runner check` runs on a schedule against production read replicas, and any FAIL pages someone.
- Logs are JSON (pino) and carry a `traceId` that spans HTTP calls and events.

## Rough monthly cost (full size, India region, on-demand)
These are estimates, not quotes. The exam peak lasts days, so most of the capacity can scale down between exams.

| Item | Size | ≈ ₹/month |
|---|---|---|
| App nodes (services, workers) | 6 × 4 vCPU / 16 GB | 1.2 lakh |
| Postgres, managed | 3 × 4 vCPU / 16 GB with replicas | 1.5 lakh |
| Redis, managed | 4 GB with a replica | 25k |
| RabbitMQ | 3 × 2 vCPU | 30k |
| Object storage + CDN | ~2 TB sheet images + PDFs | 20k |
| SMS / WhatsApp | ~2–3 messages per candidate per stage | per vendor rates, usually the largest variable cost |
| **Total infrastructure** | | **≈ 3.5–4 lakh** |
