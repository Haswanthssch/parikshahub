import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { allocate, type Applicant, type Centre } from "../src/allocation/allocate.js";

const C = (code: string, district: number, seats: number, ground = 0, scribe = 0): Centre =>
  ({ code, district, seatsPerShift: seats, groundSeatsPerShift: ground, scribeSlotsPerShift: scribe });
let n = 0;
const A = (prefs: [number, number, number], o: Partial<Applicant> = {}): Applicant => ({
  id: `a${String(++n).padStart(6, "0")}`, appliedAt: `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}.${String(n).padStart(3, "0")}Z`,
  prefs, needsGroundFloor: false, needsScribe: false, ...o,
});
const seatOf = (r: ReturnType<typeof allocate>, id: string) => r.seats.find((s) => s.applicantId === id);

describe("allocate (rules)", () => {
  it("gives each applicant their first preference district with space, earliest application first", () => {
    const centres = [C("D1-A", 1, 1), C("D2-A", 2, 5)];
    const early = A([1, 2, 3], { appliedAt: "2026-01-01T00:00:00Z" });
    const late = A([1, 2, 3], { appliedAt: "2026-01-02T00:00:00Z" });
    const r = allocate(centres, [late, early], 1);
    expect(seatOf(r, early.id)?.centreCode).toBe("D1-A");
    expect(seatOf(r, late.id)?.centreCode).toBe("D2-A");
    expect(seatOf(r, late.id)?.outsidePreference).toBe(false);
  });

  it("places accessibility candidates first, on ground-floor seats, even if they applied later", () => {
    const centres = [C("D1-A", 1, 2, 1)];
    const general = A([1, 2, 3], { appliedAt: "2026-01-01T00:00:00Z" });
    const disabled = A([1, 2, 3], { appliedAt: "2026-01-05T00:00:00Z", needsGroundFloor: true });
    const r = allocate(centres, [general, disabled], 1);
    expect(seatOf(r, disabled.id)).toMatchObject({ centreCode: "D1-A", seatType: "ground" });
    expect(seatOf(r, general.id)).toMatchObject({ seatType: "general" });
  });

  it("an accessibility candidate is never given a general seat; they go to a ground seat elsewhere, flagged", () => {
    const centres = [C("D1-A", 1, 10, 0), C("D9-A", 9, 10, 1)];
    const a = A([1, 2, 3], { needsGroundFloor: true });
    const r = allocate(centres, [a], 1);
    expect(seatOf(r, a.id)).toMatchObject({ centreCode: "D9-A", seatType: "ground", outsidePreference: true });
  });

  it("a scribe candidate needs a ground seat and a scribe slot", () => {
    const centres = [C("D1-A", 1, 5, 5, 0), C("D1-B", 1, 5, 5, 1)];
    const a = A([1, 2, 3], { needsScribe: true });
    expect(seatOf(allocate(centres, [a], 1), a.id)).toMatchObject({ centreCode: "D1-B", seatType: "ground" });
  });

  it("general candidates use general seats before ground seats, then ground seats when general run out", () => {
    const centres = [C("D1-A", 1, 2, 1)];
    const x = A([1, 2, 3]);
    const y = A([1, 2, 3]);
    const r = allocate(centres, [x, y], 1);
    expect(seatOf(r, x.id)?.seatType).toBe("general");
    expect(seatOf(r, y.id)?.seatType).toBe("ground");
  });

  it("fills shifts in order within a centre, centres in code order within a district", () => {
    const centres = [C("D1-B", 1, 1), C("D1-A", 1, 1)];
    const r = allocate(centres, [A([1, 2, 3]), A([1, 2, 3]), A([1, 2, 3])], 2);
    expect(r.seats.map((s) => `${s.centreCode}/${s.shift}`)).toEqual(["D1-A/1", "D1-A/2", "D1-B/1"]);
  });

  it("falls back to the lowest-numbered district with space, flagged, and reports applicants who cannot be seated", () => {
    const centres = [C("D7-A", 7, 1), C("D4-A", 4, 1)];
    const a = A([1, 2, 3]);
    const b = A([1, 2, 3]);
    const c = A([1, 2, 3]);
    const r = allocate(centres, [a, b, c], 1);
    expect(seatOf(r, a.id)).toMatchObject({ centreCode: "D4-A", outsidePreference: true });
    expect(seatOf(r, b.id)).toMatchObject({ centreCode: "D7-A", outsidePreference: true });
    expect(r.unallocated).toEqual([c.id]);
  });

  it("falls back to the district nearest their first preference (by district number; ties go to the lower number)", () => {
    const centres = [C("D4-A", 4, 1), C("D9-A", 9, 1), C("D11-A", 11, 1), C("D20-A", 20, 1)];
    const a = A([10, 30, 29]); // no centres in 10, 30, 29 → 9 and 11 are both 1 away → 9
    const b = A([10, 30, 29]); // 9 taken → 11
    const c = A([10, 30, 29]); // → 4 (6 away) before 20 (10 away)
    const r = allocate(centres, [a, b, c], 1);
    expect([a, b, c].map((x) => seatOf(r, x.id)?.centreCode)).toEqual(["D9-A", "D11-A", "D4-A"]);
  });
});

