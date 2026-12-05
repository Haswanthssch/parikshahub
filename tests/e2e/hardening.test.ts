import { randomUUID } from "node:crypto";
import { connectBroker, createLogger, makeEvent } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { eventually, http, REG } from "./helpers.js";

const AMQP_URL = process.env.AMQP_URL ?? "amqp://ph:ph@localhost:5672";

describe("H0: no silent message loss", () => {
  it("a fee.settled that arrives before its application is retried, not lost", async () => {
    const id = randomUUID();
    const broker = await connectBroker(AMQP_URL, createLogger("test"), () => {});
    await broker.publish(makeEvent({ type: "fee.settled", version: 1, aggregateId: id, producer: "test", payload: { applicantId: id, method: "payment" } }));
    await broker.close();
    await new Promise((r) => setTimeout(r, 500)); // the event is processed first
    await http("POST", `${REG}/admin/applications/bulk`, { applicants: [{
      id, fullName: "Early Event", dob: "2000-01-01", appliedAt: "2026-09-01T00:00:00.000Z",
      districtPrefs: [1, 2, 3], needsGroundFloor: false, needsScribe: false, feeWaiver: false,
    }] });
    await eventually(async () => (await http("GET", `${REG}/applications/${id}`)).json?.feeSettled === true, 20000, "fee settled after retry");
  }, 30_000);
});
