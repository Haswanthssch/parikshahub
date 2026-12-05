import { appendOutbox, HttpError, makeEvent, type Clock, type Db, type Logger, type Redis } from "@ph/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { meritHash, rankMerit, type Entry } from "./merit.js";
import { loadRevision } from "./readmodel.js";
import { entries, revisions } from "./schema.js";

/** What results needs from other services (HTTP in production, a stand-in in tests). */
export interface Source {
  /** Invariant 6: scan holds every declared sheet and scoring says this normalisation is final and current. */
  gate(exam: string, normalisationVersion: number): Promise<{ ok: boolean; problems: string[] }>;
  marks(exam: string, version: number, after: string | undefined, limit: number): Promise<{ marks: Omit<Entry, "dob">[]; next: string | null }>;
  dobs(ids: string[]): Promise<{ id: string; dob: string }[]>;
}
export interface Deps { db: Db; redis: Redis; clock: Clock; log: Logger; source: Source; pageSize?: number }

export async function requestPublication(d: Deps, b: { exam: string; normalisationVersion: number; publishAt: Date; reason: string }) {
  const reason = b.reason.trim();
  if (reason.length < 3) throw new HttpError(400, "a reason is required for every revision");
  if (b.publishAt <= d.clock.now()) throw new HttpError(400, "publishAt is in the past");
  const gate = await d.source.gate(b.exam, b.normalisationVersion);
  if (!gate.ok) throw new HttpError(409, `not publishable: ${gate.problems.join("; ")}`);
  return d.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`results:${b.exam}`}))`);
    const [last] = await tx.select().from(revisions).where(eq(revisions.exam, b.exam)).orderBy(desc(revisions.revision)).limit(1);
    // The same request twice (a double click, a retry) is the same revision.
    if (last && last.normalisationVersion === b.normalisationVersion && +last.publishAt === +b.publishAt) return { revision: last.revision, created: false };
    if (last && b.publishAt <= last.publishAt) throw new HttpError(400, "a correction must go live after the revision it corrects");
    const revision = (last?.revision ?? 0) + 1;
    await tx.insert(revisions).values({ exam: b.exam, revision, normalisationVersion: b.normalisationVersion, publishAt: b.publishAt, reason, status: "building", requestedAt: d.clock.now() });
    await appendOutbox(tx, makeEvent({ type: "results.build-requested", version: 1, aggregateId: b.exam, producer: "results",
      payload: { exam: b.exam, revision, mode: "build" } }, d.clock));
    return { revision, created: true };
  });
}

/**
 * Build a revision's merit list from its normalisation version (immutable in scoring) plus dates of birth,
 * store it in one transaction, then load the read model. "rebuild" (scenario 18) recomputes from the same
 * history and compares with the published hash; it restores the list only when they match.
 */
export async function buildRevision(d: Deps, exam: string, revision: number, mode: "build" | "rebuild") {
  const [rev] = await d.db.select().from(revisions).where(and(eq(revisions.exam, exam), eq(revisions.revision, revision)));
  if (!rev) throw new HttpError(404, "no such revision");
  if (mode === "build" && rev.status === "ready") {
    await loadRevision(d, exam, revision);
    return { meritHash: rev.meritHash!, candidates: rev.candidates!, matches: true };
  }
  const all: Entry[] = [];
  for (let after: string | undefined, page; ; after = page.next) {
    page = await d.source.marks(exam, rev.normalisationVersion, after, d.pageSize ?? 5_000);
    const dob = new Map((await d.source.dobs(page.marks.map((m) => m.candidateId))).map((x) => [x.id, x.dob]));
    for (const m of page.marks) all.push({ ...m, dob: dob.get(m.candidateId) ?? null });
    if (!page.next) break;
  }
  const ranked = rankMerit(all);
  const hash = meritHash(ranked);
  const matches = mode === "build" || hash === rev.meritHash;
  await d.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`results:${exam}:${revision}`}))`);
    if (matches) {
      await tx.delete(entries).where(and(eq(entries.exam, exam), eq(entries.revision, revision)));
      for (let i = 0; i < ranked.length; i += 5_000) {
        await tx.insert(entries).values(ranked.slice(i, i + 5_000).map((r) => ({ exam, revision, ...r })));
      }
    }
    if (mode === "rebuild") {
      await tx.update(revisions).set({ rebuiltAt: d.clock.now(), rebuiltHash: hash }).where(and(eq(revisions.exam, exam), eq(revisions.revision, revision)));
      return;
    }
    await tx.update(revisions).set({ status: "ready", meritHash: hash, candidates: ranked.length, readyAt: d.clock.now() })
      .where(and(eq(revisions.exam, exam), eq(revisions.revision, revision)));
    await appendOutbox(tx, makeEvent({ type: "result.published", version: 1, aggregateId: exam, producer: "results",
      payload: { exam, revision, publishAt: rev.publishAt.toISOString(), reason: rev.reason } }, d.clock));
  });
  if (matches) await loadRevision(d, exam, revision);
  d.log.info({ exam, revision, mode, candidates: ranked.length, matches }, "merit list built");
  return { meritHash: hash, candidates: ranked.length, matches };
}

/** Scenario 18 drill: the merit list is deleted (the read model and history are not). */
export async function deleteMerit(d: Deps, exam: string, revision: number) {
  const gone = await d.db.delete(entries).where(and(eq(entries.exam, exam), eq(entries.revision, revision))).returning({ c: entries.candidateId });
  return gone.length;
}
