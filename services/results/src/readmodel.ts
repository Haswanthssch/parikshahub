import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { Deps } from "./build.js";
import { entries, revisions } from "./schema.js";

/**
 * Result lookups read Redis only (scenario 12: they keep working with scoring stopped). Redis is a cache of the
 * results database, so a lost key falls back to it, and the whole read model reloads from it on demand.
 */
const revsKey = (exam: string) => `res:${exam}:revs`;
const entryKey = (exam: string, revision: number, id: string) => `res:${exam}:${revision}:${id}`;
type Rev = { revision: number; publishAt: string; reason: string };
type Mark = { rank: number; normalised: number; raw: number; wrong: number; shift: number };

/** A slow or absent Redis must not stall lookups: give it 250 ms, then use the database. */
const quick = <T>(p: Promise<T>) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 250))]).catch(() => null);

async function readyRevisions(d: Deps, exam: string): Promise<Rev[]> {
  const rows = await d.db.select().from(revisions).where(and(eq(revisions.exam, exam), eq(revisions.status, "ready"))).orderBy(asc(revisions.revision));
  return rows.map((r) => ({ revision: r.revision, publishAt: r.publishAt.toISOString(), reason: r.reason }));
}

/** Load one revision's entries into Redis, then publish the revision list (so a listed revision is fully loaded). */
export async function loadRevision(d: Deps, exam: string, revision: number) {
  for (let after = ""; ;) {
    const rows = await d.db.select().from(entries)
      .where(and(eq(entries.exam, exam), eq(entries.revision, revision), gt(entries.candidateId, after))).orderBy(asc(entries.candidateId)).limit(5_000);
    if (!rows.length) break;
    const p = d.redis.pipeline();
    for (const r of rows) p.set(entryKey(exam, revision, r.candidateId), JSON.stringify({ rank: r.rank, normalised: r.normalised, raw: r.raw, wrong: r.wrong, shift: r.shift }));
    await p.exec();
    after = rows.at(-1)!.candidateId;
  }
  await d.redis.set(revsKey(exam), JSON.stringify(await readyRevisions(d, exam)));
}

export async function reloadReadModel(d: Deps, exam: string) {
  const revs = await readyRevisions(d, exam);
  for (const r of revs) await loadRevision(d, exam, r.revision);
  return revs.length;
}

/**
 * Invariant 6: nothing is shown before a revision's publish minute (settable clock), to anyone.
 * Invariant 7: the candidate sees every published revision, its reason, and what changed.
 */
export async function lookup(d: Deps, exam: string, candidateId: string) {
  const now = d.clock.now();
  const cached = await quick(d.redis.get(revsKey(exam)));
  const revs: Rev[] = cached ? JSON.parse(cached) : await readyRevisions(d, exam);
  const visible = revs.filter((r) => new Date(r.publishAt) <= now);
  if (!visible.length) return { status: "not-published" as const, exam, publishAt: revs[0]?.publishAt ?? null };
  const got = (await quick(d.redis.mget(visible.map((r) => entryKey(exam, r.revision, candidateId))))) ?? visible.map(() => null);
  const marks: (Mark | null)[] = got.map((v) => (v ? JSON.parse(v) : null));
  const lost = visible.filter((_, i) => !marks[i]).map((r) => r.revision);
  if (lost.length) {
    const rows = await d.db.select().from(entries).where(and(eq(entries.exam, exam), eq(entries.candidateId, candidateId), inArray(entries.revision, lost)));
    for (const r of rows) marks[visible.findIndex((v) => v.revision === r.revision)] = r;
  }
  const history: { revision: number; publishedAt: string; reason: string; rank: number; normalised: number; change: { normalised: number; rank: number } | null }[] = [];
  let prev: Mark | null = null;
  visible.forEach((r, i) => {
    const m = marks[i];
    if (!m) return;
    history.push({ revision: r.revision, publishedAt: r.publishAt, reason: r.reason, rank: m.rank, normalised: m.normalised,
      change: prev ? { normalised: Math.round((m.normalised - prev.normalised) * 100) / 100, rank: m.rank - prev.rank } : null });
    prev = m;
  });
  const latest = visible.at(-1)!, m = marks.at(-1);
  if (!m) return { status: "no-result" as const, exam, candidateId };
  return { status: "published" as const, exam, candidateId, revision: latest.revision, publishedAt: latest.publishAt,
    result: { rank: m.rank, normalised: m.normalised, raw: m.raw, wrong: m.wrong, shift: m.shift }, history };
}
