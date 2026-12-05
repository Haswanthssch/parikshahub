import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eventually, http, mobile, REG } from "./helpers.js";

const tag = randomUUID().slice(0, 6);
const code = `AAA-GUARD-${tag}`; // sorts before seeded centre codes, so it is chosen first in district 30

describe("C2 review fixes: centre changes cannot undercut a current allocation", () => {
  it("I1: lowering a centre below what the current allocation already seats there is refused; raising is fine", async () => {
    // A centre in a district nobody prefers is filled only by fallback, so make it the only centre with
    // room for an accessibility candidate in district 30 (dedicated tiny world).
    expect((await http("PUT", `${REG}/admin/centres`, { centres: [{ code, district: 30, seatsPerShift: 3, groundSeatsPerShift: 3, scribeSlotsPerShift: 1 }] })).status).toBe(200);
    const ids = Array.from({ length: 3 }, () => randomUUID());
    await http("POST", `${REG}/admin/applications/bulk`, {
      applicants: ids.map((id, i) => ({
        id, fullName: `Guard ${i}`, mobile: mobile(), dob: "2000-01-01", appliedAt: "2020-01-01T00:00:0" + i + ".000Z",
        districtPrefs: [30, 29, 28], needsGroundFloor: true, needsScribe: false, feeWaiver: true,
      })),
    });
    await eventually(async () => {
      const r = await Promise.all(ids.map((id) => http("GET", `${REG}/applications/${id}`)));
      return r.every((x) => x.json?.feeSettled);
    }, 30000, "settled");
    const runId = (await http("POST", `${REG}/admin/allocation/runs`, {})).json.runId;
    await eventually(async () => (await http("GET", `${REG}/admin/allocation/runs/${runId}`)).json.status === "completed", 120000, "run");
    const seat = (await http("GET", `${REG}/applications/${ids[0]}/seat`)).json;
    // Earlier runs of this test may have left other AAA-GUARD centres; use the one actually chosen.
    expect(seat.centreCode).toMatch(/^AAA-GUARD-/);
    const used = seat.centreCode as string;

    const lower = await http("PUT", `${REG}/admin/centres`, { centres: [{ code: used, district: 30, seatsPerShift: 0, groundSeatsPerShift: 0, scribeSlotsPerShift: 1 }] });
    expect(lower.status).toBe(409);
    const moveDistrict = await http("PUT", `${REG}/admin/centres`, { centres: [{ code: used, district: 29, seatsPerShift: 3, groundSeatsPerShift: 3, scribeSlotsPerShift: 1 }] });
    expect(moveDistrict.status).toBe(409);
    const raise = await http("PUT", `${REG}/admin/centres`, { centres: [{ code: used, district: 30, seatsPerShift: 10, groundSeatsPerShift: 5, scribeSlotsPerShift: 1 }] });
    expect(raise.status).toBe(200);
    const check = (await http("GET", `${REG}/admin/allocation/runs/${runId}`)).json.check;
    expect(check).toMatchObject({ overfilledByRecount: 0 });
  }, 180_000);
});
