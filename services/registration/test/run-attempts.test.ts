import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLogger, fixedClock, scratchDb } from "@ph/shared";
import { eq } from "drizzle-orm";

import { afterAll, describe, expect, it } from "vitest";
import { handleRunRequest, MAX_RUN_ATTEMPTS } from "../src/allocation/store.js";
import { allocationRuns } from "../src/schema.js";

// A scratch copy of the registration schema: never the live registration DB (its workers would act on these rows).
const { db, pool } = await scratchDb("registration_test", fileURLToPath(new URL("../drizzle", import.meta.url)));
afterAll(() => pool.end());
const deps = { db, clock: fixedClock(new Date("2027-01-01T00:00:00Z")), log: createLogger("test") };

describe("I2: a run that keeps failing or crashing ends as failed, not requested forever", () => {
  it("gives up after MAX_RUN_ATTEMPTS deliveries and records why", async () => {
    const id = randomUUID();
    await db.insert(allocationRuns).values({ id, status: "requested", requestedAt: new Date(), attempts: MAX_RUN_ATTEMPTS });
    await handleRunRequest(deps, id, null);
    const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, id));
    expect(run!.status).toBe("failed");
    expect(run!.error).toMatch(/attempts/);
  });

  it("counts each delivery before doing any work, so a crash mid-run still counts", async () => {
    const id = randomUUID();
    await db.insert(allocationRuns).values({ id, status: "requested", requestedAt: new Date(), attempts: 0 });
    await handleRunRequest(deps, id, null);
    const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, id));
    expect(run!.attempts).toBe(1);
    expect(run!.status).toBe("completed");
  }, 120_000);

  it("records every applicant it could not seat, with a reason, for manual action (nobody silently dropped)", async () => {
    // Scratch DB: start from known data.
    await pool.query("delete from unallocated; delete from allocations; delete from seat_usage; delete from applications; delete from centres");
    await pool.query(`insert into centres (code, district, seats_per_shift, ground_seats_per_shift, scribe_slots_per_shift) values ('U-1', 5, 1, 0, 0)`);
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]; // 1 seat × 3 shifts = 3 seats
    for (const [i, id] of ids.entries()) {
      await pool.query(`insert into applications (id, idempotency_key, full_name, mobile, dob, applied_at, district_prefs, needs_ground_floor, needs_scribe, fee_waiver, fee_settled)
        values ($1::uuid, $1::text, 'U', $2, '2000-01-01', $3, '{5,6,7}', false, false, true, true)`, [id, `90000000${i}${i}`, `2026-01-01T00:00:0${i}Z`]);
    }
    const id = randomUUID();
    await db.insert(allocationRuns).values({ id, status: "requested", requestedAt: new Date(), attempts: 0 });
    await handleRunRequest(deps, id, null);
    const rows = (await pool.query(`select applicant_id, reason from unallocated where run_id = $1`, [id])).rows;
    expect(rows).toEqual([{ applicant_id: ids[3], reason: expect.stringMatching(/no general seat/) }]);
  });
});
