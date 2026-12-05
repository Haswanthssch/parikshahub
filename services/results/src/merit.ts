import { createHash } from "node:crypto";

export type Entry = { candidateId: string; sheetId: string; shift: number; raw: number; wrong: number; normalised: number; dob: string | null };
export type Ranked = Entry & { rank: number };

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Merit order from the brief: normalised marks (higher first), then fewer wrong answers, then earlier date of
 * birth. An unknown DOB sorts last, and the candidate id ends every tie, so the order is total: the same
 * inputs always give the same list, whatever order they arrive in (scenario 18 relies on this).
 */
export function rankMerit(entries: Entry[]): Ranked[] {
  return [...entries]
    .sort((a, b) => b.normalised - a.normalised || a.wrong - b.wrong
      || (a.dob === b.dob ? 0 : a.dob === null ? 1 : b.dob === null ? -1 : cmp(a.dob, b.dob)) || cmp(a.candidateId, b.candidateId))
    .map((e, i) => ({ ...e, rank: i + 1 }));
}

/** Fingerprint of a merit list: proves a rebuild matches the published one exactly. */
export function meritHash(ranked: Ranked[]): string {
  const h = createHash("sha256");
  for (const r of ranked) h.update(`${r.rank}|${r.candidateId}|${r.normalised.toFixed(2)}|${r.wrong}|${r.dob ?? "-"}\n`);
  return h.digest("hex");
}
