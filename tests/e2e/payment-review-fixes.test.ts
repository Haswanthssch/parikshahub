import { beforeEach, describe, expect, it } from "vitest";
import { applicantWithFee, eventually, GW, gwFaults, gwLedger, gwReset, http, PAY, sleep } from "./helpers.js";

const MGMT = process.env.RABBIT_MGMT_URL ?? "http://localhost:15672";
const pay = (id: string) => http("POST", `${PAY}/fees/${id}/pay`, {});
const fee = async (id: string) => (await http("GET", `${PAY}/fees/${id}`)).json;
const attempt = async (id: string) => (await http("GET", `${PAY}/payments/attempts/${id}`)).json;
const gatewayPay = (attemptId: string) => http("POST", `${GW}/sim/pay/${attemptId}`, { outcome: "success" });
const purge = (q: string) =>
  fetch(`${MGMT}/api/queues/%2F/${encodeURIComponent(q)}/contents`, {
    method: "DELETE",
    headers: { authorization: `Basic ${Buffer.from("ph:ph").toString("base64")}` },
  });

beforeEach(async () => { await gwReset(); });

describe("C1 review fixes", () => {
  it("C1: a charge hidden behind a lying 'failed' status is found even if the candidate never retries", async () => {
    const id = await applicantWithFee();
    await gwFaults({ dropCallbacks: true, statusLies: "failed" });
    const a = (await pay(id)).json.attemptId as string;
    await gatewayPay(a); // real charge, callback lost
    await eventually(async () => (await attempt(a)).status === "failed", 15000, "A marked failed");
    await gwFaults({ dropCallbacks: true, statusLies: null });
    await eventually(async () => (await fee(id)).status === "paid", 15000, "fee paid after re-check");
    expect((await gwLedger([a])).refunds).toHaveLength(0);
  }, 40_000);

  it("I1: after a 'failed' attempt the old order is cancelled before a new one exists, so it cannot be charged later", async () => {
    const id = await applicantWithFee();
    await gwFaults({ dropCallbacks: true, statusLies: "failed" });
    const a = (await pay(id)).json.attemptId as string;
    await eventually(async () => (await attempt(a)).status === "failed", 15000, "A marked failed");
    await gwFaults({ dropCallbacks: false, statusLies: null });
    const b = (await pay(id)).json.attemptId as string;
    expect(b).not.toBe(a);
    expect((await gatewayPay(a)).status).toBe(409); // old payment page no longer works
    await gatewayPay(b);
    await eventually(async () => (await fee(id)).status === "paid", 15000, "B paid");
    expect((await gwLedger([a, b])).charges).toHaveLength(1);
  }, 40_000);

  it("I2: a refund whose message was lost is re-sent by the sweeper and completed exactly once", async () => {
    const id = await applicantWithFee();
    // cancelLies: the gateway claims A is cancelled but still accepts a payment on it.
    await gwFaults({ dropCallbacks: true, statusLies: "failed", cancelLies: true });
    const a = (await pay(id)).json.attemptId as string;
    await eventually(async () => (await attempt(a)).status === "failed", 15000, "A failed");
    await gwFaults({ dropCallbacks: false, statusLies: null });
    const b = (await pay(id)).json.attemptId as string;
    await gatewayPay(b);
    await eventually(async () => (await fee(id)).status === "paid", 15000, "B paid");

    await gwFaults({ down: true }); // refund calls fail and wait in retry queues
    await gatewayPay(a); // /sim endpoints still work while "down"; the callback for A arrives
    await eventually(async () => (await attempt(a)).refund?.status === "requested", 15000, "refund requested");
    await sleep(1500);
    for (const q of ["payment.refund-worker", "payment.refund-worker.retry.1000", "payment.refund-worker.retry.5000",
      "payment.refund-worker.retry.30000", "payment.refund-worker.retry.120000", "payment.refund-worker.dlq"]) await purge(q);
    await gwFaults({ down: false });
    await eventually(async () => (await attempt(a)).refund?.status === "refunded", 40000, "refund completed after sweep");
    expect((await gwLedger([a])).refunds).toHaveLength(1);
  }, 90_000);
});
