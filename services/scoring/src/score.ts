/** One answer key: per question, the accepted options, or dropped (everyone gets the mark). */
export type Key = { accept: string[]; dropped?: boolean }[];
export type Score = { raw: number; correct: number; wrong: number; blank: number };

/**
 * Brief: correct +1, wrong -0.25, blank 0. A dropped question gives everyone +1. A question with more
 * than one correct answer accepts any of them. Two options marked on one question counts as wrong.
 * Kept in quarter-marks internally so there is no floating point drift.
 */
export function score(marks: string[], key: Key): Score {
  let correct = 0, wrong = 0, blank = 0;
  key.forEach((q, i) => {
    const m = marks[i] ?? "";
    if (q.dropped) correct++;
    else if (m === "") blank++;
    else if (m.length === 1 && q.accept.includes(m)) correct++;
    else wrong++;
  });
  return { raw: (4 * correct - wrong) / 4, correct, wrong, blank };
}

export type Stats = { mean: number; sd: number; n: number };
const stats = (xs: number[]): Stats => {
  const n = xs.length;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  // Population standard deviation: every candidate of the shift is in the data, not a sample.
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return { mean, sd, n };
};

/**
 * normalised = (raw - shift mean) / shift sd * overall sd + overall mean, rounded to 2 dp (brief).
 * Inputs are sorted by id before summing, so the result never depends on input order. A shift with
 * sd 0 (everyone equal) maps to the overall mean.
 */
export function normalise(rows: { id: string; shift: number; raw: number }[]) {
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const overall = stats(sorted.map((r) => r.raw));
  const byShift: Record<number, Stats> = {};
  for (const s of [...new Set(sorted.map((r) => r.shift))].sort()) byShift[s] = stats(sorted.filter((r) => r.shift === s).map((r) => r.raw));
  const marks = new Map<string, number>();
  for (const r of sorted) {
    const st = byShift[r.shift]!;
    const z = st.sd === 0 ? 0 : (r.raw - st.mean) / st.sd;
    marks.set(r.id, Number((z * overall.sd + overall.mean).toFixed(2)));
  }
  return { marks, stats: { overall, byShift } };
}
