import express from "express";
import { z } from "zod";

/**
 * Messaging vendor simulator (SMS on 4102, WhatsApp on 4103). POST /send takes a message with an
 * idempotency id: the same id never becomes a second message. Over the rate it answers 429. It
 * drops a fraction of messages silently (accepted, never delivered, no receipt), and posts a
 * delivery receipt to the callback after a delay. The ledger is the test oracle for duplicates.
 */
export interface VendorFaults {
  /** Messages per second accepted; more → 429. */
  rate: number;
  /** Fraction accepted but silently never delivered. */
  dropRate: number;
  /** Receipt delay range in ms, [min, max]. */
  receiptDelayMs: [number, number];
  down: boolean;
}
interface Entry { id: string; to: string; text: string; requests: number; delivered: number; dropped: boolean }

const Send = z.object({ id: z.string().min(1).max(100), to: z.string().min(1).max(100), text: z.string().max(1000), callbackUrl: z.url() });

export function createVendorSim(defaults: VendorFaults, log: (msg: string, extra?: object) => void = () => {}) {
  let faults: VendorFaults = { ...defaults };
  const ledger = new Map<string, Entry>();
  // Token bucket holding at most one second of messages.
  let tokens = faults.rate, last = Date.now();

  const app = express();
  app.use(express.json());
  app.get("/health", (_req, res) => void res.json({ ok: true }));
  // Controls are never affected by `down`.
  app.post("/sim/faults", (req, res) => {
    faults = { ...faults, ...(req.body as Partial<VendorFaults>) };
    res.json(faults);
  });
  app.post("/sim/reset", (_req, res) => {
    faults = { ...defaults };
    ledger.clear();
    res.json({ ok: true });
  });
  /** `?to=a,b` filters by recipient. `delivered` per id is how often the phone got it (must be ≤ 1). */
  app.get("/sim/ledger", (req, res) => {
    const to = typeof req.query.to === "string" ? new Set(req.query.to.split(",")) : undefined;
    res.json({ messages: [...ledger.values()].filter((e) => !to || to.has(e.to)) });
  });

  app.post("/send", (req, res) => {
    if (faults.down) return void res.status(503).json({ error: "vendor unavailable" });
    const now = Date.now();
    tokens = Math.min(faults.rate, tokens + ((now - last) * faults.rate) / 1000);
    last = now;
    if (tokens < 1) return void res.status(429).json({ error: "rate limit exceeded" });
    tokens -= 1;
    const b = Send.parse(req.body);
    const seen = ledger.get(b.id);
    if (seen) {
      seen.requests++;
      return void res.status(202).json({ id: b.id, duplicate: true });
    }
    const e: Entry = { id: b.id, to: b.to, text: b.text, requests: 1, delivered: 0, dropped: Math.random() < faults.dropRate };
    ledger.set(b.id, e);
    res.status(202).json({ id: b.id });
    if (e.dropped) return;
    const [min, max] = faults.receiptDelayMs;
    setTimeout(() => {
      e.delivered++;
      fetch(b.callbackUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: b.id, status: "delivered" }) })
        .catch((err: unknown) => log("receipt callback failed", { id: b.id, err: String(err) }));
    }, min + Math.random() * Math.max(0, max - min));
  });
  return app;
}
