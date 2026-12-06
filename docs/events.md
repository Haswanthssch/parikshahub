# Event and queue catalogue

All events are published to the RabbitMQ topic exchange **`ph.events`** with routing key `<type>.v<version>`, as persistent JSON messages, via each producer's transactional outbox (at-least-once).

## Envelope (every event)
| Field | Type | Meaning |
|---|---|---|
| `eventId` | uuid | Unique per event; consumers dedupe on it (inbox) |
| `type` | string | e.g. `application.submitted` |
| `version` | int | Payload shape version; part of the routing key |
| `occurredAt` | ISO-8601 | From the service's settable clock |
| `traceId` | string | Request/job trace id; also in AMQP header `x-trace-id` |
| `causationId` | uuid \| null | eventId that caused this one |
| `aggregateId` | string | Entity the event is about |
| `producer` | string | Owning service |
| `payload` | object | Type-specific, below |

## Queue conventions
Every consumer queue `Q` gets:
- `Q.retry.<ms>`: one per back-off tier (default 1000, 5000, 30000, 120000 ms). Queue TTL; dead-letters back to `Q`.
- `Q.dlq`: final resting place.

Delivery rules:
- Header `x-attempt` counts attempts. Default max attempts = number of tiers + 1 (5).
- Header `x-last-error` holds the last failure.
- Messages that are not a valid envelope (poison) go directly to `Q.dlq`.
- Consumers must be idempotent (inbox table) and must tolerate reordering. Order is not guaranteed across parallel relays or retries.
- Handlers time out after 60 s by default and then follow the retry path.
- If a retry/DLQ queue is missing, the forward is detected as unroutable and the message is requeued after 1 s, never dropped.
- Every queue is listed in `packages/shared/src/topology.ts` and declared by every service at boot. An event published before its consumer first starts is therefore kept.

## Events

### `application.submitted.v1`
- **Producer:** registration (on `POST /applications`, same transaction as the application row)
- **Payload:** `{ applicationId: uuid, feeWaiver: boolean }`
- **Consumers:**
  - `payment.application-submitted` (payment): creates the applicant's fee account. 50000 paise `awaiting_payment`, or 0 paise `waived`; a waived account immediately emits `fee.settled.v1`. Invalid payload → poison → DLQ.

### `fee.settled.v1`
- **Producer:** payment. Emitted when an attempt becomes the applicant's successful payment, or when a waived account is created.
- **Payload:** `{ applicantId: uuid, method: "payment" | "waiver", attemptId: uuid | null, amountPaise: int }`
- **Consumers:** `registration.fee-settled` (registration) sets `applications.fee_settled = true`. Naturally idempotent.

### `payment.refund-requested.v1`
- **Producer:** payment, when a second successful charge is detected for an applicant who already paid, or when an objection is upheld (`objection.upheld.v1`).
- **Payload:** `{ refundId: uuid, attemptId: uuid, applicantId: uuid, amountPaise: int, reason: "duplicate_charge" | "objection_upheld" }`. For an objection fee `applicantId` is the objection id.
- **Consumers:** `payment.refund-worker` (payment refund worker).
  - It calls the gateway `POST /refunds` with `refundId` as the idempotency key; a gateway error or timeout → broker retry tiers.
  - It moves the refund `requested → refunded` once.

- **Re-publication:** the reconciler's sweeper re-publishes a refund still `requested` after `REFUND_RESEND_AFTER_MS` (same refundId, new eventId).

### `payment.refunded.v1`
- **Producer:** payment refund worker.
- **Payload:** `{ refundId: uuid, attemptId: uuid, amountPaise: int }`
- **Consumers:** none yet (notifications later).

### `allocation.run-requested.v1`
- **Producer:** registration (`POST /admin/allocation/runs`).
- **Payload:** `{ runId: uuid }`
- **Consumers:** `registration.allocation-worker` (allocation worker, prefetch 1, handler timeout 15 min). Computes and commits the whole run in one transaction; a duplicate delivery of a completed run is a no-op.

