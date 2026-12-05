import type { Redis } from "ioredis";

export interface Clock {
  now(): Date;
}

export function fixedClock(d: Date): Clock & { set(d: Date): void } {
  let t = d.getTime();
  return { now: () => new Date(t), set: (n) => { t = n.getTime(); } };
}

const KEY = "clock:offsetMs";

/**
 * System clock shifted by an offset stored in Redis, so tests and the scenario runner
 * can "tell" every service what time it is. now() stays synchronous: the offset is cached
 * and refreshed every pollMs.
 */
export async function createRedisClock(
  redis: Redis,
  pollMs = 1000,
): Promise<Clock & { setNow(d: Date | null): Promise<void>; close(): void }> {
  let offset = 0;
  const refresh = async () => {
    const v = await redis.get(KEY);
    const n = v === null ? 0 : Number(v);
    // A garbage value must not turn every timestamp into "Invalid Date": keep the last good offset.
    if (Number.isFinite(n)) offset = n;
  };
  await refresh();
  const timer = setInterval(() => void refresh().catch(() => {}), pollMs);
  timer.unref();
  return {
    now: () => new Date(Date.now() + offset),
    async setNow(d) {
      if (d === null) {
        await redis.del(KEY);
        offset = 0;
      } else {
        offset = d.getTime() - Date.now();
        await redis.set(KEY, String(offset));
      }
    },
    close: () => clearInterval(timer),
  };
}

export const systemClock: Clock = { now: () => new Date() };
