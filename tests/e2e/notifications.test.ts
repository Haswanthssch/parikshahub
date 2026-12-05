import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { eventually, http, sleep } from "./helpers.js";

const NOTIFY = process.env.NOTIFICATION_URL ?? "http://localhost:4007";
const SMS = process.env.SIM_SMS_URL ?? "http://localhost:4102";
const WA = process.env.SIM_WA_URL ?? "http://localhost:4103";

const stats = async (key: string) => (await http("GET", `${NOTIFY}/admin/notifications/campaigns/${key}`)).json;
const start = (key: string, candidateIds: string[], publishAt?: string) =>
  http("POST", `${NOTIFY}/admin/notifications/campaigns`, { key, exam: "pariksha-2026", revision: 1, candidateIds, publishAt });
/** Invariant 9 oracle: each candidate appears at most once per vendor, and no message reached a phone twice. */
async function expectNoDuplicates(ids: string[]) {
  for (const url of [SMS, WA]) {
    const per = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 100) {
      const { json } = await http("GET", `${url}/sim/ledger?to=${ids.slice(i, i + 100).join(",")}`);
      for (const m of json.messages as { to: string; delivered: number }[]) {
        expect(m.delivered).toBeLessThanOrEqual(1);
        per.set(m.to, (per.get(m.to) ?? 0) + 1);
      }
    }
    for (const [to, n] of per) expect(n, `${to} on ${url}`).toBe(1);
  }
}
afterAll(async () => { await http("POST", `${SMS}/sim/reset`, {}); await http("POST", `${WA}/sim/reset`, {}); });

describe("N1: result notifications (scenario 13, invariant 9)", () => {
  it("WhatsApp down, SMS silently dropping 2%: SMS takes everyone, the unreached are found and reached on WhatsApp, nobody twice per channel", async () => {
    const key = `e2e-${randomUUID()}`;
    const ids = Array.from({ length: 300 }, () => randomUUID());
    await http("POST", `${WA}/sim/faults`, { down: true });
    await http("POST", `${SMS}/sim/faults`, { dropRate: 0.02 });
    expect((await start(key, ids)).status).toBe(201);

    // WhatsApp refuses three times → each candidate falls back to SMS (100/s, so about 3 s for 300).
    await eventually(async () => { const s = await stats(key); return s.channels.sms.sent + s.channels.sms.delivered === 300; }, 60_000, "all 300 on SMS");
    await http("POST", `${WA}/sim/faults`, { down: false });
    // No SMS receipt within the timeout (15 s in compose) → WhatsApp is retried for those candidates.
    const done = await eventually(async () => { const s = await stats(key); return s.unreached === 0 && s; }, 90_000, "everyone reached");
    expect(done.channels.sms.delivered + done.channels.whatsapp.delivered).toBeGreaterThanOrEqual(300);
    await expectNoDuplicates(ids);
  }, 180_000);

  it("WhatsApp with late receipts: everyone is reached on WhatsApp alone, and nothing is sent before publishAt", async () => {
    await http("POST", `${WA}/sim/faults`, { down: false, receiptDelayMs: [2_000, 10_000] });
    const later = `e2e-${randomUUID()}`;
    await start(later, [randomUUID()], new Date(Date.now() + 3_600_000).toISOString());
    const key = `e2e-${randomUUID()}`;
    const ids = Array.from({ length: 200 }, () => randomUUID());
    expect((await start(key, ids)).status).toBe(201);
    const done = await eventually(async () => { const s = await stats(key); return s.unreached === 0 && s; }, 60_000, "everyone reached");
    // Receipts came later than the sends, but inside the timeout: no SMS was needed.
    expect(done.channels).toMatchObject({ whatsapp: { delivered: 200 }, sms: { queued: 0, sent: 0, delivered: 0 } });
    await expectNoDuplicates(ids);
    await sleep(1_000);
    expect((await stats(later)).channels).toMatchObject({ whatsapp: { queued: 0, sent: 0, delivered: 0 } });
  }, 120_000);
});
