import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { eventually, GW, gwFaults, gwLedger, gwReset, http, PAY, sleep } from "./helpers.js";

const SCORING = process.env.SCORING_URL ?? "http://localhost:4005";
const S = (p: string) => `${SCORING}${p}`;
const exam = `e2e-obj-${randomUUID().slice(0, 8)}`;
const key = Array.from({ length: 150 }, (_, i) => ({ accept: ["ABCD"[i % 4]!] }));
const file = (candidateId: string, question: number) =>
  http("POST", S("/objections"), { candidateId, exam, shift: 1, question, keyVersion: 1, claim: "option C is also correct" });
const objection = async (id: string) => (await http("GET", S(`/objections/${id}`))).json;
const attempt = async (id: string) => (await http("GET", `${PAY}/payments/attempts/${id}`)).json;
const decide = (question: number, upheld: boolean) =>
  http("POST", S("/admin/objections/decisions"), { exam, shift: 1, question, upheld, reason: upheld ? "key corrected" : "key stands" });

/** File (via scoring), wait for payment's fee account, pay ₹100 at the gateway sim. Returns the attempt id. */
async function payFor(objectionId: string) {
  await eventually(async () => (await http("GET", `${PAY}/objection-fees/${objectionId}`)).status === 200, 8000, "objection fee account");
  const p = await http("POST", `${PAY}/objection-fees/${objectionId}/pay`, {});
  expect(p.json).toMatchObject({ status: "initiated", amountPaise: 10_000 });
  await http("POST", `${GW}/sim/pay/${p.json.attemptId}`, { outcome: "success" });
  return p.json.attemptId as string;
}

afterAll(async () => { await gwReset(); });

describe("O1: answer key objections (scenario 9, invariant 1)", () => {
  it("₹100 per question, paid once despite duplicate callbacks; upheld refunded exactly once, rejected not", async () => {
    await gwReset();
    expect((await http("POST", S("/admin/keys"), { exam, shift: 1, answers: key, reason: "provisional" })).status).toBe(201);

    const a = await file("cand-a", 1); // will be upheld
    expect(a.status).toBe(201);
    const again = await file("cand-a", 1);
    expect(again.status).toBe(200);
    expect(again.json.id).toBe(a.json.id); // filing twice returns the same objection
    const b = (await file("cand-b", 2)).json; // will be rejected
    const late = (await file("cand-c", 1)).json; // paid only after question 1 is decided
    expect((await file("cand-d", 151)).status).toBe(400);

    await gwFaults({ callbackCopies: 2, lateCopyDelayMs: 1000 }); // every success callback arrives twice, one late
    const [attA, attB] = [await payFor(a.json.id), await payFor(b.id)];
    for (const id of [a.json.id, b.id]) await eventually(async () => (await objection(id)).status === "paid", 10_000, "objection paid");
    await sleep(1500); // the late duplicate callbacks land
    expect((await gwLedger([attA, attB])).charges).toHaveLength(2);

    const d1 = await decide(1, true);
    expect(d1.json).toMatchObject({ outcome: "upheld", decided: 1, awaitingPayment: 1 });
    expect((await decide(2, false)).json).toMatchObject({ outcome: "rejected", decided: 1 });
    expect((await decide(1, true)).json).toMatchObject({ decided: 0 }); // repeated decision: nothing new
    expect((await decide(1, false)).status).toBe(409); // money moved: a decision is not reversed
    expect((await file("cand-e", 1)).status).toBe(409); // a decided question takes no new objections

    await eventually(async () => (await attempt(attA)).refund?.status === "refunded", 20_000, "upheld objection refunded");
    expect((await objection(a.json.id)).status).toBe("upheld");
    expect((await objection(b.id)).status).toBe("rejected");

    // Paid after the decision: it takes question 1's decision at once and is refunded too.
    const attLate = await payFor(late.id);
    await eventually(async () => (await attempt(attLate)).refund?.status === "refunded", 20_000, "late-paid upheld objection refunded");
    expect((await objection(late.id)).status).toBe("upheld");

    await sleep(2000); // give any wrong second refund time to show up
    const ledger = await gwLedger([attA, attB, attLate]);
    expect(ledger.charges).toHaveLength(3);
    expect(ledger.refunds.map((r: { attemptId: string }) => r.attemptId).sort()).toEqual([attA, attLate].sort());
    expect((await attempt(attB)).refund).toBeNull();

    const list = (await http("GET", S(`/admin/objections?exam=${exam}&shift=1`))).json;
    expect(list.counts).toEqual({ upheld: 2, rejected: 1 });
  }, 90_000);
});
