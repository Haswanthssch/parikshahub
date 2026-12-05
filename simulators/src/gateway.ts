import { randomUUID } from "node:crypto";
import { signBody } from "@ph/shared";
import express from "express";
import { z } from "zod";

/**
 * Fake payment gateway. Behaves like a real one on the happy path and can be told to misbehave
 * in the ways Finance described: time out, send callbacks twice or late, drop them, or have its
 * status query disagree with its callback. Keeps a ledger of real money movements as the test oracle.
 */
export interface Faults {
  createTimeoutMs: number;
  callbackCopies: number;
  lateCopyDelayMs: number;
  dropCallbacks: boolean;
  statusLies: "pending" | "failed" | null;
  refundTimeoutMs: number;
  /** Cancel reports "cancelled" but leaves the order payable (an unreliable gateway). */
  cancelLies: boolean;
  down: boolean;
}
const DEFAULT_FAULTS: Faults = {
  createTimeoutMs: 0, callbackCopies: 1, lateCopyDelayMs: 0, dropCallbacks: false,
  statusLies: null, refundTimeoutMs: 0, cancelLies: false, down: false,
};

interface Order { attemptId: string; gatewayOrderId: string; amountPaise: number; callbackUrl: string; status: "pending" | "success" | "failed" | "cancelled"; gatewayTxnId?: string }
interface Charge { attemptId: string; gatewayTxnId: string; amountPaise: number; at: string }
interface Refund { refundId: string; attemptId: string; amountPaise: number; at: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createGatewaySim(o: { secret: string; log?: (msg: string, extra?: object) => void }) {
  const log = o.log ?? (() => {});
  let faults: Faults = { ...DEFAULT_FAULTS };
  const orders = new Map<string, Order>();
  const charges: Charge[] = [];
  const refunds = new Map<string, Refund>();

  const app = express();
  app.use(express.json());

  // Fault-injection / oracle endpoints are never affected by `down`.
  app.post("/sim/faults", (req, res) => {
    faults = { ...faults, ...(req.body as Partial<Faults>) };
    res.json(faults);
  });
  app.post("/sim/reset", (_req, res) => {
    faults = { ...DEFAULT_FAULTS };
    orders.clear(); charges.length = 0; refunds.clear();
    res.json({ ok: true });
  });
  app.get("/sim/ledger", (req, res) => {
    const id = req.query.attemptId as string | undefined;
    res.json({
      charges: charges.filter((c) => !id || c.attemptId === id),
      refunds: [...refunds.values()].filter((r) => !id || r.attemptId === id),
    });
  });
  app.post("/sim/pay/:attemptId", (req, res) => {
    const order = orders.get(req.params.attemptId);
    if (!order) return void res.status(404).json({ error: "no such order" });
    const outcome = z.enum(["success", "failure"]).parse(req.body?.outcome);
    if (order.status !== "pending") return void res.status(409).json({ error: `order already ${order.status}` });
    order.status = outcome === "success" ? "success" : "failed";
    if (order.status === "success") {
      order.gatewayTxnId = `txn_${randomUUID()}`;
      charges.push({ attemptId: order.attemptId, gatewayTxnId: order.gatewayTxnId, amountPaise: order.amountPaise, at: new Date().toISOString() });
    }
    void sendCallbacks(order);
    res.json({ attemptId: order.attemptId, status: order.status });
  });
  app.get("/health", (_req, res) => res.json({ ok: true }));

  app.use((_req, res, next) => (faults.down ? void res.status(503).json({ error: "gateway unavailable" }) : next()));

  app.post("/orders", async (req, res) => {
    const b = z.object({ attemptId: z.string().min(1), amountPaise: z.number().int().positive(), callbackUrl: z.url() }).parse(req.body);
    let order = orders.get(b.attemptId);
    if (!order) {
      order = { ...b, gatewayOrderId: `order_${randomUUID()}`, status: "pending" };
      orders.set(b.attemptId, order);
    }
    if (faults.createTimeoutMs) await sleep(faults.createTimeoutMs);
    res.json({ gatewayOrderId: order.gatewayOrderId });
  });

  app.get("/status/:attemptId", (req, res) => {
    const order = orders.get(req.params.attemptId);
    const truth = order?.status === "cancelled" ? "failed" : order?.status;
    const status = faults.statusLies ?? truth ?? "pending";
    res.json({ attemptId: req.params.attemptId, status, gatewayTxnId: status === "success" ? order?.gatewayTxnId : undefined, amountPaise: order?.amountPaise });
  });

  /**
   * Void an order. Authoritative answer: "cancelled" (can never be charged now) or "success"
   * (it was already charged). Real gateways expose this as cancel/void of an authorisation.
   */
  app.post("/orders/:attemptId/cancel", (req, res) => {
    const order = orders.get(req.params.attemptId);
    if (!order) return void res.json({ attemptId: req.params.attemptId, status: "cancelled" });
    if (order.status === "success") {
      return void res.json({ attemptId: order.attemptId, status: "success", gatewayTxnId: order.gatewayTxnId, amountPaise: order.amountPaise });
    }
    if (!faults.cancelLies) order.status = "cancelled";
    res.json({ attemptId: order.attemptId, status: "cancelled" });
  });

  app.post("/refunds", async (req, res) => {
    const b = z.object({ refundId: z.string().min(1), attemptId: z.string().min(1), amountPaise: z.number().int().positive() }).parse(req.body);
    // Record first, then (maybe) stall: a client that times out has still been refunded,
    // exactly like a real gateway that processed the request but whose reply was lost.
    if (!refunds.has(b.refundId)) refunds.set(b.refundId, { ...b, at: new Date().toISOString() });
    if (faults.refundTimeoutMs) await sleep(faults.refundTimeoutMs);
    res.json({ refundId: b.refundId, status: "refunded" });
  });

  async function sendCallbacks(order: Order) {
    if (faults.dropCallbacks) return log("callback dropped", { attemptId: order.attemptId });
    const body = JSON.stringify({ attemptId: order.attemptId, gatewayTxnId: order.gatewayTxnId ?? null, status: order.status, amountPaise: order.amountPaise });
    const headers = { "content-type": "application/json", "x-gateway-signature": signBody(o.secret, body) };
    const copies = Math.max(1, faults.callbackCopies);
    const lateDelay = faults.lateCopyDelayMs;
    for (let i = 0; i < copies; i++) {
      if (i === copies - 1 && i > 0 && lateDelay) await sleep(lateDelay);
      try {
        const r = await fetch(order.callbackUrl, { method: "POST", headers, body });
        log("callback sent", { attemptId: order.attemptId, copy: i + 1, status: r.status });
      } catch (err) {
        log("callback failed", { attemptId: order.attemptId, copy: i + 1, err: String(err) });
      }
    }
  }

  return { app };
}
