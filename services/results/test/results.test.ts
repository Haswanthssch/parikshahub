import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLogger, fixedClock, Redis, scratchDb } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { buildRevision, deleteMerit, requestPublication, type Deps, type Source } from "../src/build.js";
import { lookup, reloadReadModel } from "../src/readmodel.js";
import { rankMerit, meritHash } from "../src/merit.js";

const { db, pool } = await scratchDb("results_test", fileURLToPath(new URL("../drizzle", import.meta.url)), 8);
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
afterAll(async () => { await pool.end(); redis.disconnect(); });

/** Scoring and registration stand-ins: normalisation versions are immutable data, exactly like scoring's. */
function world(versions: Record<number, { id: string; normalised: number; wrong: number }[]>) {
  const gate = { ok: true, problems: [] as string[] };
  const source: Source = {
    gate: async () => gate,
    marks: async (_exam, v, after, limit) => {
      const all = [...versions[v]!].sort((a, b) => (a.id < b.id ? -1 : 1)).filter((m) => !after || m.id > after).slice(0, limit);
      return { marks: all.map((m) => ({ candidateId: m.id, sheetId: `s-${m.id}`, shift: 1, raw: m.normalised, wrong: m.wrong, normalised: m.normalised })), next: all.length === limit ? all.at(-1)!.id : null };
    },
    dobs: async (ids) => ids.map((id) => ({ id, dob: "2000-01-01" })),
  };
  return { source, gate };
}

function deps(source: Source) {
  const clock = fixedClock(new Date("2026-12-20T09:00:00Z"));
  const d: Deps = { db, redis, clock, log: createLogger("test"), source, pageSize: 2 };
  return { d, clock };
}

describe("results (invariants 6 and 7, scenarios 12 and 18)", () => {
  it("nobody sees a result before the announced minute; at the minute everyone does, from the read model", async () => {
    const exam = `r-${randomUUID().slice(0, 8)}`;
    const { source } = world({ 1: [{ id: "c1", normalised: 70, wrong: 2 }, { id: "c2", normalised: 80, wrong: 1 }, { id: "c3", normalised: 60, wrong: 0 }] });
    const { d, clock } = deps(source);
    const publishAt = new Date("2026-12-20T10:00:00Z");
    const p = await requestPublication(d, { exam, normalisationVersion: 1, publishAt, reason: "first publication" });
    expect(p.revision).toBe(1);
    await buildRevision(d, exam, 1, "build");

    expect((await lookup(d, exam, "c1")).status).toBe("not-published");
    clock.set(new Date("2026-12-20T09:59:59.999Z"));
    expect((await lookup(d, exam, "c2")).status).toBe("not-published");
    clock.set(publishAt);
    const r = await lookup(d, exam, "c2");
    expect(r).toMatchObject({ status: "published", revision: 1, result: { rank: 1, normalised: 80 } });
    expect((await lookup(d, exam, "nobody")).status).toBe("no-result");
  });

  it("refuses to publish when the gate says no, and never into the past", async () => {
    const exam = `r-${randomUUID().slice(0, 8)}`;
    const { source, gate } = world({ 1: [{ id: "c1", normalised: 1, wrong: 0 }] });
    const { d } = deps(source);
    gate.ok = false; gate.problems = ["shift 2 key v1 is not final"];
    await expect(requestPublication(d, { exam, normalisationVersion: 1, publishAt: new Date("2026-12-20T10:00:00Z"), reason: "first publication" })).rejects.toThrow(/not final/);
    gate.ok = true; gate.problems = [];
    await expect(requestPublication(d, { exam, normalisationVersion: 1, publishAt: new Date("2026-12-20T08:00:00Z"), reason: "first publication" })).rejects.toThrow(/past/);
  });

  it("a correction is revision 2 with a reason; the candidate sees both and what changed; revision 1 is untouched", async () => {
    const exam = `r-${randomUUID().slice(0, 8)}`;
    const { source } = world({
      1: [{ id: "c1", normalised: 70, wrong: 2 }, { id: "c2", normalised: 80, wrong: 1 }],
      2: [{ id: "c1", normalised: 85, wrong: 2 }, { id: "c2", normalised: 80, wrong: 1 }],
    });
    const { d, clock } = deps(source);
    await requestPublication(d, { exam, normalisationVersion: 1, publishAt: new Date("2026-12-20T10:00:00Z"), reason: "first publication" });
    await buildRevision(d, exam, 1, "build");
    clock.set(new Date("2026-12-20T11:00:00Z"));
    await expect(requestPublication(d, { exam, normalisationVersion: 2, publishAt: new Date("2026-12-20T12:00:00Z"), reason: "" })).rejects.toThrow(/reason/);
    await requestPublication(d, { exam, normalisationVersion: 2, publishAt: new Date("2026-12-20T12:00:00Z"), reason: "shift 1 normalisation corrected" });
    await buildRevision(d, exam, 2, "build");
    expect((await lookup(d, exam, "c1"))).toMatchObject({ revision: 1, result: { rank: 2 } }); // not before its minute
    clock.set(new Date("2026-12-20T12:00:00Z"));
    const r = await lookup(d, exam, "c1");
    expect(r).toMatchObject({ revision: 2, result: { rank: 1, normalised: 85 } });
    expect(r.history!.map((h) => [h.revision, h.rank, h.reason])).toEqual([[1, 2, "first publication"], [2, 1, "shift 1 normalisation corrected"]]);
    expect(r.history![1]).toMatchObject({ change: { normalised: 15, rank: -1 } });
  });

  it("a deleted merit list is rebuilt from history and matches the published one exactly (scenario 18)", async () => {
    const exam = `r-${randomUUID().slice(0, 8)}`;
    const marks = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, normalised: (i * 37) % 11, wrong: i % 3 }));
    const { source } = world({ 1: marks });
    const { d } = deps(source);
    await requestPublication(d, { exam, normalisationVersion: 1, publishAt: new Date("2026-12-20T10:00:00Z"), reason: "first" });
    const built = await buildRevision(d, exam, 1, "build");
    expect(built.meritHash).toBe(meritHash(rankMerit(marks.map((m) => ({ candidateId: m.id, sheetId: `s-${m.id}`, shift: 1, raw: m.normalised, wrong: m.wrong, normalised: m.normalised, dob: "2000-01-01" })))));
    expect(await deleteMerit(d, exam, 1)).toBe(7);
    const re = await buildRevision(d, exam, 1, "rebuild");
    expect(re).toMatchObject({ matches: true, meritHash: built.meritHash, candidates: 7 });
  });

  it("lookups survive a lost read model by falling back to the results database, and the read model reloads", async () => {
    const exam = `r-${randomUUID().slice(0, 8)}`;
    const { source } = world({ 1: [{ id: "c1", normalised: 70, wrong: 2 }] });
    const { d, clock } = deps(source);
    await requestPublication(d, { exam, normalisationVersion: 1, publishAt: new Date("2026-12-20T10:00:00Z"), reason: "first" });
    await buildRevision(d, exam, 1, "build");
    clock.set(new Date("2026-12-20T10:00:00Z"));
    const keys = await redis.keys(`res:${exam}:*`);
    await redis.del(...keys);
    expect(await lookup(d, exam, "c1")).toMatchObject({ status: "published", result: { rank: 1 } });
    expect(await reloadReadModel(d, exam)).toBe(1);
    expect(await redis.exists(`res:${exam}:revs`)).toBe(1);
  });
});
