import { randomUUID } from "node:crypto";
import { connect } from "amqplib";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectBroker, declareTopology, type Broker } from "../src/broker.js";
import { makeEvent } from "../src/envelope.js";

const AMQP_URL = process.env.AMQP_URL ?? "amqp://ph:ph@localhost:5672";
const log = pino({ level: "silent" });
let broker: Broker;
const queues: string[] = [];
beforeAll(async () => { broker = await connectBroker(AMQP_URL, log); });
afterAll(async () => {
  const c = await connect(AMQP_URL);
  const ch = await c.createChannel();
  for (const q of queues) for (const s of ["", ".retry.100", ".dlq"]) await ch.deleteQueue(q + s);
  await c.close();
  await broker.close();
});
const names = () => {
  const type = `hard.${randomUUID().slice(0, 8)}`;
  const queue = `q.${type}`;
  queues.push(queue);
  return { type, queue, ev: () => makeEvent({ type, version: 1, aggregateId: "a", producer: "t", payload: {} }) };
};
const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("timed out waiting");
};
const depth = async (q: string) => {
  const c = await connect(AMQP_URL);
  const ch = await c.createChannel();
  const { messageCount } = await ch.checkQueue(q);
  await c.close();
  return messageCount;
};

describe("broker hardening (final-review fixes)", () => {
  it("an event published before its consumer starts is kept, because producers declare the whole topology at boot", async () => {
    const { type, queue, ev } = names();
    // Producer process: declares topology, publishes; no consumer exists yet.
    const producer = await connectBroker(AMQP_URL, log);
    await declareTopology(producer, [{ queue, bindings: [`${type}.v1`], retryTiersMs: [100] }]);
    const sent = ev();
    await producer.publish(sent);
    await producer.close();
    // Consumer process starts later.
    const got: string[] = [];
    await declareTopology(broker, [{ queue, bindings: [`${type}.v1`], retryTiersMs: [100] }]);
    await broker.consume(queue, async (e) => { got.push(e.eventId); });
    await waitFor(() => got.length === 1);
    expect(got).toEqual([sent.eventId]);
  });

  it("a hung handler times out and follows the retry/DLQ path instead of holding a prefetch slot", async () => {
    const { type, queue, ev } = names();
    await declareTopology(broker, [{ queue, bindings: [`${type}.v1`], retryTiersMs: [100] }]);
    await broker.consume(queue, () => new Promise(() => {}), { maxAttempts: 1, handlerTimeoutMs: 200 });
    await broker.publish(ev());
    await waitFor(async () => (await depth(`${queue}.dlq`)) === 1);
  });

  it("a message whose retry/DLQ target is missing is requeued, not lost", async () => {
    const { type, queue, ev } = names();
    await declareTopology(broker, [{ queue, bindings: [`${type}.v1`], retryTiersMs: [100] }]);
    const c = await connect(AMQP_URL);
    const ch = await c.createChannel();
    await ch.deleteQueue(`${queue}.dlq`);
    await broker.consume(queue, async () => { throw new Error("always"); }, { maxAttempts: 1 });
    await broker.publish(ev());
    await new Promise((r) => setTimeout(r, 700));
    await ch.assertQueue(`${queue}.dlq`, { durable: true }); // operator restores the DLQ
    await c.close();
    await waitFor(async () => (await depth(`${queue}.dlq`)) === 1, 8000);
  });
});