### `allocation.completed.v1`
- **Producer:** allocation worker, in the same transaction as the seats.
- **Payload:** `{ runId, inputHash, outputHash, allocated, unallocated, outsidePreference }`
- **Consumers:** none yet (admit card generation, C3).

### `candidate.photo-updated.v1`
- **Producer:** registration (`PUT /applications/:id/photo`), in the same transaction as the new `photo_version`.
- **Payload:** `{ applicantId, photoVersion, photoKey }`. The image itself is in S3 at `photoKey`.
- **Consumers:** `admitcard.photo-updated` (idempotent). If the candidate's card is already released, it requests an urgent regeneration.

### `admitcard.release-requested.v1`
- **Producer:** admitcard (`POST /admin/admit-cards/releases`).
- **Payload:** `{ releaseId, runId }`
- **Consumers:** `admitcard.release` (worker, prefetch 1). Pages through the run's applicants (10,000 per page) from registration's internal API and turns them into card requests and chunk jobs. The cursor is committed with each page, so a crash resumes.

### `admitcard.generate-requested.v1`
- **Producer:** admitcard: the release consumer (bulk chunks of 500, priority 1) and the photo-updated consumer (one candidate, priority 10).
- **Payload:** `{ releaseId?, runId, applicantIds: uuid[], urgent? }`. The envelope's optional `priority` becomes the AMQP priority.
- **Consumers:** `admitcard.generate`, a **priority queue** (`x-max-priority 10`). Workers use prefetch 1, so an urgent job is the next message any worker takes, ahead of queued bulk chunks.
- **Idempotency:** a card's id is derived from its inputs (`applicant, run, centre, shift, seat type, photo version`). A redelivered chunk skips committed cards. A crash between the S3 upload and the commit re-uploads the same object key and commits once. An advisory lock per applicant serialises an urgent and a bulk job for the same candidate. A card with an older photo never replaces a newer one.

### `admitcard.issued.v1`
- **Producer:** admitcard worker, in the card's commit transaction.
- **Payload:** `{ applicantId, cardId, version, replacedCardId }`
- **Consumers:** none yet. Notifications (H2) will tell the candidate a reissued card is ready.

### `sheet.received.v1`
- **Producer:** scan (`PUT /hub/batches/:batchId/sheets/:sheetId`), in the same transaction as the sheet row. The image is already in S3 at `objectKey`.
- **Payload:** `{ sheetId, sheetVersion, exam, batchId, hubId, shift, objectKey, sha256 }`. `sheetVersion` is 1 as uploaded, and n+1 after a staff replacement of a damaged image (`PUT /admin/scan/sheets/:id/replacement`, with an `x-reason` header and an audit row). Scoring uses the highest version.
- **Guarantee:** exactly one per sheet version, however many times or in how many batches it is uploaded (sheet id primary key; property-tested under random duplicate, concurrent, tampered and crash sequences).
- **Consumers:** scoring (C5).

### `answer-key.published.v1`
- **Producer:** scoring (`POST /admin/keys`), in the same transaction as the new key version.
- **Payload:** `{ exam, shift, keyVersion }`
- **Consumer:** scoring worker (`scoring.key-published`). It enumerates the shift's readable sheets once per key version (`rescores` primary key) and writes the chunk jobs in the same transaction.

### `scoring.rescore-requested.v1`
- **Payload:** `{ exam, shift, keyVersion, sheetIds[≤1000] }`
- **Consumer:** scoring worker (`scoring.rescore`, prefetch 4). Idempotent per (sheet version, key version). The last chunk triggers normalisation.

### `normalisation.computed.v1`
- **Producer:** scoring, with each new normalisation version.
- **Payload:** `{ exam, normalisationVersion, keyVersions, candidates }`
- **Consumers:** results (R1).

### `objection.filed.v1`
- **Producer:** scoring (`POST /objections`), in the same transaction as the objection row. Once per objection: filing again returns the same one and emits nothing.
- **Payload:** `{ objectionId: uuid, candidateId, exam, shift, question }`
- **Consumer:** `payment.objection-filed` (payment, inbox). Opens the objection's fee account: purpose `objection`, keyed by the objection id, 10000 paise (₹100), `awaiting_payment`. Paid through `POST /objection-fees/:objectionId/pay`, the same gateway flow as the exam fee.

