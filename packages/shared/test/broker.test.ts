import { randomUUID } from "node:crypto";
import { connect } from "amqplib";
import { sql } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectBroker, EXCHANGE, redriveDlq, type Broker } from "../src/broker.js";
import { idempotent } from "../src/consumer.js";
import { makeEvent, routingKey, type EventEnvelope } from "../src/envelope.js";
import { activeTraceId, runWithTrace } from "../src/trace.js";
import { freshTestDb } from "./helpers/db.js";

const AMQP_URL = process.env.AMQP_URL ?? "amqp://ph:ph@localhost:5672";
const log = pino({ level: "silent" });
let broker: Broker;
const queues: string[] = [];

beforeAll(async () => { broker = await connectBroker(AMQP_URL, log); });
afterAll(async () => {
  const c = await connect(AMQP_URL);
  const ch = await c.createChannel();
  for (const q of queues) for (const s of ["", ".retry.100", ".retry.400", ".dlq"]) await ch.deleteQueue(q + s);
  await c.close();
  await broker.close();
});

/** Unique queue + routing type per test so tests never see each other's messages. */
async function setup(opts?: Parameters<Broker["declareQueue"]>[2]) {
  const type = `test.${randomUUID().slice(0, 8)}`;
  const queue = `q.${type}`;
  queues.push(queue);
  await broker.declareQueue(queue, [`${type}.v1`], { retryTiersMs: [100, 400], ...opts });
  const ev = (aggregateId = "a") => makeEvent({ type, version: 1, aggregateId, producer: "test", payload: {} });
  return { type, queue, ev };
}
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("timed out waiting");
};
async function rawPublish(rk: string, body: Buffer, headers: Record<string, unknown> = {}) {
  const c = await connect(AMQP_URL);
  const ch = await c.createConfirmChannel();
  ch.publish(EXCHANGE, rk, body, { persistent: true, headers });
  await ch.waitForConfirms();
  await c.close();
}
async function dlqCount(queue: string) {
  const c = await connect(AMQP_URL);
  const ch = await c.createChannel();
  const { messageCount } = await ch.checkQueue(`${queue}.dlq`);
  const m = await ch.get(`${queue}.dlq`, { noAck: true });
  await c.close();
  return { messageCount, headers: m ? m.properties.headers : undefined };
}

describe("broker", () => {
  it("delivers a published event to the bound queue with its traceId", async () => {
    const { queue, ev } = await setup();
    const got: { e: EventEnvelope; active?: string }[] = [];
    await broker.consume(queue, async (e) => { got.push({ e, active: activeTraceId() }); });
    const sent = runWithTrace("trace-xyz", () => ev());
    await broker.publish(sent);
    await waitFor(() => got.length === 1);
    expect(got[0]!.e.eventId).toBe(sent.eventId);
    expect(got[0]!.active).toBe("trace-xyz");
  });

  it("duplicate delivery applies the effect once (idempotent consumer)", async () => {
    const conn = await freshTestDb();
    const { queue, ev } = await setup();
    let calls = 0;
    await broker.consume(queue, idempotent(conn.db, "dup-test", async (e, tx) => {
      calls++;
      await tx.execute(sql`insert into test_effects (event_id) values (${e.eventId})`);
    }));
    const e = ev();
    await broker.publish(e);
    await broker.publish(e);
    await waitFor(() => calls >= 1);
    await new Promise((r) => setTimeout(r, 300));
    const n = (await conn.db.execute(sql`select count(*)::int as n from test_effects`)).rows[0]!.n;
    expect(n).toBe(1);
    await conn.pool.end();
  });

  it("an always-failing handler ends in the DLQ after maxAttempts", async () => {
    const { queue, ev } = await setup();
    let calls = 0;
    await broker.consume(queue, async () => { calls++; throw new Error("boom"); }, { maxAttempts: 3 });
    await broker.publish(ev());
    await waitFor(async () => (await dlqCount(queue)).messageCount === 1 || calls > 3, 8000);
    expect(calls).toBe(3);
  });

  it("dead-lettered message records the last error", async () => {
    const { queue, ev } = await setup();
    await broker.consume(queue, async () => { throw new Error("kaput"); }, { maxAttempts: 1 });
    await broker.publish(ev());
    let headers: Record<string, unknown> | undefined;
    await waitFor(async () => { const r = await dlqCount(queue); headers = r.headers; return !!headers; });
    expect(String(headers!["x-last-error"])).toContain("kaput");
  });

  it("poison-json goes straight to the DLQ without calling the handler", async () => {
    const { queue, type } = await setup();
    let calls = 0;
    await broker.consume(queue, async () => { calls++; });
    await rawPublish(`${type}.v1`, Buffer.from("{{"));
    await waitFor(async () => (await dlqCount(queue)).messageCount === 1);
    expect(calls).toBe(0);
  });

  it("retry-tiers-independent: a short backoff is not blocked behind a long one", async () => {
    const { queue, type, ev } = await setup();
    const seen = new Set<string>();
    const order: string[] = [];
    await broker.consume(queue, async (e) => {
      if (!seen.has(e.aggregateId)) { seen.add(e.aggregateId); throw new Error("first try fails"); }
      order.push(e.aggregateId);
    }, { maxAttempts: 5 });
    const a = ev("A");
    // A is already on its 2nd attempt, so its failure goes to the 400 ms tier; B's goes to 100 ms.
    await rawPublish(routingKey(a), Buffer.from(JSON.stringify(a)), { "x-attempt": 2 });
    await broker.publish(ev("B"));
    await waitFor(() => order.length === 2);
    expect(order).toEqual(["B", "A"]);
    expect(type).toBeTruthy();
  });

  it("an event no queue is bound to is kept in ph.unrouted, not silently dropped", async () => {
    const e = makeEvent({ type: `nobody.listens.${randomUUID().slice(0, 8)}`, version: 2, aggregateId: "x", producer: "test", payload: {} });
    await broker.publish(e);
    const c = await connect(AMQP_URL);
    const ch = await c.createChannel();
    // Other unconsumed events may be queued ahead of ours: hold them unacked while scanning
    // (closing the channel returns them), so the scan moves forward through the queue.
    let found = false;
    for (let idle = 0; idle < 40 && !found;) {
      const m = await ch.get("ph.unrouted", { noAck: false });
      if (!m) { idle++; await new Promise((r) => setTimeout(r, 50)); continue; }
      if (m.properties.messageId === e.eventId) { found = true; ch.ack(m); }
    }
    await c.close();
    expect(found).toBe(true);
  });

  const dlqDepth = async (queue: string) => {
    const c = await connect(AMQP_URL);
    const { messageCount } = await (await c.createChannel()).checkQueue(`${queue}.dlq`);
    await c.close();
    return messageCount;
  };

  it("redriveDlq moves dead-lettered messages back to the main queue with a fresh attempt count", async () => {
    const { queue, ev } = await setup();
    let fail = true;
    const got: string[] = [];
    await broker.consume(queue, async (e) => { if (fail) throw new Error("down"); got.push(e.eventId); }, { maxAttempts: 1 });
    const e = ev();
    await broker.publish(e);
    await waitFor(async () => (await dlqDepth(queue)) === 1);
    fail = false;
    expect(await redriveDlq(AMQP_URL, queue)).toBe(1);
    await waitFor(() => got.includes(e.eventId));
    expect(await dlqDepth(queue)).toBe(0);
  });
});
