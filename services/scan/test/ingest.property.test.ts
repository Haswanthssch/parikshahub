import { createHash, randomUUID } from "node:crypto";
import { createDb, fixedClock, type ObjectStore } from "@ph/shared";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { declareBatch, receiveSheet } from "../src/ingest.js";

// Uses the scan database migrated by the running scan service.
const { db, pool } = createDb(`${process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433"}/scan`, 12);
afterAll(() => pool.end());

/** Object store that can fail a put after storing (crash between S3 and the DB commit). */
function store(): ObjectStore & { failNext: number } {
  const m = new Map<string, Buffer>();
  const s = {
    failNext: 0,
    async put(k: string, b: Buffer) { m.set(k, b); if (s.failNext > 0) { s.failNext--; throw new Error("crash after put"); } },
    async get(k: string) { return m.get(k); },
  };
  return s;
}

type Action = { kind: "upload" | "tampered" | "crash"; sheet: number; parallel: number };

describe("invariant 4 under random action sequences", () => {
  it("whatever the order, duplication, concurrency, tampering or crashes, each sheet is held once and announced once", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 8 }),
      fc.array(fc.record({ kind: fc.constantFrom<Action["kind"]>("upload", "upload", "tampered", "crash"), sheet: fc.nat(7), parallel: fc.integer({ min: 1, max: 3 }) }), { minLength: 1, maxLength: 25 }),
      async (n, actions) => {
        const batchId = `p-${randomUUID()}`;
        const sheets = Array.from({ length: n }, (_, i) => {
          const bytes = Buffer.from(`sheet ${batchId} ${i}`);
          return { sheetId: `${batchId}.${i}`, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
        });
        const objects = store();
        const d = { db, clock: fixedClock(new Date()), objects };
        await declareBatch(d, batchId, "hub-p", 1, sheets.map(({ sheetId, sha256 }) => ({ sheetId, sha256 })));
        const okUploads = new Set<string>();
        for (const a of actions) {
          const s = sheets[a.sheet % n]!;
          if (a.kind === "crash") objects.failNext = 1;
          const body = a.kind === "tampered" ? Buffer.concat([s.bytes, Buffer.from("x")]) : s.bytes;
          const results = await Promise.allSettled(Array.from({ length: a.parallel }, () => receiveSheet(d, batchId, s.sheetId, body, a.kind === "tampered" ? undefined : s.sha256)));
          if (a.kind !== "tampered" && results.some((r) => r.status === "fulfilled")) okUploads.add(s.sheetId);
          if (a.kind === "tampered") expect(results.every((r) => r.status === "rejected")).toBe(true);
        }
        const held = (await pool.query(`select sheet_id, sha256 from sheets where batch_id = $1`, [batchId])).rows;
        const announced = (await pool.query(`select envelope->'payload'->>'sheetId' as id, count(*)::int as n from outbox
          where routing_key = 'sheet.received.v1' and envelope->'payload'->>'batchId' = $1 group by 1`, [batchId])).rows;
        expect(new Set(held.map((r) => r.sheet_id))).toEqual(okUploads);           // nothing lost, nothing invented
        for (const r of held) expect(r.sha256).toBe(sheets.find((s) => s.sheetId === r.sheet_id)!.sha256); // never overwritten
        expect(announced.map((r) => r.id).sort()).toEqual([...okUploads].sort());  // every held sheet announced
        expect(announced.every((r) => r.n === 1)).toBe(true);                        // ... exactly once
      },
    ), { numRuns: 60 });
  }, 180_000);
});
