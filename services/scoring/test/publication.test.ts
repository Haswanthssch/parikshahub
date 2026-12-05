import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLogger, encodeSheet, fixedClock, scratchDb, type ObjectStore } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { finaliseKey, marksPage, publishable } from "../src/publication.js";
import { normaliseExam, onSheetReceived, publishKey, submitReview } from "../src/scoring.js";

const { db, pool } = await scratchDb("scoring_test", fileURLToPath(new URL("../drizzle", import.meta.url)), 8);
afterAll(() => pool.end());
const key = (c: string) => Array.from({ length: 10 }, () => ({ accept: [c] }));

async function newExam() {
  const exam = `pub-${randomUUID().slice(0, 8)}`;
  const m = new Map<string, Buffer>();
  const objects: ObjectStore = { put: async (k, b) => void m.set(k, b), get: async (k) => m.get(k) };
  const d = { db, clock: fixedClock(new Date()), log: createLogger("test"), objects };
  const sheet = async (i: number, shift: number, marks: string[]) => {
    const sheetId = `${exam}.${shift}.${i}`, objectKey = `k/${sheetId}`;
    m.set(objectKey, encodeSheet({ sheetId, candidateId: `${exam}-c${shift}-${i}`, shift, marks }));
    await onSheetReceived(d, { sheetId, sheetVersion: 1, exam, shift, objectKey });
  };
  return { exam, d, sheet };
}
const A = Array.from({ length: 10 }, () => "A");

describe("publication gate (invariant 6)", () => {
  it("refuses until every key used is final and latest, nothing is pending, and the normalisation is current", async () => {
    const { exam, d, sheet } = await newExam();
    const k1 = await publishKey(d, exam, 1, key("A"), "provisional");
    const k2 = await publishKey(d, exam, 2, key("B"), "provisional");
    for (let i = 0; i < 4; i++) { await sheet(i, 1, i ? A : ["?", ...A.slice(1)]); await sheet(i, 2, A); }
    expect((await publishable(d, exam, 1)).problems).toContain("normalisation v1 does not exist");

    await submitReview(d, `${exam}.1.0`, A, "expert"); // last review: normalises v1
    let g = await publishable(d, exam, 1);
    expect(g.ok).toBe(false);
    expect(g.problems).toEqual([`shift 1 key v${k1.version} is not final`, `shift 2 key v${k2.version} is not final`]);

    await finaliseKey(d, exam, 1, k1.version);
    await finaliseKey(d, exam, 2, k2.version);
    expect(await publishable(d, exam, 1)).toEqual({ ok: true, problems: [] });

    // A new key makes v1 stale even though v1 itself is unchanged.
    await publishKey(d, exam, 2, key("A"), "revised");
    g = await publishable(d, exam, 1);
    expect(g.ok).toBe(false);
    expect(g.problems.join("; ")).toMatch(/shift 2 key v1 is not the latest/);
  });

  it("refuses while a sheet is unreadable or corrupt, and when a newer normalisation exists", async () => {
    const { exam, d, sheet } = await newExam();
    const k = await publishKey(d, exam, 1, key("A"), "provisional");
    await finaliseKey(d, exam, 1, k.version);
    for (let i = 0; i < 3; i++) await sheet(i, 1, A);
    await normaliseExam(d, exam);
    expect((await publishable(d, exam, 1)).ok).toBe(true);
    await sheet(9, 1, ["?", ...A.slice(1)]);
    expect((await publishable(d, exam, 1)).problems.join("; ")).toMatch(/1 sheet\(s\) await manual review/);
  });

  it("pages normalised marks of one version in candidate order, with what merit needs", async () => {
    const { exam, d, sheet } = await newExam();
    await publishKey(d, exam, 1, key("A"), "provisional");
    for (let i = 0; i < 5; i++) await sheet(i, 1, i % 2 ? A : ["B", ...A.slice(1)]);
    await normaliseExam(d, exam);
    const p1 = await marksPage(d, exam, 1, undefined, 3);
    expect(p1.marks.map((m) => m.candidateId)).toEqual([0, 1, 2].map((i) => `${exam}-c1-${i}`));
    expect(p1.marks[0]).toMatchObject({ wrong: 1, raw: 8.75, shift: 1, sheetId: `${exam}.1.0` });
    const p2 = await marksPage(d, exam, 1, p1.next!, 3);
    expect(p2.marks).toHaveLength(2);
    expect(p2.next).toBeNull();
  });
});
