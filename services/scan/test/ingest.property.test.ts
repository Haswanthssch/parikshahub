import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { fixedClock, scratchDb, type ObjectStore } from "@ph/shared";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { batchStatus, declareBatch, receiveSheet } from "../src/ingest.js";

// A scratch copy of the scan schema: never the live scan DB (its relay would publish these test events).
const { db, pool } = await scratchDb("scan_test", fileURLToPath(new URL("../drizzle", import.meta.url)), 12);
afterAll(() => pool.end());
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Object store whose puts can be made to fail after storing (a crash between S3 and the DB commit). */
function store(): ObjectStore & { failing: boolean; m: Map<string, Buffer> } {
  const m = new Map<string, Buffer>();
  const s = {
    failing: false, m,
    async put(k: string, b: Buffer) { m.set(k, b); if (s.failing) throw new Error("crash after put"); },
    async get(k: string) { return m.get(k); },
  };
  return s;
}

type Action = { kind: "upload" | "tampered" | "crash" | "race"; batch: 0 | 1; sheet: number; parallel: number };

describe("invariant 4 under random action sequences", () => {
  it("whatever the order, duplication, concurrency, tampering, crashes or a second batch claiming the same ids with other bytes: each sheet is held once, with the bytes its hash says, announced once", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 6 }),
      fc.array(fc.record({
        kind: fc.constantFrom<Action["kind"]>("upload", "upload", "tampered", "crash", "race"),
        batch: fc.constantFrom<0 | 1>(0, 1), sheet: fc.nat(5), parallel: fc.integer({ min: 1, max: 3 }),
      }), { minLength: 1, maxLength: 25 }),
      async (n, actions) => {
        const run = randomUUID();
        // Batch 1 is a rescan / another hub reusing the same sheet ids with different bytes.
        const batchIds = [`p-${run}-a`, `p-${run}-b`];
        const sheets = [0, 1].map((bi) => Array.from({ length: n }, (_, i) => {
          const bytes = Buffer.from(`sheet ${run} ${i} scan ${bi}`);
          return { sheetId: `${run}.${i}`, bytes, sha256: sha(bytes) };
        }));
        const objects = store();
        const d = { db, clock: fixedClock(new Date()), objects };
        for (const bi of [0, 1]) await declareBatch(d, batchIds[bi]!, `hub-${bi}`, 1, sheets[bi]!.map(({ sheetId, sha256 }) => ({ sheetId, sha256 })));
        const okBy = new Map<string, Set<string>>(); // sheetId -> hashes for which an upload was accepted
        for (const a of actions) {
          if (a.kind === "race") {
            // Both batches upload their own bytes for the same sheet id at the same moment.
            const both = [0, 1].map((bi) => sheets[bi]![a.sheet % n]!);
            const rs = await Promise.allSettled(both.flatMap((s, bi) => Array.from({ length: a.parallel }, () => receiveSheet(d, batchIds[bi]!, s.sheetId, s.bytes, s.sha256))));
            rs.forEach((r, i) => { if (r.status === "fulfilled") { const s = both[Math.floor(i / a.parallel)]!; okBy.set(s.sheetId, (okBy.get(s.sheetId) ?? new Set()).add(s.sha256)); } });
            continue;
          }
          const s = sheets[a.batch]![a.sheet % n]!;
          objects.failing = a.kind === "crash";
          const body = a.kind === "tampered" ? Buffer.concat([s.bytes, Buffer.from("x")]) : s.bytes;
          const results = await Promise.allSettled(Array.from({ length: a.parallel }, () =>
            receiveSheet(d, batchIds[a.batch]!, s.sheetId, body, a.kind === "tampered" ? undefined : s.sha256)));
          objects.failing = false;
          if (a.kind === "tampered") expect(results.every((r) => r.status === "rejected")).toBe(true);
          else if (results.some((r) => r.status === "fulfilled")) okBy.set(s.sheetId, (okBy.get(s.sheetId) ?? new Set()).add(s.sha256));
        }
        const held = (await pool.query(`select sheet_id, sha256, object_key from sheets where sheet_id like $1`, [`${run}.%`])).rows;
        const announced = (await pool.query(`select envelope->'payload'->>'sheetId' as id, count(*)::int as n from outbox
          where routing_key = 'sheet.received.v1' and envelope->'payload'->>'sheetId' like $1 group by 1`, [`${run}.%`])).rows;
        expect(new Set(held.map((r) => r.sheet_id))).toEqual(new Set(okBy.keys()));   // nothing lost, nothing invented
        for (const r of held) {
          expect([...okBy.get(r.sheet_id)!]).toEqual([r.sha256]);                    // a different image was never accepted as a "duplicate"
          expect(sha(objects.m.get(r.object_key)!)).toBe(r.sha256);                   // the stored bytes are the ones recorded
        }
        expect(announced.map((r) => r.id).sort()).toEqual([...okBy.keys()].sort());   // every held sheet announced
        expect(announced.every((r) => r.n === 1)).toBe(true);                           // ... exactly once
        // A batch whose image for a sheet differs from the one held sees it as a conflict, never as received.
        for (const bi of [0, 1]) {
          const st = await batchStatus(d, batchIds[bi]!);
          for (const r of held) {
            const mine = sheets[bi]!.find((s) => s.sheetId === r.sheet_id)!;
            if (mine.sha256 !== r.sha256) { expect(st.conflicts).toContain(r.sheet_id); expect(st.missing).not.toContain(r.sheet_id); }
          }
          expect(st.received + st.missing.length + st.conflicts.length).toBe(n);
        }
      },
    ), { numRuns: 60 });
  }, 300_000);
});