### `objection-fee.settled.v1`
- **Producer:** payment, when an objection fee's attempt becomes its one successful payment (instead of `fee.settled.v1`).
- **Payload:** `{ objectionId: uuid, attemptId: uuid, amountPaise: int }`
- **Consumer:** `scoring.objection-paid` (scoring worker). Moves the objection `awaiting_payment → paid`; if its question was already decided, applies that decision at once. Redelivery-safe (only an unpaid objection changes).

### `objection.upheld.v1`
- **Producer:** scoring, once per objection, when a paid objection becomes `upheld` (`POST /admin/objections/decisions`, or a payment arriving after the question was upheld).
- **Payload:** `{ objectionId: uuid, candidateId, exam, shift, question, attemptId: uuid }`
- **Consumer:** `payment.objection-upheld` (payment, inbox). Inserts one refund for the objection's successful attempt (unique per attempt, reason `objection_upheld`) and emits `payment.refund-requested.v1`; the refund worker pays it back once. A rejected objection emits nothing.
### `result.published.v1` (contract with results, R1)
- **Producer:** results, when a revision of an exam's results is scheduled for publication.
- **Payload:** `{ exam: string, revision: int, publishAt: ISO-8601, reason: string }`
- **Consumers:** `notification.result-published` (notification worker, inbox-idempotent). It creates campaign `result:<exam>:<revision>` (a duplicate is a no-op) and emits `notification.campaign-requested.v1`. Nothing is sent before `publishAt` (settable clock).
- Notification then pages candidates from results: `GET /internal/results/:exam/revisions/:revision/candidates?after=<id>&limit=<n>` → `{ candidateIds: string[], next: string | null }`.
### `notification.campaign-requested.v1`
- **Producer:** notification, with a new campaign that has no candidate list yet.
- **Payload:** `{ key }`
- **Consumers:** `notification.campaign` (worker, prefetch 1). Pages candidate ids into `recipients`; the cursor is committed with each page, so a crash resumes.
### `notification.send-requested.v1`
- **Producer:** notification's sweeper, in the same transaction as the message rows it queues.
- **Payload:** `{ campaignKey, channel: "whatsapp" | "sms", messageIds: uuid[≤100] }`
- **Consumers:** `notification.send` (worker, prefetch 8, retry tiers 1, 2, 5, 10, 30 s, max 20 attempts). Each message takes a token from the channel's Redis bucket and goes to the vendor with its id as the idempotency key. The job is retried while any message is still `queued` (throttled, or refused fewer than 3 times).

## Retry rules per queue
Defaults: prefetch 32, handler timeout 60 s, retry tiers 1 s, 5 s, 30 s, 2 min, then `Q.dlq` (5 attempts). "Inbox" means the handler runs inside `idempotent()`: the event id is recorded in the same transaction as the effect, so a redelivery does nothing.

