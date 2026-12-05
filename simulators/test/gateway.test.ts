import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signBody, verifySignature } from "@ph/shared";
import { createGatewaySim } from "../src/gateway.js";

const SECRET = "test-secret";
const sim = createGatewaySim({ secret: SECRET });
let gw: Server, cb: Server, GW = "", CB = "";
const callbacks: { body: string; sig: string; at: number }[] = [];

beforeAll(async () => {
  gw = sim.app.listen(0);
  GW = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
  const rx = express();
  rx.post("/cb", express.text({ type: "*/*" }), (req, res) => {
    callbacks.push({ body: req.body as string, sig: req.header("x-gateway-signature") ?? "", at: Date.now() });
    res.sendStatus(200);
  });
  cb = rx.listen(0);
  CB = `http://127.0.0.1:${(cb.address() as AddressInfo).port}/cb`;
});
afterAll(() => { gw.close(); cb.close(); });
beforeEach(async () => { callbacks.length = 0; await post("/sim/reset", {}); });

async function post(path: string, body: unknown) {
  const r = await fetch(GW + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error("timed out");
};

describe("hmac helpers", () => {
  it("verifies its own signature and rejects a tampered body", () => {
    const sig = signBody(SECRET, '{"a":1}');
    expect(verifySignature(SECRET, '{"a":1}', sig)).toBe(true);
    expect(verifySignature(SECRET, '{"a":2}', sig)).toBe(false);
    expect(verifySignature(SECRET, '{"a":1}', "zz")).toBe(false);
  });
});

describe("gateway simulator", () => {
  it("orders are idempotent on attemptId", async () => {
    const a = await post("/orders", { attemptId: "att-1", amountPaise: 50000, callbackUrl: CB });
    const b = await post("/orders", { attemptId: "att-1", amountPaise: 50000, callbackUrl: CB });
    expect(a.status).toBe(200);
    expect(b.json.gatewayOrderId).toBe(a.json.gatewayOrderId);
  });

  it("a successful payment records one charge and sends one signed callback", async () => {
    await post("/orders", { attemptId: "att-2", amountPaise: 50000, callbackUrl: CB });
    await post("/sim/pay/att-2", { outcome: "success" });
    await waitFor(() => callbacks.length === 1);
    const body = JSON.parse(callbacks[0]!.body);
    expect(body).toMatchObject({ attemptId: "att-2", status: "success", amountPaise: 50000 });
    expect(verifySignature(SECRET, callbacks[0]!.body, callbacks[0]!.sig)).toBe(true);
    const ledger = (await fetch(`${GW}/sim/ledger?attemptId=att-2`).then((r) => r.json())) as any;
    expect(ledger.charges).toHaveLength(1);
  });

  it("callbackCopies=2 sends two identical callbacks, the last one late", async () => {
    await post("/sim/faults", { callbackCopies: 2, lateCopyDelayMs: 400 });
    await post("/orders", { attemptId: "att-3", amountPaise: 50000, callbackUrl: CB });
    const t0 = Date.now();
    await post("/sim/pay/att-3", { outcome: "success" });
    await waitFor(() => callbacks.length === 2);
    expect(callbacks[0]!.body).toBe(callbacks[1]!.body);
    expect(callbacks[1]!.at - t0).toBeGreaterThanOrEqual(380);
  });

  it("statusLies overrides what the status query reports", async () => {
    await post("/orders", { attemptId: "att-4", amountPaise: 50000, callbackUrl: CB });
    await post("/sim/pay/att-4", { outcome: "success" });
    await post("/sim/faults", { statusLies: "pending" });
    expect((await fetch(`${GW}/status/att-4`).then((r) => r.json()) as any).status).toBe("pending");
    await post("/sim/faults", { statusLies: null });
    expect((await fetch(`${GW}/status/att-4`).then((r) => r.json()) as any).status).toBe("success");
  });

  it("an unknown attempt reports pending", async () => {
    expect((await fetch(`${GW}/status/nope`).then((r) => r.json()) as any).status).toBe("pending");
  });

  it("refunds are idempotent on refundId", async () => {
    await post("/orders", { attemptId: "att-5", amountPaise: 50000, callbackUrl: CB });
    await post("/sim/pay/att-5", { outcome: "success" });
    const a = await post("/refunds", { refundId: "r-1", attemptId: "att-5", amountPaise: 50000 });
    const b = await post("/refunds", { refundId: "r-1", attemptId: "att-5", amountPaise: 50000 });
    expect(a.json.status).toBe("refunded");
    expect(b.json.status).toBe("refunded");
    const ledger = (await fetch(`${GW}/sim/ledger?attemptId=att-5`).then((r) => r.json())) as any;
    expect(ledger.refunds).toHaveLength(1);
  });

  it("down=true makes gateway endpoints return 503", async () => {
    await post("/sim/faults", { down: true });
    expect((await post("/orders", { attemptId: "x", amountPaise: 1, callbackUrl: CB })).status).toBe(503);
    expect((await fetch(`${GW}/status/x`)).status).toBe(503);
  });

  it("dropCallbacks charges but sends no callback", async () => {
    await post("/sim/faults", { dropCallbacks: true });
    await post("/orders", { attemptId: "att-6", amountPaise: 50000, callbackUrl: CB });
    await post("/sim/pay/att-6", { outcome: "success" });
    await new Promise((r) => setTimeout(r, 200));
    expect(callbacks).toHaveLength(0);
    expect((await fetch(`${GW}/status/att-6`).then((r) => r.json()) as any).status).toBe("success");
  });
});
