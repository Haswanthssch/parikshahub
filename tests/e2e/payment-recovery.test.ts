import { beforeEach, describe, expect, it } from "vitest";
import { applicantWithFee, eventually, GW, gwFaults, gwLedger, gwReset, http, PAY, sleep } from "./helpers.js";

const pay = (id: string) => http("POST", `${PAY}/fees/${id}/pay`, {});
const fee = async (id: string) => (await http("GET", `${PAY}/fees/${id}`)).json;
const attempt = async (id: string) => (await http("GET", `${PAY}/payments/attempts/${id}`)).json;
const gatewayPay = (attemptId: string, outcome = "success") => http("POST", `${GW}/sim/pay/${attemptId}`, { outcome });

beforeEach(async () => { await gwReset(); });

describe("C1 payment recovery: reconciler and refund worker", () => {
  it("a dropped callback is recovered by the reconciler's status query", async () => {
    const id = await applicantWithFee();
    await gwFaults({ dropCallbacks: true });
    const { json } = await pay(id);
    await gatewayPay(json.attemptId);
    await eventually(async () => (await fee(id)).status === "paid", 15000, "reconciler marks paid");
    expect((await gwLedger([json.attemptId])).charges).toHaveLength(1);
  }, 20_000);

  it("a status query that keeps saying pending leaves the attempt open until the truth arrives", async () => {
    const id = await applicantWithFee();
    await gwFaults({ dropCallbacks: true });
    const { json } = await pay(id);
    await gatewayPay(json.attemptId);
    await gwFaults({ statusLies: "pending" });
    await sleep(5000);
    expect((await attempt(json.attemptId)).status).toBe("initiated");
    await gwFaults({ statusLies: null });
    await eventually(async () => (await fee(id)).status === "paid", 15000, "paid after truth");
  }, 30_000);

  it("a charge the gateway first reported as failed is refunded exactly once when a second attempt was paid", async () => {
    const id = await applicantWithFee();
    // cancelLies: the gateway says it voided A but A stays payable, so a duplicate charge is still possible.
    await gwFaults({ dropCallbacks: true, statusLies: "failed", cancelLies: true });
    const a = (await pay(id)).json.attemptId as string;
    await eventually(async () => (await attempt(a)).status === "failed", 15000, "A marked failed by reconciler");

    await gwFaults({ dropCallbacks: false, statusLies: null });
    const b = (await pay(id)).json.attemptId as string;
    expect(b).not.toBe(a);
    await gatewayPay(b);
    await eventually(async () => (await fee(id)).status === "paid", 15000, "B paid");

    await gatewayPay(a); // the "failed" attempt was in fact charged
    await eventually(async () => (await attempt(a)).refund?.status === "refunded", 20000, "A refunded");
    const ledger = await gwLedger([a, b]);
    expect(ledger.charges).toHaveLength(2);
    expect(ledger.refunds).toHaveLength(1);
    expect(ledger.refunds[0].attemptId).toBe(a);
    expect((await attempt(a)).status).toBe("duplicate_refunding");
    expect((await attempt(b)).status).toBe("succeeded");
  }, 60_000);

  it("a refund call that times out after the gateway processed it is retried without refunding twice", async () => {
    const id = await applicantWithFee();
    // cancelLies: the gateway says it voided A but A stays payable, so a duplicate charge is still possible.
    await gwFaults({ dropCallbacks: true, statusLies: "failed", cancelLies: true });
    const a = (await pay(id)).json.attemptId as string;
    await eventually(async () => (await attempt(a)).status === "failed", 15000, "A failed");
    await gwFaults({ dropCallbacks: false, statusLies: null, refundTimeoutMs: 8000 });
    const b = (await pay(id)).json.attemptId as string;
    await gatewayPay(b);
    await eventually(async () => (await fee(id)).status === "paid", 15000, "B paid");
    await gatewayPay(a);
    // The gateway records the refund, but its reply is slower than the worker's 5s timeout.
    await eventually(async () => (await gwLedger([a])).refunds.length === 1, 15000, "gateway recorded refund");
    await sleep(6000);
    expect((await attempt(a)).refund?.status).toBe("requested");
    await gwFaults({ refundTimeoutMs: 0 });
    await eventually(async () => (await attempt(a)).refund?.status === "refunded", 40000, "refund completed on retry");
    expect((await gwLedger([a])).refunds).toHaveLength(1);
  }, 90_000);

  it("the reconciler survives the gateway being down", async () => {
    const id = await applicantWithFee();
    await gwFaults({ dropCallbacks: true });
    const { json } = await pay(id);
    await gatewayPay(json.attemptId);
    await gwFaults({ down: true });
    await sleep(4000);
    expect((await fee(id)).status).toBe("awaiting_payment");
    await gwFaults({ down: false });
    await eventually(async () => (await fee(id)).status === "paid", 15000, "paid after gateway back");
  }, 30_000);
});
