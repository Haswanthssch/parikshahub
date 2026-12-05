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
 * Property: whatever order the gateway's signals arrive in, duplicated, dropped or lying,
 * at most one attempt is ever `succeeded`, and once the gateway's truth is finally observed
 * every charged attempt is either the one paid attempt or being refunded.
 */
describe("decide (property: invariant 1, fee half)", () => {
  type Act =
    | { k: "newAttempt" }
    | { k: "charge"; i: number }
    | { k: "decline"; i: number }
    | { k: "callback"; i: number }
    | { k: "status"; i: number; lie: "pending" | "failed" | null };
  const act: fc.Arbitrary<Act> = fc.oneof(
    fc.constant({ k: "newAttempt" as const }),
    fc.record({ k: fc.constant("charge" as const), i: fc.nat(3) }),
    fc.record({ k: fc.constant("decline" as const), i: fc.nat(3) }),
    fc.record({ k: fc.constant("callback" as const), i: fc.nat(3) }),
    fc.record({ k: fc.constant("status" as const), i: fc.nat(3), lie: fc.constantFrom("pending" as const, "failed" as const, null) }),
  );

  it("holds for random signal sequences", () => {
    fc.assert(
      fc.property(fc.array(act, { maxLength: 40 }), (acts) => {
        const attempts: { status: AttemptStatus; amountPaise: number; gateway: "pending" | "success" | "failed" }[] = [];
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
        for (const x of acts) {
          if (x.k === "newAttempt") {
            // DB partial unique index: no new attempt while one is initiated or succeeded.
            if (!attempts.some((a) => a.status === "initiated" || a.status === "succeeded")) {
              attempts.push({ status: "initiated", amountPaise: 50000, gateway: "pending" });
            }
            continue;
          }
          const a = attempts[x.i];
          if (!a) continue;
          if (x.k === "charge" && a.gateway === "pending") a.gateway = "success";
          else if (x.k === "decline" && a.gateway === "pending") a.gateway = "failed";
          else if (x.k === "callback" && a.gateway !== "pending") apply(x.i, S("callback", a.gateway));
          else if (x.k === "status") apply(x.i, S("status", x.lie ?? a.gateway));
        }
        expect(attempts.filter((a) => a.status === "succeeded").length).toBeLessThanOrEqual(1);
        expect(feePaid).toBeLessThanOrEqual(1);
        // Reconciler eventually sees the truth for every attempt.
        attempts.forEach((a, i) => apply(i, S("status", a.gateway)));
        const charged = attempts.filter((a) => a.gateway === "success").length;
        for (const a of attempts) if (a.gateway === "success") expect(["succeeded", "duplicate_refunding"]).toContain(a.status);
        expect(charged - refunds).toBe(charged > 0 ? 1 : 0);
        expect(feePaid).toBe(charged > 0 ? 1 : 0);
      }),
      { numRuns: 2000 },
    );
  });
});
