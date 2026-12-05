import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decide, type AttemptStatus, type Signal } from "../src/decide.js";

const A = (status: AttemptStatus) => ({ status, amountPaise: 50000 });
const S = (source: Signal["source"], status: Signal["status"], amountPaise = 50000): Signal => ({ source, status, amountPaise });

describe("decide (table)", () => {
  it("rejects an amount mismatch", () => {
    expect(decide(A("initiated"), false, S("callback", "success", 100))).toEqual({ reject: expect.stringMatching(/amount/) });
  });
  it("first success marks the fee paid", () => {
    expect(decide(A("initiated"), false, S("callback", "success"))).toEqual({ next: "succeeded", effects: ["mark_fee_paid"] });
  });
  it("success after a status-confirmed failure still counts (success is final)", () => {
    expect(decide(A("failed"), false, S("callback", "success"))).toEqual({ next: "succeeded", effects: ["mark_fee_paid"] });
  });
  it("success when another attempt already paid requests a refund", () => {
    expect(decide(A("initiated"), true, S("status", "success"))).toEqual({ next: "duplicate_refunding", effects: ["request_refund"] });
  });
  it("a repeated success is a no-op", () => {
    expect(decide(A("succeeded"), false, S("callback", "success"))).toEqual({ next: "succeeded", effects: [] });
    expect(decide(A("duplicate_refunding"), true, S("callback", "success"))).toEqual({ next: "duplicate_refunding", effects: [] });
  });
  it("failure from the status query fails an initiated attempt", () => {
    expect(decide(A("initiated"), false, S("status", "failed"))).toEqual({ next: "failed", effects: [] });
  });
  it("failure from a callback alone is not trusted", () => {
    expect(decide(A("initiated"), false, S("callback", "failed"))).toEqual({ next: "initiated", effects: [] });
  });
  it("failure never overrides a success", () => {
    expect(decide(A("succeeded"), false, S("status", "failed"))).toEqual({ next: "succeeded", effects: [] });
  });
  it("pending is a no-op", () => {
    expect(decide(A("initiated"), false, S("status", "pending"))).toEqual({ next: "initiated", effects: [] });
  });
});

/**
 * Property: model of the real system. The gateway may drop or duplicate callbacks and its status
 * query may lie; the reconciler only re-checks "initiated" attempts (status query) and unvoided
 * "failed" attempts (void at the gateway, whose answer is authoritative); a new attempt is only
 * created once earlier failed attempts are voided. Invariant 1: at most one attempt is paid, and once
 * the reconciler has run, every charge is either the paid attempt or refunded.
 */
describe("decide (property: invariant 1, fee half)", () => {
  type Truth = "pending" | "success" | "failed" | "cancelled";
  type Att = { status: AttemptStatus; amountPaise: number; gateway: Truth; closed: boolean };
  type Act =
    | { k: "newAttempt" }
    | { k: "charge"; i: number }
    | { k: "decline"; i: number }
    | { k: "callback"; i: number }
    | { k: "status"; i: number; lie: "pending" | "failed" | null }
    | { k: "void"; i: number };
  const act: fc.Arbitrary<Act> = fc.oneof(
    fc.constant({ k: "newAttempt" as const }),
    fc.record({ k: fc.constant("charge" as const), i: fc.nat(3) }),
    fc.record({ k: fc.constant("decline" as const), i: fc.nat(3) }),
    fc.record({ k: fc.constant("callback" as const), i: fc.nat(3) }),
    fc.record({ k: fc.constant("status" as const), i: fc.nat(3), lie: fc.constantFrom("pending" as const, "failed" as const, null) }),
    fc.record({ k: fc.constant("void" as const), i: fc.nat(3) }),
  );

  it("holds for random signal sequences", () => {
    fc.assert(
      fc.property(fc.array(act, { maxLength: 40 }), (acts) => {
        const attempts: Att[] = [];
        let feePaid = 0;
        let refunds = 0;
        const apply = (i: number, s: Signal) => {
          const a = attempts[i]!;
          const other = attempts.some((x, j) => j !== i && x.status === "succeeded");
          const d = decide(a, other, s);
          if ("reject" in d) return;
          a.status = d.next;
          if (d.effects.includes("mark_fee_paid")) feePaid++;
          if (d.effects.includes("request_refund")) refunds++;
        };
        const truthAsStatus = (t: Truth) => (t === "cancelled" ? "failed" : t) as Signal["status"];
        // closeAtGateway: void the order; "success" if it was already charged.
        const voidAtGateway = (i: number) => {
          const a = attempts[i]!;
          if (a.gateway === "success") apply(i, S("status", "success"));
          else { a.gateway = "cancelled"; a.closed = true; }
        };
        for (const x of acts) {
          if (x.k === "newAttempt") {
            if (feePaid) continue; // fee no longer awaiting payment → 409
            if (attempts.some((a) => a.status === "initiated")) continue; // reuse the open attempt
            attempts.forEach((a, i) => { if (a.status === "failed" && !a.closed) voidAtGateway(i); });
            if (feePaid) continue; // an earlier attempt turned out to be paid
            attempts.push({ status: "initiated", amountPaise: 50000, gateway: "pending", closed: false });
            continue;
          }
          const a = attempts[x.i];
          if (!a) continue;
          if (x.k === "charge" && a.gateway === "pending") a.gateway = "success";
          else if (x.k === "decline" && a.gateway === "pending") a.gateway = "failed";
          else if (x.k === "callback" && (a.gateway === "success" || a.gateway === "failed")) apply(x.i, S("callback", a.gateway));
          else if (x.k === "status" && a.status === "initiated") apply(x.i, S("status", x.lie ?? truthAsStatus(a.gateway)));
          else if (x.k === "void" && a.status === "failed" && !a.closed) voidAtGateway(x.i);
        }
        expect(attempts.filter((a) => a.status === "succeeded").length).toBeLessThanOrEqual(1);
        expect(feePaid).toBeLessThanOrEqual(1);
        // The reconciler eventually runs with an honest gateway, on exactly what it selects.
        for (let round = 0; round < 3; round++) {
          attempts.forEach((a, i) => {
            if (a.status === "initiated") apply(i, S("status", truthAsStatus(a.gateway)));
            else if (a.status === "failed" && !a.closed) voidAtGateway(i);
          });
        }
        const charged = attempts.filter((a) => a.gateway === "success").length;
        for (const a of attempts) if (a.gateway === "success") expect(["succeeded", "duplicate_refunding"]).toContain(a.status);
        expect(charged - refunds).toBe(charged > 0 ? 1 : 0);
        expect(feePaid).toBe(charged > 0 ? 1 : 0);
      }),
      { numRuns: 3000 },
    );
  });
});
