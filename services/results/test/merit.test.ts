import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { meritHash, rankMerit, type Entry } from "../src/merit.js";

const e = (candidateId: string, normalised: number, wrong: number, dob: string | null): Entry =>
  ({ candidateId, sheetId: `s-${candidateId}`, shift: 1, raw: normalised, wrong, normalised, dob });

describe("merit (brief: normalised marks, then fewer wrong answers, then earlier date of birth)", () => {
  it("ranks by normalised desc, then wrong asc, then DOB asc (unknown DOB last), then candidate id", () => {
    const r = rankMerit([e("d", 50, 3, "2000-01-01"), e("a", 60, 9, null), e("c", 50, 2, "2001-01-01"), e("b", 50, 3, "1999-05-05"), e("e", 50, 3, null), e("f", 50, 3, null)]);
    expect(r.map((x) => [x.candidateId, x.rank])).toEqual([["a", 1], ["c", 2], ["b", 3], ["d", 4], ["e", 5], ["f", 6]]);
  });

  it("is a total order: any input order gives the same ranks and the same hash", () => {
    const entry = fc.record({
      candidateId: fc.uuid(), normalised: fc.integer({ min: 0, max: 20 }).map((n) => n / 2), wrong: fc.integer({ min: 0, max: 3 }),
      dob: fc.option(fc.constantFrom("1998-01-01", "1999-01-01", "2000-01-01"), { nil: null }),
    }).map((x) => e(x.candidateId, x.normalised, x.wrong, x.dob));
    fc.assert(fc.property(fc.uniqueArray(entry, { selector: (x) => x.candidateId, maxLength: 60 }).chain((xs) => fc.tuple(fc.constant(xs), fc.shuffledSubarray(xs, { minLength: xs.length }))), ([xs, shuffled]) => {
      const a = rankMerit(xs), b = rankMerit(shuffled);
      expect(b).toEqual(a);
      expect(meritHash(b)).toBe(meritHash(a));
      a.forEach((x, i) => expect(x.rank).toBe(i + 1));
    }), { numRuns: 300 });
  });

  it("the hash changes when any rank or mark changes", () => {
    const a = rankMerit([e("a", 60, 1, null), e("b", 50, 1, null)]);
    const b = rankMerit([e("a", 60, 1, null), e("b", 50.01, 1, null)]);
    expect(meritHash(a)).not.toBe(meritHash(b));
  });
});
