import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = NodePgDatabase<any>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function createDb(url: string, max = 10): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: url, max,
    // Safety net: Postgres kills a session left idle inside a transaction (e.g. a stuck relay) after 60s.
    idle_in_transaction_session_timeout: 60_000,
    // Fail fast instead of hanging forever when Postgres is down or paused.
    connectionTimeoutMillis: 5_000,
    statement_timeout: 120_000,
  });
  // An idle client losing its connection (Postgres restart) emits 'error' on the pool; without a
  // listener that would crash the process. The pool discards the client and makes a new one.
  pool.on("error", (err) => console.error(JSON.stringify({ level: 50, msg: "idle postgres client error", err: err.message })));
  return { db: drizzle(pool), pool };
}

/** Runs drizzle migrations under a Postgres advisory lock so scaled replicas starting together don't race. */
export async function migrateWithLock(db: Db, migrationsFolder: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${migrationsFolder}))`);
    await migrate(tx as unknown as Db, { migrationsFolder });
  });
}

/**
 * A migrated scratch database for tests that call service code directly. They must never write to a
 * running service's database: its outbox relay would publish their events to the real workers.
 */
export async function scratchDb(name: string, migrationsFolder: string, max = 10) {
  const base = process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433";
  const admin = createDb(`${base}/postgres`, 1);
  try {
    await admin.pool.query(`create database "${name}"`);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "42P04" && code !== "23505") throw err; // already exists (possibly created concurrently)
  } finally {
    await admin.pool.end();
  }
  const conn = createDb(`${base}/${name}`, max);
  await migrateWithLock(conn.db, migrationsFolder);
  return conn;
}
