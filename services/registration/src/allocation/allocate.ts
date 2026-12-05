import { createHash } from "node:crypto";

export type Centre = { code: string; district: number; seatsPerShift: number; groundSeatsPerShift: number; scribeSlotsPerShift: number };
export type Applicant = { id: string; appliedAt: string; prefs: [number, number, number]; needsGroundFloor: boolean; needsScribe: boolean };
export type Seat = { applicantId: string; centreCode: string; shift: number; seatType: "ground" | "general"; outsidePreference: boolean };
export type AllocationResult = { seats: Seat[]; unallocated: string[]; outputHash: string };

/** Remaining capacity of one (centre, shift). Ground seats are part of the centre's seats. */
type Slot = { centreCode: string; shift: number; general: number; ground: number; scribe: number };
type Need = "general" | "ground" | "groundScribe";

const fits: Record<Need | "groundAny", (s: Slot) => boolean> = {
  general: (s) => s.general > 0,
  ground: (s) => s.ground > 0,
  groundAny: (s) => s.ground > 0,
  groundScribe: (s) => s.ground > 0 && s.scribe > 0,
};

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Deterministic seat allocation (invariants 2 and 3).
 *
 * 1. Accessibility candidates (ground floor or scribe) first, then everyone else.
 * 2. Within a pass: by application time, then application id (a total order, so input order never matters).
 * 3. Each candidate takes their first preference district that has a suitable seat; inside a district
 *    the lowest centre code and lowest shift with space. General candidates use general seats first.
 * 4. No seat in any preference: the district nearest the first preference with space, by district
 *    number, ties to the lower number (flagged outsidePreference). None at all: unallocated, recorded
 *    per applicant for manual action (Algohire, 5 Dec: move nearby or flag; never silently drop).
 *
 * Capacity only ever decreases, so "the first slot that fits" never moves backwards: one cursor per
 * (district, need) makes the whole run O(applicants + slots).
 */
export function allocate(centres: Centre[], applicants: Applicant[], shifts = 3): AllocationResult {
  const slotsByDistrict = new Map<number, Slot[]>();
  for (const c of [...centres].sort((a, b) => byString(a.code, b.code))) {
    const ground = Math.max(0, Math.min(c.groundSeatsPerShift, c.seatsPerShift));
    for (let shift = 1; shift <= shifts; shift++) {
      const list = slotsByDistrict.get(c.district) ?? [];
      list.push({ centreCode: c.code, shift, general: Math.max(0, c.seatsPerShift - ground), ground, scribe: Math.max(0, c.scribeSlotsPerShift) });
      slotsByDistrict.set(c.district, list);
    }
  }
  const districts = [...slotsByDistrict.keys()].sort((a, b) => a - b);
  const cursors = new Map<string, number>();

  const firstFit = (district: number, kind: keyof typeof fits): Slot | undefined => {
    const slots = slotsByDistrict.get(district);
    if (!slots) return undefined;
    const key = `${district}:${kind}`;
    let i = cursors.get(key) ?? 0;
    while (i < slots.length && !fits[kind](slots[i]!)) i++;
    cursors.set(key, i);
    return slots[i];
  };

  const take = (district: number, need: Need): { slot: Slot; seatType: Seat["seatType"] } | undefined => {
    if (need === "general") {
      const g = firstFit(district, "general");
      if (g) { g.general--; return { slot: g, seatType: "general" }; }
      const f = firstFit(district, "groundAny");
      if (f) { f.ground--; return { slot: f, seatType: "ground" }; }
      return undefined;
    }
    const s = firstFit(district, need);
    if (!s) return undefined;
    s.ground--;
    if (need === "groundScribe") s.scribe--;
    return { slot: s, seatType: "ground" };
  };

  const ordered = [...applicants].sort((a, b) => Date.parse(a.appliedAt) - Date.parse(b.appliedAt) || byString(a.id, b.id));
  const accessible = (a: Applicant) => a.needsGroundFloor || a.needsScribe;
  const seats: Seat[] = [];
  const unallocated: string[] = [];

  for (const pass of [ordered.filter(accessible), ordered.filter((a) => !accessible(a))]) {
    for (const a of pass) {
      const need: Need = a.needsScribe ? "groundScribe" : a.needsGroundFloor ? "ground" : "general";
      let got: ReturnType<typeof take>;
      let outsidePreference = false;
      for (const d of a.prefs) if ((got = take(d, need))) break;
      if (!got) {
        const home = a.prefs[0] ?? 0;
        const nearby = [...districts].sort((x, y) => Math.abs(x - home) - Math.abs(y - home) || x - y);
        for (const d of nearby) if ((got = take(d, need))) { outsidePreference = true; break; }
      }
      if (got) seats.push({ applicantId: a.id, centreCode: got.slot.centreCode, shift: got.slot.shift, seatType: got.seatType, outsidePreference });
      else unallocated.push(a.id);
    }
  }
  return { seats, unallocated, outputHash: hashAllocation(seats, unallocated) };
}

/** sha256 over the allocation in a canonical order: equal hashes mean byte-identical results. */
export function hashAllocation(seats: Seat[], unallocated: string[]): string {
  const h = createHash("sha256");
  for (const s of [...seats].sort((a, b) => byString(a.applicantId, b.applicantId))) {
    h.update(`${s.applicantId}|${s.centreCode}|${s.shift}|${s.seatType}|${s.outsidePreference ? 1 : 0}\n`);
  }
  for (const id of [...unallocated].sort(byString)) h.update(`${id}|-\n`);
  return h.digest("hex");
}
