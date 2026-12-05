# ADR 0001 — RabbitMQ as broker and work queue

**Status:** accepted (2026-12-05)

**Context.** The brief needs (a) events fanned out to several services, (b) work queues for bulk jobs with per-worker scaling, (c) retry with back-off and a place for messages that keep failing, (d) priorities so a reissued admit card does not wait behind a bulk run, (e) back-pressure.

**Decision.** RabbitMQ 4. One topic exchange `ph.events`; each consumer owns a durable queue bound by routing key `<type>.v<version>`. Retry uses per-queue tier queues `<q>.retry.<ms>` (queue TTL → dead-letter back to `<q>`), then `<q>.dlq`. Priority via `x-max-priority`. Back-pressure via consumer `prefetch`.

**Alternatives.** BullMQ (Redis): good job queue, but no pub/sub fan-out, so events would need a second mechanism. Kafka: replay is attractive, but it is heavy for 8 GB dev machines and has no per-message priority or DLQ built in; our history lives in each service's outbox table instead.

**Consequences.** Delivery is at-least-once: every consumer must be idempotent (inbox table). Ordering is not guaranteed across retries: consumers must tolerate reordering.
