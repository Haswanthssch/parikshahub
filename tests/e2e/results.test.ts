import { randomUUID } from "node:crypto";
import { Redis } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { eventually, http } from "./helpers.js";

const SCORING = process.env.SCORING_URL ?? "http://localhost:4005";
const RESULTS = process.env.RESULTS_URL ?? "http://localhost:4006";
const HUB = process.env.SIM_HUB_URL ?? "http://localhost:4101";
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
// The settable clock is shared by every service: always put it back.
afterAll(async () => { await redis.del("clock:offsetMs"); redis.disconnect(); });

const exam = `res-${randomUUID().slice(0, 8)}`;
const keyFor = (seed: number) => Array.from({ length: 150 }, (_, i) => ({ accept: ["ABCD"[(i * 7 + seed) % 4]!] }));
const S = (p: string) => `${SCORING}${p}`, R = (p: string) => `${RESULTS}${p}`;
const serviceNow = async () => new Date((await http("GET", R(`/admin/results/${exam}`))).json.now);
/** Move every service's clock to `t` (they poll the offset every second). */
const setClock = async (t: Date) => { await redis.set("clock:offsetMs", String(t.getTime() - Date.now())); await new Promise((r) => setTimeout(r, 1500)); };
const revision = async (n: number) => (await http("GET", R(`/admin/results/${exam}`))).json.revisions.find((r: { revision: number }) => r.revision === n);

describe("R1: results (scenarios 12 and 18; invariants 6 and 7)", () => {
  it("publishes only from final keys, nobody sees anything before the minute, corrections are revisions, a deleted merit list rebuilds exactly", async () => {
    for (const shift of [1, 2, 3]) {
      expect((await http("POST", S("/admin/keys"), { exam, shift, answers: keyFor(shift), reason: "provisional" })).status).toBe(201);
      expect((await http("POST", `${HUB}/hub/upload`, { exam, hubId: `hub-r${shift}`, batchId: `${exam}-s${shift}`, shift, sheets: 30, seed: shift })).json.errors).toEqual([]);
    }
    await eventually(async () => (await http("GET", S(`/admin/scoring/exams/${exam}`))).json.scored === 90, 60_000, "scored");
    expect((await http("POST", S("/admin/normalisations"), { exam })).json.version).toBe(1);

    // Invariant 6 gate: provisional keys are not publishable.
    const at1 = new Date((await serviceNow()).getTime() + 3_600_000);
    const early = await http("POST", R("/admin/results/publications"), { exam, normalisationVersion: 1, publishAt: at1.toISOString(), reason: "first publication" });
    expect(early.status).toBe(409);
    expect(early.json.error).toMatch(/shift 1 key v1 is not final/);
    for (const shift of [1, 2, 3]) expect((await http("POST", S(`/admin/keys/${exam}/${shift}/1/final`))).status).toBe(200);

    const p1 = await http("POST", R("/admin/results/publications"), { exam, normalisationVersion: 1, publishAt: at1.toISOString(), reason: "first publication" });
    expect(p1.status).toBe(202);
    expect((await http("POST", R("/admin/results/publications"), { exam, normalisationVersion: 1, publishAt: at1.toISOString(), reason: "first publication" })).json.revision).toBe(1); // same request = same revision
    await eventually(async () => (await revision(1))?.status === "ready", 60_000, "revision 1 built");

    const candidates = (await http("GET", S(`/admin/scoring/exams/${exam}/candidates?shift=2&limit=5`))).json.candidates as string[];
    const c = candidates[0]!;
    // Before the minute: nobody, including staff.
    expect((await http("GET", R(`/results/${exam}/candidates/${c}`))).json).toMatchObject({ status: "not-published" });
    expect((await http("GET", R(`/admin/results/${exam}/revisions/1/merit`))).status).toBe(403);

    try {
      await setClock(at1);
      const r1 = await http("GET", R(`/results/${exam}/candidates/${c}`));
      expect(r1.status).toBe(200);
      expect(r1.json).toMatchObject({ status: "published", revision: 1 });
      const merit = (await http("GET", R(`/admin/results/${exam}/revisions/1/merit?limit=1000`))).json.merit as { rank: number }[];
      expect(merit.map((m) => m.rank)).toEqual(Array.from({ length: 90 }, (_, i) => i + 1));

      // A correction: shift 2's key is revised, re-scored, re-normalised, finalised, and published as revision 2.
      expect((await http("POST", S("/admin/keys"), { exam, shift: 2, answers: keyFor(9), reason: "q1-150 key corrected" })).status).toBe(201);
      await eventually(async () => (await http("GET", S(`/admin/scoring/exams/${exam}`))).json.normalisationVersion === 2, 60_000, "normalisation v2");
      expect((await http("POST", S(`/admin/keys/${exam}/2/2/final`))).status).toBe(200);
      const at2 = new Date(at1.getTime() + 600_000);
      expect((await http("POST", R("/admin/results/publications"), { exam, normalisationVersion: 2, publishAt: at2.toISOString(), reason: "" })).status).toBe(400);
      expect((await http("POST", R("/admin/results/publications"), { exam, normalisationVersion: 2, publishAt: at2.toISOString(), reason: "shift 2 key corrected" })).status).toBe(202);
      await eventually(async () => (await revision(2))?.status === "ready", 60_000, "revision 2 built");
      expect((await http("GET", R(`/results/${exam}/candidates/${c}`))).json.revision).toBe(1); // still revision 1 until its minute

      await setClock(at2);
      const r2 = (await http("GET", R(`/results/${exam}/candidates/${c}`))).json;
      expect(r2).toMatchObject({ status: "published", revision: 2 });
      expect(r2.history.map((h: { revision: number; reason: string }) => [h.revision, h.reason])).toEqual([[1, "first publication"], [2, "shift 2 key corrected"]]);
      expect(r2.history[1].change).toEqual({ normalised: expect.any(Number), rank: expect.any(Number) });

      // Scenario 18: delete the merit list, rebuild it from history, compare with the published hash.
      const published = (await revision(2)).meritHash;
      expect((await http("DELETE", R(`/admin/results/${exam}/revisions/2/merit`))).json.deleted).toBe(90);
      expect((await http("POST", R(`/admin/results/${exam}/revisions/2/rebuild`))).status).toBe(202);
      const rebuilt = await eventually(async () => { const r = await revision(2); return r.rebuiltHash && r; }, 60_000, "rebuild");
      expect(rebuilt.rebuiltHash).toBe(published);
      expect(((await http("GET", R(`/admin/results/${exam}/revisions/2/merit?limit=1000`))).json.merit as unknown[]).length).toBe(90);
    } finally {
      await redis.del("clock:offsetMs");
    }
  }, 300_000);
});
