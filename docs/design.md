# ParikshaHub — Design Spec (living)

Source brief: Algohire take-home (ParikshaHub). This file records the derived requirements and decisions; `docs/solution.md` is produced from it at the end.

## Services (each owns one Postgres database; talk only via RabbitMQ events)

| Service | Owns | Workers |
|---|---|---|
| registration | applicants, photos, centres, allocation, admit cards, attendance | allocation, admit-card |
| payment | exam fee, objection fees, refunds, gateway reconciliation | reconciler |
| scoring | scan batches, sheets, answer-key versions, objection decisions, scores, normalisation, merit | scan-ingest, scoring |
| results | result revisions, lookup read model (Postgres + Redis), QR verification, department feed | webhook-delivery |
| notification | messages, per-channel dedupe, delivery receipts, channel fallback | sms-sender, whatsapp-sender |

Simulators (one container, several ports): payment gateway, SMS vendor, WhatsApp vendor, department endpoint, scanning hub. Each has fault switches.

## Cross-cutting patterns
- **Transactional outbox:** state change + event row in one DB transaction; relay publishes with publisher confirms; outbox rows are kept forever as the service's history.
- **Inbox:** consumer inserts `(consumer, eventId)` in the same transaction as its effect; duplicates are skipped.
- **Envelope:** `{eventId, type, version, occurredAt, traceId, causationId, aggregateId, producer, payload}`; routing key `<type>.v<version>`.
- **Retry:** per-queue retry tiers `<queue>.retry.<ms>` (queue-level TTL, dead-letters back to the main queue) avoid head-of-line blocking; after `maxAttempts` the message goes to `<queue>.dlq`. Unparseable messages go straight to the DLQ.
- **Back-pressure:** consumer prefetch; vendor rate limits via a Redis token bucket.
- **Clock:** `Clock.now()` = real time + an offset stored in Redis (`clock:offsetMs`), settable by tests and the scenario runner.
- **Trace:** `x-trace-id` header → AsyncLocalStorage → envelope.traceId → consumer ALS → every pino log line.
- **Money:** integer paise.

## Decisions on conflicts and gaps
1. SMS at 100/s gives 1.8 lakh messages in 30 min, less than 9 lakh. SMS takes its rate budget, WhatsApp takes the overflow; no delivery receipt within a timeout → other channel. Dedupe key `(candidateId, notificationKey, channel)`.
2. Accessibility first: pass 1 places accessibility candidates in ground-floor seats, pass 2 places everyone else by (preference rank, appliedAt, applicationId).
3. Centre cancellation = a separate deterministic re-placement of only the affected candidates, recorded as a new allocation version.
4. Gateway: success from callback or status query is terminal; failure is terminal only after status-query confirmation; reconciler polls pending; a second success for the same purpose is auto-refunded.
5. Raw scoring never waits; normalising a shift waits for its manual-review queue to drain; publication waits for all shifts on the final key.
6. Corrections are new numbered revisions with a reason and a per-candidate diff explanation; nothing is edited in place.
7. Merit tie-break: normalised desc, wrong answers asc, DOB asc, applicationId asc (total order). Shift SD = 0 → all normalised to overall mean.
8. Unplaceable in 3 preferences → the district nearest the first preference with a suitable seat (by district number, ties to the lower), flagged; none anywhere → the run's `unallocated` list with a reason (ADR 0005 #8).
9. Sheet "images" are simulator-generated files in MinIO with machine-readable bubble data; OCR is out of scope (declared simulator boundary).
10. Department delivery: HMAC-SHA256 signed webhooks with per-department sequence numbers and day-long backoff, plus a pull feed `GET /feed?after=seq`.

## Stack
React+Vite · Express+TypeScript (run with tsx) · PostgreSQL + Drizzle · Redis · RabbitMQ · MinIO · Vitest + fast-check · k6 · pnpm workspaces · docker compose · Caddy for the deployed VM.
