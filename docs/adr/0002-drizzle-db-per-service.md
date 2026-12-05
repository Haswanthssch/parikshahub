# ADR 0002 — Drizzle ORM, one database per service

**Status:** accepted (2026-12-05)

**Decision.** Drizzle ORM with drizzle-kit SQL migrations committed per service. One Postgres container hosting one database per service (`registration`, `payment`, `scoring`, `results`, `notification`); each service receives only its own connection URL.

**Why Drizzle over Prisma.** We need raw SQL features as first-class tools: `FOR UPDATE SKIP LOCKED` (outbox relay, job claiming), CHECK constraints (seat capacity), partial unique indexes (one active fee payment), bulk inserts. Drizzle stays close to SQL, has no separate query-engine binary and handles several databases in one monorepo cleanly.

**Why one container.** Ownership is logical: no service can reach another's database. In production each database can move to its own server without code change. One container keeps the laptop setup within memory.