describe("allocate (properties: invariants 2 and 3)", () => {
  const world = fc.record({
    centres: fc.uniqueArray(
      fc.record({
        code: fc.string({ minLength: 1, maxLength: 4 }),
        district: fc.integer({ min: 1, max: 5 }),
        seatsPerShift: fc.integer({ min: 0, max: 6 }),
        ground: fc.integer({ min: 0, max: 6 }),
        scribe: fc.integer({ min: 0, max: 3 }),
      }),
      { selector: (c) => c.code, maxLength: 8 },
    ).map((cs) => cs.map((c) => C(c.code, c.district, c.seatsPerShift, Math.min(c.ground, c.seatsPerShift), c.scribe))),
    applicants: fc.uniqueArray(
      fc.record({
        id: fc.uuid(),
        appliedAt: fc.integer({ min: 0, max: 50 }).map((s) => `2026-01-01T00:00:${String(s).padStart(2, "0")}Z`),
        prefs: fc.uniqueArray(fc.integer({ min: 1, max: 6 }), { minLength: 3, maxLength: 3 }) as fc.Arbitrary<[number, number, number]>,
        needsGroundFloor: fc.boolean(),
        needsScribe: fc.boolean(),
      }),
      { selector: (a) => a.id, maxLength: 60 },
    ),
    shifts: fc.integer({ min: 1, max: 3 }),
  });

  it("never overfills, seats each applicant at most once, meets every accessibility need, and accounts for everyone", () => {
    fc.assert(fc.property(world, ({ centres, applicants, shifts }) => {
      const r = allocate(centres, applicants, shifts);
      const byCentre = new Map(centres.map((c) => [c.code, c]));
      const used = new Map<string, { all: number; ground: number; scribe: number }>();
      const needs = new Map(applicants.map((a) => [a.id, a]));
      for (const s of r.seats) {
        const c = byCentre.get(s.centreCode)!;
        expect(s.shift).toBeGreaterThanOrEqual(1);
        expect(s.shift).toBeLessThanOrEqual(shifts);
        const k = `${s.centreCode}/${s.shift}`;
        const u = used.get(k) ?? { all: 0, ground: 0, scribe: 0 };
        u.all++;
        if (s.seatType === "ground") u.ground++;
        const a = needs.get(s.applicantId)!;
        if (a.needsScribe) u.scribe++;
        if (a.needsGroundFloor || a.needsScribe) expect(s.seatType).toBe("ground");
        used.set(k, u);
        expect(u.all).toBeLessThanOrEqual(c.seatsPerShift);
        expect(u.ground).toBeLessThanOrEqual(c.groundSeatsPerShift);
        expect(u.scribe).toBeLessThanOrEqual(c.scribeSlotsPerShift);
      }
      const ids = r.seats.map((s) => s.applicantId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(new Set([...ids, ...r.unallocated]).size).toBe(applicants.length);
      expect(ids.length + r.unallocated.length).toBe(applicants.length);
    }), { numRuns: 1500 });
  });

  it("an unallocated applicant means no seat they could use was left free", () => {
    fc.assert(fc.property(world, ({ centres, applicants, shifts }) => {
      const r = allocate(centres, applicants, shifts);
      const free = (c: Centre, shift: number) => {
        const here = r.seats.filter((s) => s.centreCode === c.code && s.shift === shift);
        const ground = here.filter((s) => s.seatType === "ground").length;
        const scribe = here.filter((s) => applicants.find((a) => a.id === s.applicantId)!.needsScribe).length;
        return { all: c.seatsPerShift - here.length, ground: c.groundSeatsPerShift - ground, scribe: c.scribeSlotsPerShift - scribe };
      };
      for (const id of r.unallocated) {
        const a = applicants.find((x) => x.id === id)!;
        for (const c of centres) for (let sh = 1; sh <= shifts; sh++) {
          const f = free(c, sh);
          if (a.needsScribe) expect(f.ground > 0 && f.scribe > 0 && f.all > 0).toBe(false);
          else if (a.needsGroundFloor) expect(f.ground > 0 && f.all > 0).toBe(false);
          else expect(f.all > 0).toBe(false);
        }
      }
    }), { numRuns: 1000 });
  });

  it("does not depend on input order (same data → identical result)", () => {
    fc.assert(fc.property(world, fc.integer(), ({ centres, applicants, shifts }, seed) => {
      const shuffle = <T>(xs: T[]) => {
        const out = [...xs];
        let s = seed >>> 0;
        for (let i = out.length - 1; i > 0; i--) { s = (s * 1664525 + 1013904223) >>> 0; const j = s % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
        return out;
      };
      const a = allocate(centres, applicants, shifts);
      const b = allocate(shuffle(centres), shuffle(applicants), shifts);
      expect(b).toEqual(a);
    }), { numRuns: 1000 });
  });
});

describe("allocate (scale: 9 lakh applicants, 450 centres)", () => {
  it("allocates 900,000 applicants without overfilling, deterministically", () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const centres: Centre[] = [];
    for (let i = 0; i < 450; i++) {
      const seats = 200 + Math.floor(rnd() * 1001);
      centres.push(C(`C${String(i).padStart(3, "0")}`, (i % 30) + 1, seats, Math.floor(seats * 0.25), 5));
    }
    const applicants: Applicant[] = [];
    for (let i = 0; i < 900_000; i++) {
      const d1 = 1 + Math.floor(rnd() * 30);
      const d2 = (d1 % 30) + 1;
      const d3 = (d2 % 30) + 1;
      applicants.push({
        id: `app-${String(i).padStart(7, "0")}`,
        appliedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
        prefs: [d1, d2, d3],
        needsGroundFloor: rnd() < 0.01,
        needsScribe: rnd() < 0.001,
      });
    }
    const t0 = Date.now();
    const r1 = allocate(centres, applicants, 3);
    const elapsed = Date.now() - t0;
    const r2 = allocate(centres, applicants, 3);
    const capacity = centres.reduce((s, c) => s + c.seatsPerShift * 3, 0);
    expect(r1.seats.length + r1.unallocated.length).toBe(900_000);
    expect(r1.seats.length).toBe(Math.min(900_000, capacity));
    expect(r2.outputHash).toBe(r1.outputHash);
    const used = new Map<string, number>();
    for (const s of r1.seats) used.set(`${s.centreCode}/${s.shift}`, (used.get(`${s.centreCode}/${s.shift}`) ?? 0) + 1);
    for (const c of centres) for (let sh = 1; sh <= 3; sh++) expect(used.get(`${c.code}/${sh}`) ?? 0).toBeLessThanOrEqual(c.seatsPerShift);
    console.log(`allocate(900k) took ${elapsed} ms; capacity ${capacity}; seated ${r1.seats.length}; outside preference ${r1.seats.filter((s) => s.outsidePreference).length}`);
    expect(elapsed).toBeLessThan(15_000);
  }, 120_000);
});
