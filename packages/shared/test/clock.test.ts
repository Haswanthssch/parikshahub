import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { createRedisClock, fixedClock } from "../src/clock.js";

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
afterAll(async () => {
  await redis.del("clock:offsetMs");
  redis.disconnect();
});

describe("clock", () => {
  it("fixedClock returns the set time", () => {
    const c = fixedClock(new Date("2027-01-01T00:00:00Z"));
    expect(c.now().toISOString()).toBe("2027-01-01T00:00:00.000Z");
    c.set(new Date("2027-01-02T00:00:00Z"));
    expect(c.now().toISOString()).toBe("2027-01-02T00:00:00.000Z");
  });

  it("redis clock can be told the time and reset", async () => {
    const clock = await createRedisClock(redis, 50);
    const target = new Date("2027-01-01T00:00:00Z");
    await clock.setNow(target);
    expect(Math.abs(clock.now().getTime() - target.getTime())).toBeLessThan(50);
    await clock.setNow(null);
    expect(Math.abs(clock.now().getTime() - Date.now())).toBeLessThan(50);
    clock.close();
  });

  it("a second clock instance sees the offset another one set", async () => {
    const a = await createRedisClock(redis, 20);
    const b = await createRedisClock(redis, 20);
    await a.setNow(new Date("2030-05-05T10:00:00Z"));
    await new Promise((r) => setTimeout(r, 80));
    expect(b.now().getUTCFullYear()).toBe(2030);
    await a.setNow(null);
    a.close();
    b.close();
  });

  it("a garbage offset in Redis is ignored (keeps the last good offset), never an Invalid Date", async () => {
    const clock = await createRedisClock(redis, 20);
    await clock.setNow(new Date("2031-01-01T00:00:00Z"));
    await redis.set("clock:offsetMs", "not-a-number");
    await new Promise((r) => setTimeout(r, 80));
    expect(Number.isNaN(clock.now().getTime())).toBe(false);
    expect(clock.now().getUTCFullYear()).toBe(2031);
    await clock.setNow(null);
    clock.close();
  });
});