| Queue | Consumer | Prefetch | Timeout | Retries | Duplicate safety |
|---|---|---|---|---|---|
| `payment.application-submitted` | payment-api | 32 | 60 s | default | inbox |
| `payment.objection-filed`, `payment.objection-upheld` | payment-api | 32 | 60 s | default | inbox |
| `payment.refund-worker` | payment-refund | 5 | 60 s | default | gateway idempotency key = `refundId` |
| `registration.fee-settled` | registration-api | 32 | 60 s | default | inbox |
| `registration.allocation-worker` | allocation-worker | 1 | 15 min | default | run is deterministic from its snapshot; a rerun gives the same seats (invariant 3) |
| `admitcard.release` | admitcard-worker | 1 | 15 min | default | release row per run (unique) |
| `admitcard.generate` (priority 0–10) | admitcard-worker | 1 | 10 min | default | one valid card per candidate (DB index) |
| `admitcard.photo-updated` | admitcard-worker | 32 | 60 s | default | inbox |
| `scoring.sheet-received` | scoring-worker | 32 | 60 s | default | one score per (sheet, sheet version, key version) (primary key) |
| `scoring.key-published` | scoring-worker | 1 | 10 min | default | one row per (exam, shift, key version) (primary key) |
| `scoring.rescore` | scoring-worker | 4 | 10 min | default | one row per (exam, shift, key version, chunk) (primary key) |
| `scoring.objection-paid` | scoring-worker | 32 | 60 s | default | status transition guard |
| `results.build` | results-worker | 1 | 15 min | default | revision row is the lock; rebuild compares the merit hash |
| `notification.result-published` | notification-worker | 32 | 60 s | default | inbox |
| `notification.campaign` | notification-worker | 1 | 10 min | default | cursor stored on the campaign row |
| `notification.send` | notification-worker | 8 | 5 min | 1, 2, 5, 10, 30 s; max 20 attempts | vendor idempotency key = message id |

To scale a consumer, run more copies (`docker compose up -d --scale scoring-worker=4 --no-deps scoring-worker`): they compete on the same queue.

## Authentication on webhooks and internal calls
- Browser and staff calls carry the session cookie `ph_session` (HS256 JWT, 1 hour). Machine clients such as the hub send `Authorization: Bearer <token>` with role `hub`.
- `/internal/*` (service-to-service reads) needs no session and is reachable only inside the compose network. In production it belongs on a private network or behind mTLS.
- Webhooks authenticate themselves: the gateway callback by HMAC; vendor receipts are not signed yet (see below).

## How a department verifies a notification (scenario 14: not built)
Scenario 14 (departments receiving signed result webhooks and surviving a day-long outage) was cut for time. The intended design:
- Each department registers a webhook URL and gets its own secret.
- We send `POST` with `x-ph-signature = hex HMAC-SHA256(secret, timestamp + "." + raw body)` and `x-ph-timestamp`. The department recomputes the HMAC, compares in constant time, and rejects a timestamp older than 5 minutes (replay).
- Delivery runs from an outbox per department with retries for up to 48 hours. The event id is the idempotency key, so a department that was down for a day receives everything once, in revision order.

## Unrouted events
- The `ph.events` exchange has the alternate exchange `ph.unrouted` (fanout) → queue `ph.unrouted`, max length 100,000, oldest dropped first.
- An event no queue is bound to lands there instead of being dropped, for example a new version nobody consumes yet.

## Dead letters
- `node --import tsx tools/redrive.ts <queue>` moves `<queue>.dlq` back to `<queue>` with the attempt counter reset.
- The previous error is kept in the header `x-redriven-after`.

## Webhooks received
### Vendor delivery receipt `POST /vendor/receipts/:channel` (notification)
- `channel` is `whatsapp` or `sms`. Body: `{ id: uuid, status: "delivered" }`, where `id` is the idempotency key we sent.
- Idempotent: `200 {applied: true}` the first time, `{applied: false}` after. Not signed yet (a real vendor's signature would be checked).

### Gateway callback `POST /gateway/callback` (payment)
- Body: `{ attemptId, gatewayTxnId, status: success|failed|pending, amountPaise }`
- Header `x-gateway-signature` = hex HMAC-SHA256(`GATEWAY_SECRET`, raw body), compared in constant time.
- Responses: 401 bad signature · 404 unknown attempt · 422 amount mismatch · 200 applied or duplicate.

## Results (R1)
| Event | Producer | Consumers (queue) | Payload | Notes |
|---|---|---|---|---|
| `results.build-requested.v1` | results | results-worker (`results.build`, prefetch 1) | `{exam, revision, mode: "build" \| "rebuild"}` | Build: merit list from the normalisation version, one transaction, then Redis. Rebuild: recompute and compare with the published hash. Retries, then DLQ. |
| `result.published.v1` | results | notification (`notification.result-published`) | `{exam, revision, publishAt, reason}` | Emitted when the revision is ready, before its minute. Consumers must not act before `publishAt` (settable clock). |

