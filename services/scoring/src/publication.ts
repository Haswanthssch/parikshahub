import { HttpError } from "@ph/shared";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { answerKeys, normalisations, normalisedMarks } from "./schema.js";
import { examInputs, pendingScores, type Deps } from "./scoring.js";

/** Experts mark a key version final (after objections). Metadata on the version, never a change to its answers. */
export async function finaliseKey(d: Deps, exam: string, shift: number, version: number) {
  const [k] = await d.db.update(answerKeys).set({ finalisedAt: sql`coalesce(${answerKeys.finalisedAt}, ${d.clock.now()})` })
    .where(and(eq(answerKeys.exam, exam), eq(answerKeys.shift, shift), eq(answerKeys.version, version))).returning();
  if (!k) throw new HttpError(404, "no such key version");
  return { exam, shift, version, finalisedAt: k.finalisedAt };
}

/**
 * Invariant 6 gate: may results publish this normalisation? Only if it is the exam's latest, every key it used
 * is final and still the latest for its shift, no sheet waits for review or a rescan, nothing awaits re-scoring,
 * and a fresh recompute of its inputs gives the same hash. One snapshot for every check.
 */
export async function publishable(d: Deps, exam: string, version: number) {
  return d.db.transaction(async (tx) => {
    const problems: string[] = [];
    const [n] = await tx.select().from(normalisations).where(and(eq(normalisations.exam, exam), eq(normalisations.version, version)));
    if (!n) return { ok: false, problems: [`normalisation v${version} does not exist`] };
    const [latest] = await tx.select({ v: normalisations.version }).from(normalisations).where(eq(normalisations.exam, exam)).orderBy(desc(normalisations.version)).limit(1);
    if (latest!.v !== version) problems.push(`v${latest!.v} is newer than v${version}`);
    const keys = await tx.select().from(answerKeys).where(eq(answerKeys.exam, exam));
    for (const [shift, v] of Object.entries(n.keyVersions).sort()) {
      const k = keys.find((x) => x.shift === Number(shift) && x.version === v);
      if (!k?.finalisedAt) problems.push(`shift ${shift} key v${v} is not final`);
      const newest = Math.max(...keys.filter((x) => x.shift === Number(shift)).map((x) => x.version));
      if (newest > v) problems.push(`shift ${shift} key v${v} is not the latest (v${newest})`);
    }
    const { rows: [c] } = await tx.execute<{ review: number; corrupt: number }>(sql`select count(*) filter (where status = 'needs_review')::int as review,
      count(*) filter (where status = 'corrupt')::int as corrupt from sheets where exam = ${exam}`);
    if (c!.review) problems.push(`${c!.review} sheet(s) await manual review`);
    if (c!.corrupt) problems.push(`${c!.corrupt} corrupt sheet(s) await a rescan`);
    const pending = await pendingScores(tx, exam);
    if (pending) problems.push(`${pending} sheet(s) not yet scored against the current key`);
    if ((await examInputs(tx, exam)).inputsHash !== n.inputsHash) problems.push(`inputs changed since v${version} was computed`);
    return { ok: problems.length === 0, problems };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** One page of a normalisation's marks, in candidate order: everything a merit list needs from scoring. */
export async function marksPage(d: Deps, exam: string, version: number, after: string | undefined, limit: number) {
  const marks = await d.db.select({
    candidateId: normalisedMarks.candidateId, sheetId: normalisedMarks.sheetId, shift: normalisedMarks.shift,
    raw: normalisedMarks.raw, wrong: normalisedMarks.wrong, normalised: normalisedMarks.normalised,
  }).from(normalisedMarks)
    .where(and(eq(normalisedMarks.exam, exam), eq(normalisedMarks.version, version), after ? gt(normalisedMarks.candidateId, after) : undefined))
    .orderBy(asc(normalisedMarks.candidateId)).limit(limit);
  return { marks, next: marks.length === limit ? marks.at(-1)!.candidateId : null };
}
