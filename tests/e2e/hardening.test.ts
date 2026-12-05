import { randomUUID } from "node:crypto";
import { connectBroker, createLogger, makeEvent } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { applicationBody, eventually, http, mobile, REG } from "./helpers.js";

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
      districtPrefs: [1, 2, 3], needsGroundFloor: false, needsScribe: false, feeWaiver: false, mobile: mobile(),
    }] });
    await eventually(async () => (await http("GET", `${REG}/applications/${id}`)).json?.feeSettled === true, 20000, "fee settled after retry");
  }, 30_000);
});

describe("H0: one application per candidate", () => {
  it("the same candidate (mobile) applying again with a new Idempotency-Key gets 409 and the existing id, not a second application", async () => {
    const body = applicationBody();
    const first = await http("POST", `${REG}/applications`, body, { "idempotency-key": randomUUID() });
    expect(first.status).toBe(201);
    const again = await http("POST", `${REG}/applications`, body, { "idempotency-key": randomUUID() });
    expect(again.status).toBe(409);
    expect(again.json.applicationId).toBe(first.json.id);
  });

  it("concurrent submissions by one candidate with different keys create exactly one application", async () => {
    const body = applicationBody();
    const rs = await Promise.all(Array.from({ length: 8 }, () => http("POST", `${REG}/applications`, body, { "idempotency-key": randomUUID() })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(7);
  });

  it("a mobile number that is not a 10-digit Indian mobile is rejected", async () => {
    const r = await http("POST", `${REG}/applications`, applicationBody({ mobile: "12345" }), { "idempotency-key": randomUUID() });
    expect(r.status).toBe(400);
  });
});
