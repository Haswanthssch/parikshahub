import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDb, createLogger, scratchDb, encodeSheet, fixedClock, type ObjectStore } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { candidateTrace, onKeyPublished, onSheetReceived, publishKey, rescoreChunk, submitReview } from "../src/scoring.js";

// A scratch copy of the scoring schema: never the live scoring DB (its relay would publish these test events).
const { db, pool } = await scratchDb("scoring_test", fileURLToPath(new URL("../drizzle", import.meta.url)), 8);
afterAll(() => pool.end());
const key = (c: string, drop = -1) => Array.from({ length: 10 }, (_, i) => (i === drop ? { accept: [], dropped: true } : { accept: [c] }));

function setup() {
  const exam = `rf-${randomUUID().slice(0, 8)}`;
  const m = new Map<string, Buffer>();
  const objects: ObjectStore = { put: async (k, b) => void m.set(k, b), get: async (k) => m.get(k) };
  const d = { db, clock: fixedClock(new Date()), log: createLogger("test"), objects };
  const sheet = (i: number, v: number, marks: string[]) => {
    const sheetId = `${exam}.${i}`, objectKey = `k/${sheetId}/v${v}`;
    m.set(objectKey, encodeSheet({ sheetId, candidateId: `${exam}-c${i}`, shift: 1, marks }));
    return { sheetId, sheetVersion: v, exam, shift: 1, objectKey };
  };
  const chunks = async (keyVersion: number) => {
    const { rows } = await pool.query(`select envelope->'payload' p from outbox where routing_key = 'scoring.rescore-requested.v1'
      and envelope->'payload'->>'exam' = $1 and (envelope->'payload'->>'keyVersion')::int = $2`, [exam, keyVersion]);
    for (const { p } of rows) await rescoreChunk(d, p.exam, p.shift, p.keyVersion, p.sheetIds, p.chunk);
  };
  const normVersions = async () => (await pool.query(`select version from normalisations where exam = $1 order by 1`, [exam])).rows.map((r) => r.version);
  return { exam, d, sheet, chunks, normVersions };
}

describe("C5 review findings", () => {
  it("I2+I3: a sheet that turns unreadable mid re-score does not stall normalisation for good; resolving the last review normalises", async () => {
    const { exam, d, sheet, chunks, normVersions } = setup();
    const marks = Array.from({ length: 10 }, () => "A");
    await publishKey(d, exam, 1, key("A"), "provisional");
    for (let i = 0; i < 5; i++) await onSheetReceived(d, sheet(i, 1, marks));
    const v2 = await publishKey(d, exam, 1, key("B"), "revised");
    await onKeyPublished(d, exam, 1, v2.version);
    // Before its chunk runs, sheet 0 is rescanned and the rescan has a smudged mark.
    await onSheetReceived(d, sheet(0, 2, ["?", ...marks.slice(1)]));
    await chunks(v2.version);
    expect(await normVersions()).toEqual([]); // a review is open: must wait
    await submitReview(d, `${exam}.0`, marks, "expert");
    expect(await normVersions()).toEqual([1]); // the last review resolved: normalised without anyone asking
  });

  it("I4: two versions of a new sheet arriving at once: the newer always wins (no lost rescan)", async () => {
    const { exam, d, sheet } = setup();
    const marks = Array.from({ length: 10 }, () => "A");
    await publishKey(d, exam, 1, key("A"), "provisional");
    for (let i = 0; i < 20; i++) {
      const v1 = sheet(100 + i, 1, marks), v2 = sheet(100 + i, 2, ["B", ...marks.slice(1)]);
      await Promise.all([onSheetReceived(d, v2), onSheetReceived(d, v1)]);
    }
    const { rows } = await pool.query(`select count(*)::int n from sheets where exam = $1 and sheet_version <> 2`, [exam]);
    expect(rows[0].n).toBe(0);
  });

  it("automatic normalisation only refreshes an existing one: a key for an empty shift never normalises half-arrived sheets", async () => {
    const { exam, d, sheet, normVersions } = setup();
    const marks = Array.from({ length: 10 }, () => "A");
    await publishKey(d, exam, 1, key("A"), "provisional");
    for (let i = 0; i < 3; i++) await onSheetReceived(d, sheet(i, 1, marks)); // shift 1 scored; more sheets still on the way
    const k2 = await publishKey(d, exam, 2, key("B"), "provisional");
    await onKeyPublished(d, exam, 2, k2.version); // shift 2 has no sheets yet
    expect(await normVersions()).toEqual([]);
  });

  it("I4: the trace explains a sheet replacement and a key change separately", async () => {
    const { exam, d, sheet, chunks } = setup();
    const marks = Array.from({ length: 10 }, () => "A");
    const v1 = await publishKey(d, exam, 1, key("A"), "provisional");
    await onKeyPublished(d, exam, 1, v1.version);
    for (let i = 0; i < 3; i++) await onSheetReceived(d, sheet(i, 1, i === 0 ? marks : ["B", ...marks.slice(1)]));
    await chunks(v1.version);
    const { normaliseExam } = await import("../src/scoring.js");
    await normaliseExam(d, exam);
    await onSheetReceived(d, sheet(1, 2, marks)); // rescan of sheet 1
    await normaliseExam(d, exam);
    const t1 = await candidateTrace(d, exam, `${exam}-c1`);
    expect(t1.reasons.map((r: { kind: string }) => r.kind)).toEqual(["sheet replaced"]);
    const v2 = await publishKey(d, exam, 1, key("A", 3), "q4 dropped");
    await onKeyPublished(d, exam, 1, v2.version);
    await chunks(v2.version);
    const t2 = await candidateTrace(d, exam, `${exam}-c1`);
    expect(t2.reasons.map((r: { kind: string }) => r.kind)).toEqual(["answer key revised"]);
    expect(t2.changes).toEqual([{ question: 4, change: "dropped", marked: "A", before: 1, after: 1 }]);
    expect(t2.history.length).toBe(3);
  });

  it("a revised key must have as many questions as the previous version", async () => {
    const { exam, d } = setup();
    await publishKey(d, exam, 1, key("A"), "provisional");
    await expect(publishKey(d, exam, 1, key("A").slice(0, 9), "short")).rejects.toThrow(/10 questions/);
  });
});
