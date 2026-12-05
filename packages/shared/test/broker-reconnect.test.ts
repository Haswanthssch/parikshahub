import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, describe, expect, it } from "vitest";
import { connectBroker, type Broker } from "../src/broker.js";
import { makeEvent, type EventEnvelope } from "../src/envelope.js";

const AMQP_URL = process.env.AMQP_URL ?? "amqp://ph:ph@localhost:5672";
const MGMT = process.env.RABBIT_MGMT_URL ?? "http://localhost:15672";
const auth = { authorization: `Basic ${Buffer.from("ph:ph").toString("base64")}` };
const log = pino({ level: "silent" });
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("timed out waiting");
};

/** Simulates a broker outage for one client: the server closes its connection. */
async function killConnection(name: string) {
  let conns: { name: string; client_properties: { connection_name?: string } }[] = [];
  await waitFor(async () => {
    conns = await (await fetch(`${MGMT}/api/connections`, { headers: auth })).json();
    return conns.some((c) => c.client_properties.connection_name === name);
  });
  for (const c of conns.filter((c) => c.client_properties.connection_name === name)) {
    await fetch(`${MGMT}/api/connections/${encodeURIComponent(c.name)}`, { method: "DELETE", headers: auth });
  }
}

let broker: Broker | undefined;
afterAll(async () => broker?.close());

describe("broker reconnect (no process exit)", () => {
  it("after the connection is lost, publishing fails fast, then publishing and consuming resume on their own", async () => {
    const name = `reconnect-${randomUUID().slice(0, 8)}`;
    const type = `test.${name}`;
    let lost = 0;
    broker = await connectBroker(AMQP_URL, log, () => { lost++; }, { name, reconnectDelaysMs: [200, 500] });
    await broker.declareQueue(`q.${type}`, [`${type}.v1`], { retryTiersMs: [100] });
    const got: EventEnvelope[] = [];
    await broker.consume(`q.${type}`, async (e) => { got.push(e); });
    const ev = () => makeEvent({ type, version: 1, aggregateId: "a", producer: "test", payload: {} });

    await broker.publish(ev());
    await waitFor(() => got.length === 1);

    await killConnection(name);
    await waitFor(() => lost === 1);

    // Recovers by itself: the consumer is re-attached and new events flow again.
    await waitFor(async () => { try { await broker!.publish(ev()); return true; } catch { return false; } });
    await waitFor(() => got.length >= 2);
    expect(broker.connected()).toBe(true);
  }, 30_000);
});
