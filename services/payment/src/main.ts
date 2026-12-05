import { fileURLToPath } from "node:url";
import { bootService, verifySignature } from "@ph/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { startConsumers } from "./consumers.js";
import { createGatewayClient } from "./gateway-client.js";
import { applySignal, startPayment, type Deps } from "./payments.js";
import { feeAccounts, paymentAttempts } from "./schema.js";

const svc = await bootService({
  name: "payment",
  database: "payment",
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  port: Number(process.env.PORT ?? 4002),
});
const { app, db, broker, clock, log } = svc;
const GATEWAY_SECRET = process.env.GATEWAY_SECRET ?? "dev-gateway-secret";
const deps: Deps = {
  db, clock, log,
  gateway: createGatewayClient(process.env.GATEWAY_URL ?? "http://localhost:4100"),
  callbackUrl: process.env.PAYMENT_CALLBACK_URL ?? "http://localhost:4002/gateway/callback",
};

await startConsumers(broker, db, clock);

const uuidParam = (v: unknown) => z.uuid().parse(v);

app.get("/fees/:applicantId", async (req, res) => {
  const [row] = await db.select().from(feeAccounts).where(eq(feeAccounts.applicantId, uuidParam(req.params.applicantId)));
  if (!row) return void res.status(404).json({ error: "not found" });
  res.json(row);
});

app.post("/fees/:applicantId/pay", async (req, res) => {
  const { status, attempt } = await startPayment(deps, uuidParam(req.params.applicantId));
  res.status(status).json({
    attemptId: attempt.id,
    status: attempt.status,
    amountPaise: attempt.amountPaise,
    // In the demo the "payment page" is the simulator's pay endpoint.
    payUrl: `/sim/pay/${attempt.id}`,
  });
});

app.get("/payments/attempts/:attemptId", async (req, res) => {
  const [row] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, uuidParam(req.params.attemptId)));
  if (!row) return void res.status(404).json({ error: "not found" });
  res.json(row);
});

const Callback = z.object({
  attemptId: z.uuid(),
  gatewayTxnId: z.string().nullable(),
  status: z.enum(["success", "failed", "pending"]),
  amountPaise: z.number().int(),
});

/** Gateway webhook. Signed with HMAC over the raw body; duplicates and late copies are safe. */
app.post("/gateway/callback", async (req, res) => {
  const raw = (req as { rawBody?: Buffer }).rawBody?.toString("utf8") ?? "";
  if (!verifySignature(GATEWAY_SECRET, raw, req.header("x-gateway-signature") ?? "")) {
    log.warn("gateway callback with bad signature rejected");
    return void res.status(401).json({ error: "bad signature" });
  }
  const cb = Callback.parse(req.body);
  const r = await applySignal(deps, cb.attemptId, { source: "callback", status: cb.status, amountPaise: cb.amountPaise, gatewayTxnId: cb.gatewayTxnId });
  if (r.code === 404) return void res.status(404).json({ error: "unknown attempt" });
  if (r.code === 422) return void res.status(422).json({ error: r.reason });
  res.json({ ok: true, status: r.status });
});

svc.listen();
