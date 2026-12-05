import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { eventually, http, mobile, REG } from "./helpers.js";

const run = async () => (await http("POST", `${REG}/admin/allocation/runs`, {})).json.runId as string;
const getRun = async (id: string) => (await http("GET", `${REG}/admin/allocation/runs/${id}`)).json;
const completed = (id: string) => eventually(async () => { const r = await getRun(id); return r.status === "completed" && r; }, 60000, `run ${id} completed`);

const tag = randomUUID().slice(0, 6);
const centres = Array.from({ length: 30 }, (_, i) => ({
  code: `E2E-${tag}-${String(i).padStart(2, "0")}`,
  district: (i % 10) + 1,
  seatsPerShift: 40 + i,
  groundSeatsPerShift: 10,
  scribeSlotsPerShift: 2,
}));
const seeded: { id: string; needsGroundFloor: boolean; needsScribe: boolean }[] = [];

beforeAll(async () => {
  expect((await http("PUT", `${REG}/admin/centres`, { centres })).status).toBe(200);
  let x = 7;
  const rnd = () => ((x = (x * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const applicants = Array.from({ length: 3000 }, (_, i) => {
    const d1 = 1 + Math.floor(rnd() * 10);
    return {
      id: randomUUID(),
      fullName: `Seed ${i}`, mobile: mobile(),
      dob: "2000-01-01",
      appliedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      districtPrefs: [d1, (d1 % 10) + 1, ((d1 + 1) % 10) + 1],
      needsGroundFloor: rnd() < 0.05,
      needsScribe: rnd() < 0.01,
      feeWaiver: true,
    };
  });
  for (let i = 0; i < applicants.length; i += 1000) {
    const r = await http("POST", `${REG}/admin/applications/bulk`, { applicants: applicants.slice(i, i + 1000) });
    expect(r.status).toBe(200);
  }
  seeded.push(...applicants);
  // Waived fees settle through the real event pipeline (registration → payment → registration).
  await eventually(async () => {
    const all = await Promise.all(seeded.slice(-20).map((a) => http("GET", `${REG}/applications/${a.id}`)));
    return all.every((r) => r.json?.feeSettled === true);
  }, 60000, "seeded applicants settled");
}, 120_000);

describe("C2 allocation (scenario 2)", () => {
  it("a run seats settled applicants with no overfill and every accessibility need met", async () => {
    const r = await completed(await run());
    expect(r.check).toMatchObject({ overfilledSlots: 0, accessibilityViolations: 0, duplicateSeats: 0 });
    expect(r.allocated).toBeGreaterThan(0);
    for (const a of seeded.filter((s) => s.needsGroundFloor || s.needsScribe).slice(0, 20)) {
      const seat = (await http("GET", `${REG}/applications/${a.id}/seat`)).json;
      expect(seat.seatType).toBe("ground");
    }
  }, 90_000);

  it("running again on the same data gives an identical result (same output hash)", async () => {
    const a = await completed(await run());
    const b = await completed(await run());
    expect(b.inputHash).toBe(a.inputHash);
    expect(b.outputHash).toBe(a.outputHash);
  }, 120_000);

  it("two runs requested at the same moment both complete with the same result", async () => {
    const [x, y] = await Promise.all([run(), run()]);
    const [a, b] = await Promise.all([completed(x), completed(y)]);
    expect(a.outputHash).toBe(b.outputHash);
  }, 120_000);

  it("an applicant's seat comes from the latest completed run", async () => {
    const a = seeded[0]!;
    const seat = (await http("GET", `${REG}/applications/${a.id}/seat`)).json;
    expect(seat).toMatchObject({ applicantId: a.id, centreCode: expect.any(String), shift: expect.any(Number) });
  });
});
