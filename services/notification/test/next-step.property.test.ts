import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHANNELS, nextStep, type Channel, type Row } from "../src/notify.js";

type Outcome = "refuse" | "drop" | "deliver";
const T = 1_000;

describe("nextStep: fallback and dedupe decision (invariant 9)", () => {
  it("whatever each vendor does, a channel is accepted at most once, and the candidate is reached whenever some channel would deliver", () => {
    fc.assert(fc.property(
      // Per channel, the vendor's answer to each successive send (the last one repeats).
      fc.record({ whatsapp: fc.array(fc.constantFrom<Outcome>("refuse", "drop", "deliver"), { minLength: 1, maxLength: 4 }),
        sms: fc.array(fc.constantFrom<Outcome>("refuse", "drop", "deliver"), { minLength: 1, maxLength: 4 }) }),
      fc.array(fc.integer({ min: 0, max: 3 * T }), { minLength: 40, maxLength: 40 }),
      (vendor, gaps) => {
        const rows: Row[] = [];
        const tries: Record<Channel, number> = { whatsapp: 0, sms: 0 };
        const accepted: Record<Channel, number> = { whatsapp: 0, sms: 0 };
        const tick = (t: number) => {
          const step = nextStep(rows, new Date(t), T);
          if (!step) return;
          let row = rows.find((r) => r.channel === step.channel);
          if (step.retry) expect(row?.status).toBe("failed"); // only a refused message is sent again
          else expect(row).toBeUndefined(); // a new message only on an untried channel
          if (!row) rows.push(row = { channel: step.channel, status: "queued", statusAt: new Date(t) });
          const list = vendor[step.channel];
          const o = list[Math.min(tries[step.channel]++, list.length - 1)]!;
          if (o !== "refuse") accepted[step.channel]++;
          Object.assign(row, { status: o === "refuse" ? "failed" : o === "drop" ? "sent" : "delivered", statusAt: new Date(t) });
        };
        let t = 0;
        for (const gap of gaps) tick(t += gap); // gaps of 0 test "too early"
        for (let i = 0; i < 20; i++) tick(t += T); // then run on long enough to reach the end state
        for (const c of CHANNELS) expect(accepted[c]).toBeLessThanOrEqual(1); // never the same message twice on one channel
        // Reachable = some channel's first accepted answer is a delivery (an accepted message is never re-sent).
        const reachable = CHANNELS.some((c) => vendor[c].find((o) => o !== "refuse") === "deliver");
        expect(rows.some((r) => r.status === "delivered")).toBe(reachable);
      },
    ), { numRuns: 2_000 });
  });

  it("waits while a message is queued or a receipt may still come, and sends nothing after a delivery", () => {
    const at = (ms: number) => new Date(ms);
    expect(nextStep([], at(0), T)).toEqual({ channel: "whatsapp", retry: false });
    expect(nextStep([{ channel: "whatsapp", status: "queued", statusAt: at(0) }], at(10 * T), T)).toBeNull();
    expect(nextStep([{ channel: "whatsapp", status: "sent", statusAt: at(0) }], at(T - 1), T)).toBeNull();
    expect(nextStep([{ channel: "whatsapp", status: "sent", statusAt: at(0) }], at(T), T)).toEqual({ channel: "sms", retry: false });
    expect(nextStep([{ channel: "whatsapp", status: "failed", statusAt: at(0) }], at(0), T)).toEqual({ channel: "sms", retry: false });
    expect(nextStep([{ channel: "whatsapp", status: "failed", statusAt: at(0) }, { channel: "sms", status: "sent", statusAt: at(0) }], at(T), T))
      .toEqual({ channel: "whatsapp", retry: true });
    expect(nextStep([{ channel: "whatsapp", status: "sent", statusAt: at(0) }, { channel: "sms", status: "sent", statusAt: at(0) }], at(9 * T), T)).toBeNull();
    expect(nextStep([{ channel: "whatsapp", status: "delivered", statusAt: at(0) }], at(9 * T), T)).toBeNull();
  });
});
