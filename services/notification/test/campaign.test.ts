import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createLogger, express, fixedClock, Redis, scratchDb } from "@ph/shared";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createVendorSim } from "../../../simulators/src/vendor.js";
import { applyReceipt, campaignStats, createCampaign, enqueueCampaign, sendChunk, sweep, type Channel, type Deps } from "../src/notify.js";

// A scratch copy of the notification schema: never the live DB (its relay would publish these events).
const { db, pool } = await scratchDb("notification_test", fileURLToPath(new URL("../drizzle", import.meta.url)));
const redis = new Redis(`${process.env.REDIS_URL ?? "redis://localhost:6379"}/1`); // db 1: not the live workers' buckets
const clock = fixedClock(new Date("2027-01-10T10:00:00Z"));
const servers: { close(): void }[] = [];
const listen = async (app: express.Express) => {
  const s = app.listen(0);
  servers.push(s);
  await new Promise((r) => s.once("listening", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
afterAll(async () => { servers.forEach((s) => s.close()); redis.disconnect(); await pool.end(); });

const sms = createVendorSim({ rate: 100, dropRate: 0.02, receiptDelayMs: [10, 50], down: false });
const wa = createVendorSim({ rate: 500, dropRate: 0, receiptDelayMs: [10, 50], down: false });
const receipts = express();
receipts.use(express.json());
receipts.post("/r/:channel", async (req, res) => void res.json({ applied: await applyReceipt({ db, clock }, req.params.channel as Channel, req.body.id) }));
const TIMEOUT = 60_000;
const d: Deps = {
  db, clock, redis, log: createLogger("notification-test"), resultsUrl: "",
  receiptUrl: `${await listen(receipts)}/r`, timeoutMs: TIMEOUT,
  vendors: { sms: { url: await listen(sms), ratePerSec: 100 }, whatsapp: { url: await listen(wa), ratePerSec: 500 } },
};
const call = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stands in for the broker: runs every unpublished send job once; a job that throws is retried next round. */
let retry: { campaignKey: string; channel: Channel; messageIds: string[] }[] = [];
async function runSendJobs() {
  const { rows } = await db.execute<{ envelope: { payload: (typeof retry)[number] } }>(sql`
    update outbox set published_at = now() where published_at is null and routing_key = 'notification.send-requested.v1' returning envelope`);
  const jobs = [...retry, ...rows.map((r) => r.envelope.payload)];
  retry = [];
  await Promise.all(jobs.map((j) => sendChunk(d, j.campaignKey, j.channel, j.messageIds).catch(() => retry.push(j))));
}
async function ledger(url: string, to: string[]) {
  return ((await (await fetch(`${url}/sim/ledger?to=${to.join(",")}`)).json()) as { messages: { to: string; delivered: number }[] }).messages;
}

describe("N1 notifications (invariant 9, scenario 13)", () => {
  it("WhatsApp down and SMS dropping silently: everyone is reached on some channel, nobody twice on one channel, nothing before publishAt", async () => {
    const key = `t-${randomUUID()}`;
    const ids = Array.from({ length: 300 }, () => randomUUID());
    const publishAt = new Date(clock.now().getTime() + 3_600_000);
    await db.transaction((tx) => createCampaign(tx, d, { key, exam: "pariksha-2026", revision: 1, publishAt, candidateIds: ids }));

    expect(await sweep(d)).toBe(0); // not published yet
    clock.set(publishAt);
    await call(`${d.vendors.whatsapp.url}/sim/faults`, { down: true });
    await call(`${d.vendors.sms.url}/sim/faults`, { dropRate: 0.05 });
    expect(await sweep(d)).toBe(300); // WhatsApp first

    for (let round = 0; round < 3; round++) await runSendJobs(); // refused three times → failed
    expect((await campaignStats(db, key))!.channels.whatsapp).toMatchObject({ failed: 300 });
    expect(await sweep(d)).toBe(300); // SMS fallback at once (WhatsApp refused, not just slow)
    await runSendJobs();
    await sleep(300); // SMS receipts
    const afterSms = (await campaignStats(db, key))!;
    expect(afterSms.channels.sms.delivered + afterSms.channels.sms.sent).toBe(300);

    // A silently dropped SMS has no receipt. Within the timeout nothing more is sent; after it,
    // WhatsApp (back up) is tried again under the same message id.
    await call(`${d.vendors.whatsapp.url}/sim/faults`, { down: false });
    expect(await sweep(d)).toBe(0);
    clock.set(new Date(clock.now().getTime() + TIMEOUT));
    expect(await sweep(d)).toBe(afterSms.unreached);
    await runSendJobs();
    await sleep(300);

    const s = (await campaignStats(db, key))!;
    expect(s.unreached).toBe(0);
    for (const url of [d.vendors.sms.url, d.vendors.whatsapp.url]) {
      const per = new Map<string, number>();
      for (const m of await ledger(url, ids)) per.set(m.to, (per.get(m.to) ?? 0) + 1);
      expect(Math.max(...per.values())).toBe(1); // one message per candidate per channel
    }
    expect(await sweep(d)).toBe(0);
    expect((await campaignStats(db, key))!.status).toBe("done"); // nothing in flight, nobody left to reach
  }, 60_000);

  it("a receipt is idempotent, and a published result's candidates are paged in from results", async () => {
    const key = `t-${randomUUID()}`;
    const ids = Array.from({ length: 25 }, (_, i) => `c-${String(i).padStart(3, "0")}-${key}`);
    const results = express();
    results.get("/internal/results/:exam/revisions/:rev/candidates", (req, res) => {
      const after = String(req.query.after ?? ""), limit = 10;
      const page = ids.filter((x) => x > after).slice(0, limit);
      res.json({ candidateIds: page, next: page.length === limit && page.at(-1) !== ids.at(-1) ? page.at(-1) : null });
    });
    const dd = { ...d, resultsUrl: await listen(results) };
    await db.transaction((tx) => createCampaign(tx, dd, { key, exam: "pariksha-2026", revision: 2, publishAt: clock.now() }));
    await enqueueCampaign(dd, key);
    await enqueueCampaign(dd, key); // redelivered: no-op
    expect((await campaignStats(db, key))!).toMatchObject({ recipients: 25, status: "enqueued" });

    expect(await sweep(dd)).toBe(25);
    await runSendJobs();
    await sleep(300);
    const [m] = (await db.execute<{ id: string }>(sql`select id from messages where campaign_key = ${key} limit 1`)).rows;
    expect(await applyReceipt(dd, "whatsapp", m!.id)).toBe(false); // already delivered: nothing changes
    expect((await campaignStats(db, key))!).toMatchObject({ unreached: 0, channels: { whatsapp: { delivered: 25 }, sms: { queued: 0, sent: 0 } } });
  }, 30_000);
});
