import { randomUUID } from "node:crypto";
import { createDb, createLogger, fixedClock } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import type { GatewayClient } from "../src/gateway-client.js";
import { reconcileOnce } from "../src/payments.js";
import { paymentAttempts } from "../src/schema.js";

// Uses the payment database migrated by the running payment service.
const { db, pool } = createDb(`${process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433"}/payment`);
afterAll(() => pool.end());

describe("I4: reconciler copies share the work", () => {
  it("two reconcilers running at once ask the gateway about each stale attempt once, not twice", async () => {
    const applicantId = randomUUID();
    const old = new Date("2000-01-01T00:00:00Z"); // oldest first, so these are in the first batch
    const ids = (await db.insert(paymentAttempts).values(Array.from({ length: 5 }, () => ({
      applicantId, purpose: `test-${randomUUID()}`, amountPaise: 50000, status: "initiated", createdAt: old, updatedAt: old,
    }))).returning({ id: paymentAttempts.id })).map((r) => r.id);

    const calls = new Map<string, number>();
    const gateway = {
      status: async (id: string) => {
        calls.set(id, (calls.get(id) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 50));
        return { status: "pending" as const };
      },
    } as unknown as GatewayClient;
    const d = { db, clock: fixedClock(new Date()), log: createLogger("test"), gateway, callbackUrl: "http://x" };
    await Promise.all([reconcileOnce(d, 1000), reconcileOnce(d, 1000)]);
    expect(ids.map((id) => calls.get(id))).toEqual([1, 1, 1, 1, 1]);
  });
});
