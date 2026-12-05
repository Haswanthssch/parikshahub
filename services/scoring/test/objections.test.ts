import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLogger, fixedClock, scratchDb, type ObjectStore } from "@ph/shared";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { decideQuestion, fileObjection, nextStatus, onObjectionPaid, type ObjectionStatus, type Outcome } from "../src/objections.js";
import { publishKey } from "../src/scoring.js";

// A scratch copy of the scoring schema: never the live scoring DB (its relay would publish these test events).
const { db, pool } = await scratchDb("scoring_test", fileURLToPath(new URL("../drizzle", import.meta.url)));
afterAll(() => pool.end());
const d = { db, clock: fixedClock(new Date()), log: createLogger("test"), objects: {} as ObjectStore };
const key = Array.from({ length: 10 }, () => ({ accept: ["A" as const] }));
const upheldEvents = async (objectionId: string) => (await pool.query(
  `select count(*)::int n from outbox where routing_key = 'objection.upheld.v1' and envelope->'payload'->>'objectionId' = $1`, [objectionId])).rows[0].n as number;
const file = (exam: string, candidateId: string, question = 1, keyVersion = 1) =>
  fileObjection(d, { candidateId, exam, shift: 1, question, keyVersion, claim: "option B is also correct" });

describe("nextStatus (pure)", () => {
  it("a decision applies only to a paid objection; payment only to an unpaid one", () => {
    expect(nextStatus("awaiting_payment", false, "upheld")).toEqual({ status: "awaiting_payment", refund: false });
    expect(nextStatus("awaiting_payment", true)).toEqual({ status: "paid", refund: false });
    expect(nextStatus("awaiting_payment", true, "upheld")).toEqual({ status: "upheld", refund: true });
    expect(nextStatus("paid", false, "rejected")).toEqual({ status: "rejected", refund: false });
    expect(nextStatus("upheld", true, "upheld")).toEqual({ status: "upheld", refund: false });
  });

  it("property: whatever the order of payments and (repeated) decisions, a refund is asked once iff paid and upheld", () => {
    const step = fc.oneof(fc.constant({ pay: true }), fc.record({ decide: fc.constantFrom<Outcome>("upheld", "rejected") }));
    fc.assert(fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
      let status: ObjectionStatus = "awaiting_payment", decision: Outcome | undefined, refunds = 0, paid = false;
      for (const s of steps) {
        if ("decide" in s) decision ??= s.decide; // a question is decided once; a different later decision is refused
        else paid = true;
        const n = nextStatus(status, "pay" in s, decision);
        status = n.status;
        if (n.refund) refunds++;
      }
      expect(refunds).toBe(paid && decision === "upheld" ? 1 : 0);
      if (paid && decision) expect(status).toBe(decision);
    }), { numRuns: 2000 });
  });
});

describe("objections against the database", () => {
  it("filing twice returns the same objection; the window is key v1 while it is the latest", async () => {
    const exam = `obj-${randomUUID().slice(0, 8)}`;
    await expect(file(exam, "c1")).rejects.toMatchObject({ status: 404 });
    await publishKey(d, exam, 1, key, "provisional");
    const a = await file(exam, "c1");
    const b = await file(exam, "c1");
    expect([a.created, b.created]).toEqual([true, false]);
    expect(b.objection.id).toBe(a.objection.id);
    await expect(file(exam, "c2", 11)).rejects.toMatchObject({ status: 400 });
    await expect(file(exam, "c2", 1, 2)).rejects.toMatchObject({ status: 409 });
    await publishKey(d, exam, 1, key, "revised");
    await expect(file(exam, "c2", 2, 2)).rejects.toMatchObject({ status: 409 });
  });

  it("a decided question takes no new objections, and its decision cannot be changed", async () => {
    const exam = `obj-${randomUUID().slice(0, 8)}`;
    await publishKey(d, exam, 1, key, "provisional");
    await file(exam, "c1", 3);
    expect(await decideQuestion(d, { exam, shift: 1, question: 3, upheld: false, reason: "key is right" })).toMatchObject({ decided: 0, awaitingPayment: 1 });
    await expect(file(exam, "c2", 3)).rejects.toMatchObject({ status: 409 });
    await expect(decideQuestion(d, { exam, shift: 1, question: 3, upheld: true, reason: "changed mind" })).rejects.toMatchObject({ status: 409 });
  });

  it("property: any interleaving of payments (duplicated), decisions (repeated) and late payments upholds each paid objection once", async () => {
    const op = fc.oneof(
      fc.record({ pay: fc.integer({ min: 0, max: 2 }) }),
      fc.constant({ decide: true }),
    );
    await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 10 }), fc.boolean(), async (ops, upheld) => {
      const exam = `obj-${randomUUID().slice(0, 8)}`;
      await publishKey(d, exam, 1, key, "provisional");
      const ids = [];
      for (const c of ["c0", "c1", "c2"]) ids.push((await file(exam, c, 5)).objection.id);
      const decide = () => decideQuestion(d, { exam, shift: 1, question: 5, upheld, reason: "expert panel" });
      const pay = (i: number) => onObjectionPaid(d, { objectionId: ids[i]!, attemptId: randomUUID() });
      // Each op runs twice at once: a redelivered event or a double-clicked decision.
      for (const o of ops) await Promise.all("pay" in o ? [pay(o.pay), pay(o.pay)] : [decide(), decide()]);
      await decide(); // the experts decide in the end in every story
      const paid = new Set(ops.flatMap((o) => ("pay" in o ? [o.pay] : [])));
      const { rows } = await pool.query(`select id, status from objections where exam = $1`, [exam]);
      for (const [i, id] of ids.entries()) {
        const row = rows.find((r) => r.id === id);
        expect(row.status).toBe(paid.has(i) ? (upheld ? "upheld" : "rejected") : "awaiting_payment");
        expect(await upheldEvents(id)).toBe(paid.has(i) && upheld ? 1 : 0);
      }
    }), { numRuns: 25 });
  }, 120_000);
});
