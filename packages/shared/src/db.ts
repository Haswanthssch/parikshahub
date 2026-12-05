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
