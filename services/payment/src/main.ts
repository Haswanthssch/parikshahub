import { requireSelf, verifySignature, type RequestHandler } from "@ph/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { startConsumers } from "./consumers.js";
import { bootPayment } from "./deps.js";
import { applySignal, EXAM_FEE, OBJECTION, startPayment } from "./payments.js";
import { feeAccounts, paymentAttempts, refunds } from "./schema.js";

const { svc, deps } = await bootPayment("payment", 4002);
const { app, db, broker, clock, log } = svc;
const GATEWAY_SECRET = process.env.GATEWAY_SECRET;
if (!GATEWAY_SECRET) throw new Error("GATEWAY_SECRET must be set"); // no known default: forged callbacks would mark fees paid

await startConsumers(broker, db, clock);

const uuidParam = (v: unknown) => z.uuid().parse(v);

// The exam fee (per applicant) and objection fees (per objection id) share one payment flow.
// Exam fee ids are applicant ids, so candidates are held to their own. Objection fee ids are random
// objection ids (UUIDv4) known only to whoever filed it.
const pass: RequestHandler = (_req, _res, next) => next();
for (const [base, purpose, own] of [["/fees", EXAM_FEE, requireSelf("id")], ["/objection-fees", OBJECTION, pass]] as const) {
  app.get(`${base}/:id`, own, async (req, res) => {
    const [row] = await db.select().from(feeAccounts).where(and(eq(feeAccounts.applicantId, uuidParam(req.params.id)), eq(feeAccounts.purpose, purpose)));
    if (!row) return void res.status(404).json({ error: "not found" });
    res.json(row);
  });

  app.post(`${base}/:id/pay`, own, async (req, res) => {
    const { status, attempt } = await startPayment(deps, uuidParam(req.params.id), purpose);
    res.status(status).json({
      attemptId: attempt.id,
      status: attempt.status,
      amountPaise: attempt.amountPaise,
      // In the demo the "payment page" is the simulator's pay endpoint.
      payUrl: `/sim/pay/${attempt.id}`,
    });
  });
}

app.get("/payments/attempts/:attemptId", async (req, res) => {
  const id = uuidParam(req.params.attemptId);
  const [row] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, id));
  if (!row) return void res.status(404).json({ error: "not found" });
  const [refund] = await db.select().from(refunds).where(eq(refunds.attemptId, id));
  res.json({ ...row, refund: refund ?? null });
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
