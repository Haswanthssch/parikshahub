import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalise, score, type Key } from "../src/score.js";

const key = (n: number, f: (i: number) => Key[number] = () => ({ accept: ["A"] })): Key => Array.from({ length: n }, (_, i) => f(i));

describe("score (brief: +1 correct, -0.25 wrong, 0 blank; dropped = +1 for everyone; several correct = any)", () => {
  it("applies the marking scheme", () => {
    const k: Key = [{ accept: ["A"] }, { accept: ["B"] }, { accept: ["C"] }, { accept: ["D"] }];
    expect(score(["A", "C", "", "AD"], k)).toEqual({ raw: 0.5, correct: 1, wrong: 2, blank: 1 }); // "AD" = two marked = wrong
  });
  it("a dropped question gives +1 whatever was marked, including blank", () => {
    const k: Key = [{ accept: [], dropped: true }, { accept: ["B"] }];
    for (const m of ["", "A", "B", "AB"]) expect(score([m, "B"], k).raw).toBe(2);
  });
  it("a question with two correct answers accepts either", () => {
    const k: Key = [{ accept: ["A", "C"] }];
    expect(score(["A"], k).raw).toBe(1);
    expect(score(["C"], k).raw).toBe(1);
    expect(score(["B"], k).raw).toBe(-0.25);
  });
  it("property: raw = correct - wrong/4, and correct + wrong + blank = questions", () => {
    fc.assert(fc.property(fc.array(fc.constantFrom("", "A", "B", "C", "D", "AB"), { minLength: 150, maxLength: 150 }), (marks) => {
      const s = score(marks, key(150, (i) => (i % 37 === 0 ? { accept: [], dropped: true } : { accept: [["A", "B", "C", "D"][i % 4]!] })));
      expect(s.correct + s.wrong + s.blank).toBe(150);
      expect(s.raw).toBe(s.correct - s.wrong / 4);
    }));
  });
});

describe("normalise (brief formula, rounded to 2 dp)", () => {
  it("(raw - shift mean) / shift sd * overall sd + overall mean", () => {
    const n = normalise([
      { id: "a", shift: 1, raw: 10 }, { id: "b", shift: 1, raw: 20 },
      { id: "c", shift: 2, raw: 30 }, { id: "d", shift: 2, raw: 50 },
    ]);
    // shift1 mean 15 sd 5; shift2 mean 40 sd 10; overall mean 27.5 sd sqrt(((17.5^2)+(7.5^2)+(2.5^2)+(22.5^2))/4)=14.79019945774904
    expect(n.stats.overall.mean).toBe(27.5);
    expect(n.marks.get("a")).toBe(Number((27.5 - 14.79019945774904).toFixed(2)));
    expect(n.marks.get("d")).toBe(Number((27.5 + 14.79019945774904).toFixed(2)));
  });
  it("a shift where everyone scored the same gets the overall mean (no division by zero)", () => {
    const n = normalise([{ id: "a", shift: 1, raw: 7 }, { id: "b", shift: 1, raw: 7 }, { id: "c", shift: 2, raw: 1 }]);
    expect(n.marks.get("a")).toBe(Number(n.stats.overall.mean.toFixed(2)));
  });
  it("is independent of input order (deterministic)", () => {
    fc.assert(fc.property(fc.array(fc.record({ shift: fc.integer({ min: 1, max: 3 }), raw: fc.integer({ min: -150, max: 600 }).map((x) => x / 4) }), { minLength: 2, maxLength: 60 }), (rows) => {
      const list = rows.map((r, i) => ({ id: `c${i}`, ...r }));
      const a = normalise(list), b = normalise([...list].reverse());
      expect([...a.marks.entries()].sort()).toEqual([...b.marks.entries()].sort());
    }));
  });
});
