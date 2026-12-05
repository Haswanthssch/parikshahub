import { randomUUID } from "node:crypto";
import { Redis } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { eventually, http } from "./helpers.js";

const SCORING = process.env.SCORING_URL ?? "http://localhost:4005";
const HUB = process.env.SIM_HUB_URL ?? "http://localhost:4101";
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
afterAll(async () => { await redis.del("faults:scoring-worker:crashAfter"); redis.disconnect(); });

// Each run uses its own exam (shift numbers are per exam), so test runs never collide.
const exam = `e2e-${randomUUID().slice(0, 8)}`;
const keyFor = (seed: number) => Array.from({ length: 150 }, (_, i) => ({ accept: ["ABCD"[(i * 7 + seed) % 4]!] }));
const S = (p: string) => `${SCORING}${p}`;

describe("C5: scoring (scenarios 8, 10, 11, 16; invariant 5)", () => {
  it("scores sheets, sends unreadable ones to people, reports corrupt ones, re-scores on a revised key and re-normalises", async () => {
    // Provisional keys for all three shifts.
    for (const shift of [1, 2, 3]) {
      expect((await http("POST", S("/admin/keys"), { exam, shift, answers: keyFor(shift), reason: "provisional" })).status).toBe(201);
    }
    // 3 shifts × 40 sheets; every 10th sheet has a smudged mark, every 17th file is corrupt.
    for (const shift of [1, 2, 3]) {
      const r = await http("POST", `${HUB}/hub/upload`, { exam, hubId: `hub-${shift}`, batchId: `${exam}-s${shift}`, shift, sheets: 40, seed: shift, unreadableEvery: 10, corruptEvery: 17 });
      expect(r.json.errors).toEqual([]);
    }
    const stats = () => http("GET", S(`/admin/scoring/exams/${exam}`)).then((r) => r.json);
    // Scenario 16: corrupt sheets are reported, and do not block the rest.
    await eventually(async () => { const s = await stats(); return s.scored + s.needsReview + s.corrupt === 120 && s; }, 60_000, "all sheets handled");
    const s1 = await stats();
    expect(s1.corrupt).toBe(9); // i = 0, 17, 34 in each shift
    expect((await http("GET", S(`/admin/scoring/alerts?exam=${exam}`))).json.alerts).toHaveLength(9);
    expect(s1.needsReview).toBeGreaterThan(0);

    // Scenario 8: normalisation waits for people while reviews are open.
    const early = await http("POST", S("/admin/normalisations"), { exam });
    expect(early.status).toBe(409);
    const reviews = (await http("GET", S(`/admin/scoring/reviews?exam=${exam}`))).json.reviews as { sheetId: string; marks: string[] }[];
    for (const r of reviews) {
      const fixed = r.marks.map((m) => (m === "?" ? "B" : m));
      expect((await http("POST", S(`/admin/scoring/reviews/${encodeURIComponent(r.sheetId)}`), { marks: fixed, reviewer: "expert-1" })).status).toBe(200);
    }
    // The last resolved review already normalised; asking again returns that same version.
    const n1 = await http("POST", S("/admin/normalisations"), { exam });
    expect([200, 201]).toContain(n1.status);
    expect(n1.json.version).toBe(1);

    // Invariant 5: a mark traces back to its sheet image, key version and normalisation version.
    const someCandidate = n1.json.sample.candidateId as string;
    const trace = (await http("GET", S(`/scoring/candidates/${someCandidate}?exam=${exam}`))).json;
    expect(trace.current).toMatchObject({ sheetId: expect.any(String), sheetObjectKey: expect.stringMatching(/^sheets\//), keyVersion: 1, normalisationVersion: 1 });

    // Scenario 10 + 11: a revised key for shift 2 changes 3 answers and drops 1; a scoring worker crashes mid re-score.
    await redis.set("faults:scoring-worker:crashAfter", "15");
    const revised = keyFor(2).map((q, i) => (i < 3 ? { accept: [q.accept[0] === "A" ? "B" : "A"] } : i === 3 ? { accept: [], dropped: true } : q));
    expect((await http("POST", S("/admin/keys"), { exam, shift: 2, answers: revised, reason: "objections upheld: q1-q3 corrected, q4 dropped" })).status).toBe(201);
    // The chain revised key → re-score → re-normalise runs by itself through events.
    const n2 = await eventually(async () => { const s = await stats(); return s.normalisationVersion === 2 && s; }, 120_000, "re-normalised");
    expect(n2.rescore).toMatchObject({ shift: 2, keyVersion: 2, missing: 0 });
    expect(Number(await redis.get("faults:scoring-worker:crashes"))).toBeGreaterThan(0);

    // Each candidate in shift 2 can see why their marks changed.
    const c2 = (await http("GET", S(`/admin/scoring/exams/${exam}/candidates?shift=2&limit=1`))).json.candidates[0] as string;
    const why = (await http("GET", S(`/scoring/candidates/${c2}?exam=${exam}`))).json;
    expect(why.current.keyVersion).toBe(2);
    expect(why.changes.map((c: { question: number }) => c.question)).toEqual([1, 2, 3, 4]);
    expect(why.changes[3]).toMatchObject({ question: 4, change: "dropped" });
    expect(why.history.length).toBeGreaterThanOrEqual(2);
  }, 300_000);
});
