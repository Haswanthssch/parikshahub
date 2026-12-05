import { beforeEach, describe, expect, it } from "vitest";
import { signBody } from "@ph/shared";
import { apply, applicantWithFee, eventually, GW, gwFaults, gwLedger, gwReset, http, PAY, REG, sleep } from "./helpers.js";

const GATEWAY_SECRET = process.env.GATEWAY_SECRET ?? "dev-gateway-secret";
const pay = (id: string) => http("POST", `${PAY}/fees/${id}/pay`, {});
const fee = async (id: string) => (await http("GET", `${PAY}/fees/${id}`)).json;
const attempt = async (id: string) => (await http("GET", `${PAY}/payments/attempts/${id}`)).json;
function callback(body: object, secret = GATEWAY_SECRET) {
  const raw = JSON.stringify(body);
  return http("POST", `${PAY}/gateway/callback`, raw, { "content-type": "application/json", "x-gateway-signature": signBody(secret, raw) });
}

beforeEach(async () => { await gwReset(); });

describe("C1 payment: scenario 1 and callback safety", () => {
  it("scenario 1: gateway times out, then sends success twice (one late): charged once, paid once", async () => {
    const id = await applicantWithFee();
    await gwFaults({ createTimeoutMs: 4000, callbackCopies: 2, lateCopyDelayMs: 2000 });

    const first = await pay(id); // gateway create times out after 3s; not an error to the client
    expect(first.status).toBe(201);
    expect(first.json.status).toBe("initiated");
    const attemptId = first.json.attemptId as string;

    const retry = await pay(id); // applicant clicks "pay" again
    expect(retry.status).toBe(200);
    expect(retry.json.attemptId).toBe(attemptId);

    await http("POST", `${GW}/sim/pay/${attemptId}`, { outcome: "success" });
    await eventually(async () => (await fee(id)).status === "paid", 8000, "fee paid");
    await sleep(2800); // the late duplicate callback arrives
    expect(await gwLedger([attemptId])).toMatchObject({ charges: [expect.anything()], refunds: [] });
    expect((await attempt(attemptId)).status).toBe("succeeded");
    expect((await fee(id)).status).toBe("paid");
    await eventually(async () => (await http("GET", `${REG}/applications/${id}`)).json?.feeSettled === true, 8000, "registration sees fee settled");
  }, 30_000);

  it("pay on an already paid fee is refused", async () => {
    const id = await applicantWithFee();
    const { json } = await pay(id);
    await http("POST", `${GW}/sim/pay/${json.attemptId}`, { outcome: "success" });
    await eventually(async () => (await fee(id)).status === "paid");
    expect((await pay(id)).status).toBe(409);
  });

  it("a waived fee settles without payment and cannot be paid", async () => {
    const { json } = await apply({ feeWaiver: true });
    await eventually(async () => (await http("GET", `${REG}/applications/${json.id}`)).json?.feeSettled === true, 8000, "fee settled");
    expect((await pay(json.id)).status).toBe(409);
  });

  it("a callback with a bad signature is rejected and not applied", async () => {
    const id = await applicantWithFee();
    const { json } = await pay(id);
    const r = await callback({ attemptId: json.attemptId, gatewayTxnId: "t", status: "success", amountPaise: 50000 }, "wrong-secret");
    expect(r.status).toBe(401);
    expect((await fee(id)).status).toBe("awaiting_payment");
  });

  it("a callback for an unknown attempt is 404", async () => {
    const r = await callback({ attemptId: "00000000-0000-4000-8000-000000000000", gatewayTxnId: "t", status: "success", amountPaise: 50000 });
    expect(r.status).toBe(404);
  });

  it("a callback with the wrong amount is rejected and the fee stays unpaid", async () => {
    const id = await applicantWithFee();
    const { json } = await pay(id);
    const r = await callback({ attemptId: json.attemptId, gatewayTxnId: "t", status: "success", amountPaise: 100 });
    expect(r.status).toBe(422);
    expect((await fee(id)).status).toBe("awaiting_payment");
  });

  it("concurrent pay requests create one attempt", async () => {
    const id = await applicantWithFee();
    const rs = await Promise.all([pay(id), pay(id), pay(id), pay(id)]);
    expect(new Set(rs.map((r) => r.json.attemptId)).size).toBe(1);
  });
});
