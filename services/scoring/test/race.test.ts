import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDb, createLogger, scratchDb, encodeSheet, fixedClock, type ObjectStore } from "@ph/shared";
import { describe, expect, it, afterAll } from "vitest";
import { normaliseExam, onKeyPublished, onSheetReceived, pendingScores, publishKey, rescoreChunk } from "../src/scoring.js";

// A scratch copy of the scoring schema: never the live scoring DB (its relay would publish these test events).
const { db, pool } = await scratchDb("scoring_test", fileURLToPath(new URL("../drizzle", import.meta.url)), 20);
// The publisher/enumerator gets its own pool, as the API and another worker would in production.
const other = createDb(`${process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433"}/scoring_test`, 4);
afterAll(() => Promise.all([pool.end(), other.pool.end()]));
const key = (c: string) => Array.from({ length: 10 }, () => ({ accept: [c] }));

describe("a key published while sheets are still arriving", () => {
  // The race window is small, so each run tries it 3 times (the unlocked version failed about 1 run in 3 with one try).
  it.each([1, 2, 3])("leaves no sheet unscored against the newest key, and normalising twice gives one version (try %i)", async () => {
    const exam = `race-${randomUUID().slice(0, 8)}`;
    const m = new Map<string, Buffer>();
    // Reads are spread over ~60 ms so sheets keep arriving while keys are published and enumerated.
    const objects: ObjectStore = { put: async (k, b) => void m.set(k, b), get: async (k) => { await new Promise((r) => setTimeout(r, Math.random() * 60)); return m.get(k); } };
    const d = { db, clock: fixedClock(new Date()), log: createLogger("test"), objects };
    const staff = { ...d, db: other.db };
    const sheets = Array.from({ length: 600 }, (_, i) => {
      const sheetId = `${exam}.${i}`;
      m.set(`k/${sheetId}`, encodeSheet({ sheetId, candidateId: randomUUID(), shift: 1, marks: Array.from({ length: 10 }, (_, q) => "ABCD"[(i + q) % 4]!) }));
      return { sheetId, sheetVersion: 1, exam, shift: 1, objectKey: `k/${sheetId}` };
    });
    await publishKey(d, exam, 1, key("A"), "provisional");
    // Sheets arrive while the key is revised twice; key-published handlers run as events would.
    const arrivals = Promise.all(sheets.map((s) => onSheetReceived(d, s)));
    await new Promise((r) => setTimeout(r, 20));
    const v2 = await publishKey(staff, exam, 1, key("B"), "revised");
    await new Promise((r) => setTimeout(r, 15));
    const v3 = await publishKey(staff, exam, 1, key("C"), "revised again");
    await onKeyPublished(staff, exam, 1, v3.version); // enumerates while sheets are still arriving
    await onKeyPublished(d, exam, 1, v2.version); // skipped: a newer key exists
    await arrivals;
    const { rows } = await pool.query(`select envelope from outbox where routing_key = 'scoring.rescore-requested.v1' and envelope->'payload'->>'exam' = $1`, [exam]);
    for (const r of rows) { const p = r.envelope.payload; await rescoreChunk(d, p.exam, p.shift, p.keyVersion, p.sheetIds, p.chunk); await rescoreChunk(d, p.exam, p.shift, p.keyVersion, p.sheetIds, p.chunk); }
    expect(await pendingScores(db, exam)).toBe(0);
    const scored = await pool.query(`select key_version, count(*)::int n from scores where exam = $1 group by 1`, [exam]);
    expect(scored.rows.find((r) => r.key_version === 3)?.n).toBe(600); // every sheet against the newest key, exactly once
    // Two at once: one normalises, the other is told "in progress" (409) or returns the same version.
    const both = await Promise.allSettled([normaliseExam(d, exam), normaliseExam(d, exam)]);
    const ok = both.flatMap((r) => (r.status === "fulfilled" ? [r.value.version] : []));
    expect(ok.length).toBeGreaterThan(0);
    expect(new Set(ok).size).toBe(1);
    for (const r of both) if (r.status === "rejected") expect((r.reason as Error).message).toBe("normalisation in progress");
    expect((await normaliseExam(d, exam)).version).toBe(ok[0]); // unchanged inputs: same version
  }, 60_000);
});
