import { randomUUID } from "node:crypto";
import { createDb, createLogger, fixedClock } from "@ph/shared";
import { eq } from "drizzle-orm";

import { afterAll, describe, expect, it } from "vitest";
import { handleRunRequest, MAX_RUN_ATTEMPTS } from "../src/allocation/store.js";
import { allocationRuns } from "../src/schema.js";

// Uses the registration database migrated by the running registration service.
const { db, pool } = createDb(`${process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433"}/registration`);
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
});
