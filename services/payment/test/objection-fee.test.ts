import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLogger, fixedClock, scratchDb } from "@ph/shared";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import type { GatewayClient } from "../src/gateway-client.js";
import { applySignal, OBJECTION, OBJECTION_FEE_PAISE, refundUpheldObjection, startPayment } from "../src/payments.js";
import { feeAccounts, refunds } from "../src/schema.js";

// A scratch copy of the payment schema: never the live payment DB (its workers would act on these rows).
const { db, pool } = await scratchDb("payment_test", fileURLToPath(new URL("../drizzle", import.meta.url)));
afterAll(() => pool.end());
const gateway = { createOrder: async () => ({ gatewayOrderId: "o" }) } as unknown as GatewayClient;
const d = { db, clock: fixedClock(new Date()), log: createLogger("test"), gateway, callbackUrl: "http://x" };
const events = async (aggregateId: string, routingKey: string) =>
  (await pool.query(`select envelope from outbox where routing_key = $1 and envelope->>'aggregateId' = $2`, [routingKey, aggregateId])).rows.map((r) => r.envelope);

describe("objection fee: same payment flow, refunded exactly once when upheld", () => {
  it("pays once despite a duplicate callback, settles the objection (not an exam fee), and refunds once", async () => {
    const objectionId = randomUUID();
    await db.insert(feeAccounts).values({ applicantId: objectionId, purpose: OBJECTION, amountPaise: OBJECTION_FEE_PAISE, status: "awaiting_payment", traceId: "t" });
    await expect(startPayment(d, objectionId)).rejects.toMatchObject({ status: 404 }); // not payable as an exam fee
    await expect(db.transaction((tx) => refundUpheldObjection(tx, d.clock, objectionId))).rejects.toThrow(/no successful payment/);

    const { attempt } = await startPayment(d, objectionId, OBJECTION);
    expect(attempt).toMatchObject({ purpose: OBJECTION, amountPaise: 10_000 });
    const success = { source: "callback" as const, status: "success" as const, amountPaise: 10_000, gatewayTxnId: "txn" };
    await Promise.all([applySignal(d, attempt.id, success), applySignal(d, attempt.id, success)]);
    expect(await events(objectionId, "objection-fee.settled.v1")).toHaveLength(1);
    expect(await events(objectionId, "fee.settled.v1")).toHaveLength(0);
    await expect(startPayment(d, objectionId, OBJECTION)).rejects.toMatchObject({ status: 409 });

    // objection.upheld delivered twice at once, then once more: one refund, one request.
    const refundOnce = () => db.transaction((tx) => refundUpheldObjection(tx, d.clock, objectionId));
    await Promise.all([refundOnce(), refundOnce()]);
    await refundOnce();
    const rows = await db.select().from(refunds).where(eq(refunds.attemptId, attempt.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "objection_upheld", amountPaise: 10_000, status: "requested" });
    const req = await events(objectionId, "payment.refund-requested.v1");
    expect(req).toHaveLength(1);
    expect(req[0].payload).toMatchObject({ attemptId: attempt.id, reason: "objection_upheld", amountPaise: 10_000 });
  });
});

