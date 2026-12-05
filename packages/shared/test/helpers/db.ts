import { sql } from "drizzle-orm";
import { createDb } from "../../src/db.js";

export const TEST_DB_URL = `${process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433"}/shared_test`;

/** Mirrors the outbox/inbox pgTables in src/outbox.ts and src/inbox.ts (services get them via drizzle-kit migrations). */
export async function freshTestDb() {
  const conn = createDb(TEST_DB_URL);
  await conn.db.execute(sql`drop table if exists outbox, inbox, test_effects`);
  await conn.db.execute(sql`create table outbox (
    id bigserial primary key, event_id uuid not null unique, routing_key text not null,
    envelope jsonb not null, created_at timestamptz not null default now(), published_at timestamptz)`);
  await conn.db.execute(sql`create table inbox (
    consumer text not null, event_id uuid not null, processed_at timestamptz not null default now(),
    primary key (consumer, event_id))`);
  await conn.db.execute(sql`create table test_effects (id serial primary key, event_id uuid not null)`);
  return conn;
}
