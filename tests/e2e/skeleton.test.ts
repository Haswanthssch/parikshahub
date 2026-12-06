import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ADMIN, mobile } from "./helpers.js";

const REG = process.env.REGISTRATION_URL ?? "http://localhost:4001";
const PAY = process.env.PAYMENT_URL ?? "http://localhost:4002";

const body = (over: Record<string, unknown> = {}) => ({
  fullName: "Test Candidate",
  mobile: mobile(),
  dob: "2000-01-15",
  districtPrefs: [3, 7, 12],
  needsGroundFloor: false,
  needsScribe: false,
  feeWaiver: false,
  ...over,
});

async function apply(b: object, key = randomUUID(), traceId?: string) {
  const res = await fetch(`${REG}/applications`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key, ...(traceId ? { "x-trace-id": traceId } : {}) },
    body: JSON.stringify(b),
  });
  return { status: res.status, json: (await res.json()) as { id: string } & Record<string, unknown> };
}

async function feeFor(id: string, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const res = await fetch(`${PAY}/fees/${id}`, { headers: ADMIN });
    if (res.status === 200) return (await res.json()) as Record<string, unknown>;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no fee account for ${id} after ${timeoutMs}ms`);
}

describe("walking skeleton: registration → outbox → RabbitMQ → payment inbox", () => {
  it("an application creates exactly one fee account awaiting ₹500", async () => {
    const { status, json } = await apply(body());
    expect(status).toBe(201);
    const fee = await feeFor(json.id);
    expect(fee).toMatchObject({ applicantId: json.id, amountPaise: 50000, status: "awaiting_payment" });
  });

  it("idempotency-key: a retried POST returns the same application and one fee account", async () => {
    const key = randomUUID();
    const req = body();
    const a = await apply(req, key);
    const b = await apply(req, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.json.id).toBe(a.json.id);
    await feeFor(a.json.id);
  });

  it("the same idempotency-key with a different body is rejected", async () => {
    const key = randomUUID();
    await apply(body(), key);
    const res = await apply(body({ fullName: "Someone Else" }), key);
    expect(res.status).toBe(409);
  });

  it("a fee waiver creates a waived account of 0 paise", async () => {
    const { json } = await apply(body({ feeWaiver: true }));
    expect(await feeFor(json.id)).toMatchObject({ amountPaise: 0, status: "waived" });
  });

  it("invalid input is rejected with 400", async () => {
    const res = await apply(body({ districtPrefs: [1, 1, 2] }));
    expect(res.status).toBe(400);
  });

  it("the trace id crosses services", async () => {
    const traceId = `e2e-${randomUUID()}`;
    const { json } = await apply(body(), randomUUID(), traceId);
    expect((await feeFor(json.id)).traceId).toBe(traceId);
  });
});
