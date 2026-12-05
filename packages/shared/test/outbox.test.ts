import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { makeEvent, type EventEnvelope } from "../src/envelope.js";
import { claimInbox } from "../src/inbox.js";
import { appendOutbox, createRelay, type Publisher } from "../src/outbox.js";
import { freshTestDb } from "./helpers/db.js";

let conn: Awaited<ReturnType<typeof freshTestDb>>;
beforeEach(async () => {
  if (conn) await conn.pool.end();
  conn = await freshTestDb();
});
afterAll(async () => conn?.pool.end());

const recorder = (): Publisher & { seen: EventEnvelope[] } => {
  const seen: EventEnvelope[] = [];
  return { seen, publish: async (e) => { seen.push(e); } };
};
const ev = (i = 0) => makeEvent({ type: "test.happened", version: 1, aggregateId: `agg-${i}`, producer: "test", payload: { i } });
const unpublished = async () =>
  Number((await conn.db.execute(sql`select count(*)::int as n from outbox where published_at is null`)).rows[0]!.n);

describe("outbox relay", () => {
  it("rolled-back transaction publishes nothing", async () => {
    await expect(
      conn.db.transaction(async (tx) => {
        await appendOutbox(tx, ev());
        throw new Error("business rule failed");
      }),
    ).rejects.toThrow("business rule failed");
    const pub = recorder();
    expect(await createRelay({ db: conn.db, publisher: pub }).runOnce()).toBe(0);
    expect(pub.seen).toHaveLength(0);
  });

  it("committed row is published once and marked", async () => {
    const e = ev();
    await conn.db.transaction((tx) => appendOutbox(tx, e));
    const pub = recorder();
    const relay = createRelay({ db: conn.db, publisher: pub });
    expect(await relay.runOnce()).toBe(1);
    expect(await relay.runOnce()).toBe(0);
    expect(pub.seen.map((x) => x.eventId)).toEqual([e.eventId]);
    expect(await unpublished()).toBe(0);
  });

  it("relay-crash-duplicate: crash after publish leaves the row unpublished, so it is re-sent", async () => {
    const e = ev();
    await conn.db.transaction((tx) => appendOutbox(tx, e));
    const pub = recorder();
    let crashed = false;
    const relay = createRelay({
      db: conn.db,
      publisher: pub,
      afterPublishHook: () => {
        if (!crashed) { crashed = true; throw new Error("simulated crash before marking"); }
      },
    });
    await expect(relay.runOnce()).rejects.toThrow("simulated crash");
    expect(await unpublished()).toBe(1);
    expect(await relay.runOnce()).toBe(1);
    expect(pub.seen.map((x) => x.eventId)).toEqual([e.eventId, e.eventId]);
  });

  it("concurrent-relays never publish the same row twice in one pass", async () => {
    await conn.db.transaction(async (tx) => {
      for (let i = 0; i < 500; i++) await appendOutbox(tx, ev(i));
    });
    const pub = recorder();
    const slow: Publisher = { publish: async (e) => { await new Promise((r) => setTimeout(r, 1)); await pub.publish(e); } };
    const a = createRelay({ db: conn.db, publisher: slow, batchSize: 100 });
    const b = createRelay({ db: conn.db, publisher: slow, batchSize: 100 });
    let total = 0;
    for (;;) {
      const [x, y] = await Promise.all([a.runOnce(), b.runOnce()]);
      total += x + y;
      if (x + y === 0) break;
    }
    expect(total).toBe(500);
    expect(new Set(pub.seen.map((e) => e.eventId)).size).toBe(500);
    expect(pub.seen).toHaveLength(500);
  });

  it("publishes in commit order (by outbox id)", async () => {
    const events = [ev(1), ev(2), ev(3)];
    for (const e of events) await conn.db.transaction((tx) => appendOutbox(tx, e));
    const pub = recorder();
    await createRelay({ db: conn.db, publisher: pub }).runOnce();
    expect(pub.seen.map((e) => e.eventId)).toEqual(events.map((e) => e.eventId));
  });
});

describe("inbox", () => {
  it("waits for a whole batch's confirms together, not one at a time (throughput)", async () => {
    await conn.db.transaction(async (tx) => { for (let i = 0; i < 20; i++) await appendOutbox(tx, ev(i)); });
    let pending = 0, maxPending = 0;
    const order: number[] = [];
    const slow: Publisher = {
      publish: (e) => {
        order.push((e.payload as { i: number }).i);
        pending++; maxPending = Math.max(maxPending, pending);
        return new Promise((r) => setTimeout(() => { pending--; r(); }, 20));
      },
    };
    const started = Date.now();
    await createRelay({ db: conn.db, publisher: slow }).runOnce();
    expect(maxPending).toBe(20);
    expect(order).toEqual([...Array(20).keys()]); // still sent in outbox order
    expect(Date.now() - started).toBeLessThan(20 * 20);
    expect(await unpublished()).toBe(0);
  });

  it("claimInbox is true the first time and false after", async () => {
    const id = ev().eventId;
    expect(await conn.db.transaction((tx) => claimInbox(tx, "c1", id))).toBe(true);
    expect(await conn.db.transaction((tx) => claimInbox(tx, "c1", id))).toBe(false);
    expect(await conn.db.transaction((tx) => claimInbox(tx, "c2", id))).toBe(true);
  });
});

describe("outbox relay hardening", () => {
  it("a publish that never confirms times out, rolls back, and leaves the row for the next pass", async () => {
    await conn.db.transaction((tx) => appendOutbox(tx, ev()));
    const stuck: Publisher = { publish: () => new Promise(() => {}) };
    const started = Date.now();
    await expect(createRelay({ db: conn.db, publisher: stuck, publishTimeoutMs: 200 }).runOnce()).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await unpublished()).toBe(1);
  });
});
