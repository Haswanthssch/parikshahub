import { sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { connectBroker, declareTopology } from "./broker.js";
import { createRedisClock } from "./clock.js";
import { createDb, migrateWithLock } from "./db.js";
import { createHttpApp, errorHandler } from "./http.js";
import { createLogger } from "./logger.js";
import { createRelay } from "./outbox.js";
import { TOPOLOGY } from "./topology.js";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`missing env ${name}`);
  return v;
}

/**
 * Common wiring for every service process: logger, own database (migrated under a lock),
 * Redis clock, broker connection, outbox relay and an HTTP app with /health.
 */
export async function bootService(o: { name: string; database: string; migrationsFolder: string; port: number }) {
  const log = createLogger(o.name);
  const { db, pool } = createDb(`${env("PG_URL_BASE", "postgres://ph:ph@localhost:5433")}/${o.database}`, Number(env("PG_POOL_MAX", "20")));
  await migrateWithLock(db, o.migrationsFolder);
  const redis = new Redis(env("REDIS_URL", "redis://localhost:6379"));
  const clock = await createRedisClock(redis);
  const broker = await connectBroker(env("AMQP_URL", "amqp://ph:ph@localhost:5672"), log, undefined, { name: o.name });
  await declareTopology(broker, TOPOLOGY); // before the relay publishes anything
  const relay = createRelay({ db, publisher: broker, onError: (err) => log.error({ err }, "outbox relay error") });
  relay.start();
  // Healthy = can serve requests. A Redis or RabbitMQ blip does not make the API unhealthy:
  // the clock keeps its last offset and events wait in the outbox.
  const app = createHttpApp(log, async () => {
    await db.execute(sql`select 1`);
  });

  const listen = () => {
    app.use(errorHandler(log));
    const server = app.listen(o.port, () => log.info({ port: o.port }, `${o.name} listening`));
    const shutdown = async (signal: string) => {
      log.info({ signal }, "shutting down");
      server.close();
      await relay.stop();
      await broker.close();
      redis.disconnect();
      await pool.end();
      process.exit(0);
    };
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
  };

  return { log, db, pool, redis, clock, broker, relay, app, listen };
}
