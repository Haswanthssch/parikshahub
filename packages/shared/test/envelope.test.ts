import { describe, expect, it } from "vitest";
import { makeEvent, parseEnvelope, PoisonMessageError, routingKey } from "../src/envelope.js";
import { runWithTrace } from "../src/trace.js";

const base = { type: "application.submitted", version: 1, aggregateId: "a-1", producer: "registration", payload: { x: 1 } };

describe("envelope", () => {
  it("takes traceId from the current trace context", () => {
    const e = runWithTrace("t-1", () => makeEvent(base));
    expect(e.traceId).toBe("t-1");
    expect(e.eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(e.causationId).toBeNull();
  });

  it("builds routing key from type and version", () => {
    expect(routingKey(makeEvent(base))).toBe("application.submitted.v1");
  });

  it("round-trips through parseEnvelope", () => {
    const e = makeEvent(base);
    expect(parseEnvelope(Buffer.from(JSON.stringify(e)))).toEqual(e);
  });

  it("rejects non-JSON as poison", () => {
    expect(() => parseEnvelope(Buffer.from("not json"))).toThrow(PoisonMessageError);
  });

  it("rejects JSON missing required fields as poison", () => {
    expect(() => parseEnvelope(Buffer.from(JSON.stringify({ type: "x" })))).toThrow(PoisonMessageError);
  });
});
