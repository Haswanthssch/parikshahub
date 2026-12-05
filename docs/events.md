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
  - `payment.application-submitted` (payment): creates the applicant's fee account. 50000 paise `awaiting_payment`, or 0 paise `waived`. Invalid payload → poison → DLQ.
