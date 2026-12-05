import { appendOutbox, makeEvent, type Clock, type Db, type Logger, type Redis, type Tx } from "@ph/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { campaigns, messages, recipients } from "./schema.js";

/** Tried in this order: WhatsApp is fast enough for the 30-minute window, SMS is the fallback. */
export const CHANNELS = ["whatsapp", "sms"] as const;
export type Channel = (typeof CHANNELS)[number];
export type Status = "queued" | "sent" | "delivered" | "failed";
export interface Row { channel: Channel; status: Status; statusAt: Date }

/** Vendor refusals (5xx, network) before a message counts as failed and the other channel is tried. */
export const MAX_ATTEMPTS = 3;
export const CHUNK = 100;

export interface Deps {
  db: Db; clock: Clock; log: Logger; redis: Redis;
  resultsUrl: string;
  /** Where vendors POST delivery receipts: `${receiptUrl}/${channel}`. */
  receiptUrl: string;
  vendors: Record<Channel, { url: string; ratePerSec: number }>;
  /** A sent message with no receipt after this long is given up on; a failed one is retried after it. */
  timeoutMs: number;
}

/**
 * The decision for one candidate, from their messages for one campaign: what to send next, or
 * null (reached, or wait). A channel is only ever sent once: a new row is made only for a channel
 * with no row, and only a `failed` row (the vendor never accepted it) is sent again, under its
 * same id, which the vendor dedupes. A `sent` row is never sent again: it may still arrive late.
 */
export function nextStep(rows: Row[], now: Date, timeoutMs: number): { channel: Channel; retry: boolean } | null {
  if (rows.some((r) => r.status === "delivered")) return null;
  const expired = (r: Row) => now.getTime() - r.statusAt.getTime() >= timeoutMs;
  for (const channel of CHANNELS) {
    const r = rows.find((x) => x.channel === channel);
    if (!r) return { channel, retry: false };
    if (r.status === "queued" || (r.status === "sent" && !expired(r))) return null; // in flight: wait
  }
  // Every channel tried and none reached them: retry a vendor that refused, once it had time to recover.
  const failed = CHANNELS.find((c) => rows.some((r) => r.channel === c && r.status === "failed" && expired(r)));
  return failed ? { channel: failed, retry: true } : null;
}

export const campaignText = (exam: string, revision: number) =>
  `ParikshaHub: your ${exam} result${revision > 1 ? ` (revision ${revision})` : ""} is published. Check it with your application id.`;

/** Creates a campaign (no-op if the key exists). With candidate ids it is ready at once; else the worker pages them from results. */
export async function createCampaign(tx: Tx, d: Pick<Deps, "clock">, c: { key: string; exam: string; revision: number; publishAt: Date; candidateIds?: string[] }) {
  const made = await tx.insert(campaigns).values({
    key: c.key, exam: c.exam, revision: c.revision, publishAt: c.publishAt,
    status: c.candidateIds ? "enqueued" : "enqueuing", createdAt: d.clock.now(),
  }).onConflictDoNothing().returning({ key: campaigns.key });
  if (!made.length) return false;
  if (c.candidateIds) {
    for (let i = 0; i < c.candidateIds.length; i += 5_000) {
      await tx.insert(recipients).values(c.candidateIds.slice(i, i + 5_000).map((candidateId) => ({ campaignKey: c.key, candidateId }))).onConflictDoNothing();
    }
  } else {
    await appendOutbox(tx, makeEvent({ type: "notification.campaign-requested", version: 1, aggregateId: c.key, producer: "notification", payload: { key: c.key } }, d.clock));
  }
  return true;
}

/**
 * Pages the campaign's candidates from results into `recipients`, advancing the cursor in the same
 * transaction as each page (a crash resumes). Sending is the sweeper's job, after publishAt.
 */
export async function enqueueCampaign(d: Deps, key: string) {
  for (;;) {
    const [c] = await d.db.select().from(campaigns).where(eq(campaigns.key, key));
    if (!c || c.status !== "enqueuing") return;
    const qs = new URLSearchParams({ limit: "10000", ...(c.cursor ? { after: c.cursor } : {}) });
    const url = `${d.resultsUrl}/internal/results/${encodeURIComponent(c.exam)}/revisions/${c.revision}/candidates?${qs}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`GET ${url} → ${r.status}`);
    const page = (await r.json()) as { candidateIds: string[]; next: string | null };
    await d.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(campaigns).where(eq(campaigns.key, key)).for("update");
      if (!locked || locked.cursor !== c.cursor) return; // another delivery advanced it; re-read
      if (page.candidateIds.length) {
        await tx.insert(recipients).values(page.candidateIds.map((candidateId) => ({ campaignKey: key, candidateId }))).onConflictDoNothing();
      }
      await tx.update(campaigns).set({
        cursor: page.candidateIds.at(-1) ?? locked.cursor, ...(page.next ? {} : { status: "enqueued" }),
      }).where(eq(campaigns.key, key));
    });
    if (!page.next) return;
  }
}

const SWEEP_BATCH = 5_000;

/**
 * One pass over every published campaign: find candidates who need a next step (first message,
 * fallback after a missing receipt, or a retry), record the messages and write their send jobs,
 * all in one transaction. The SQL filter is `nextStep` restated for two channels, so a pass reads
 * only candidates that need something; `nextStep` then picks the channel.
 */
export async function sweep(d: Deps): Promise<number> {
  const now = d.clock.now();
  const cutoff = new Date(now.getTime() - d.timeoutMs).toISOString();
  const due = await d.db.select({ key: campaigns.key }).from(campaigns)
    .where(and(inArray(campaigns.status, ["enqueuing", "enqueued"]), sql`${campaigns.publishAt} <= ${now.toISOString()}`));
  let queued = 0;
  for (const { key } of due) {
    for (;;) {
      const n = await d.db.transaction(async (tx) => {
        // One sweeper per campaign at a time, across worker replicas.
        const [c] = await tx.select().from(campaigns).where(eq(campaigns.key, key)).for("update", { skipLocked: true });
        if (!c || c.status === "done") return 0;
        const { rows } = await tx.execute<{ candidate_id: string; rows: { channel: Channel; status: Status; statusAt: string }[] }>(sql`
          select r.candidate_id,
                 coalesce(json_agg(json_build_object('channel', m.channel, 'status', m.status, 'statusAt', m.status_at)) filter (where m.id is not null), '[]') as rows
          from recipients r left join messages m on m.campaign_key = r.campaign_key and m.candidate_id = r.candidate_id
          where r.campaign_key = ${key}
          group by r.candidate_id
          having not bool_or(coalesce(m.status in ('delivered', 'queued'), false))
             and not bool_or(coalesce(m.status = 'sent' and m.status_at > ${cutoff}, false))
             and (count(m.id) < ${CHANNELS.length} or bool_or(coalesce(m.status = 'failed' and m.status_at <= ${cutoff}, false)))
          limit ${SWEEP_BATCH}`);
        const fresh: { candidateId: string; channel: Channel }[] = [];
        const retry: { candidateId: string; channel: Channel }[] = [];
        for (const r of rows) {
          const step = nextStep(r.rows.map((x) => ({ ...x, statusAt: new Date(x.statusAt) })), now, d.timeoutMs);
          if (step) (step.retry ? retry : fresh).push({ candidateId: r.candidate_id, channel: step.channel });
        }
        const ids: { id: string; channel: string }[] = [];
        if (fresh.length) {
          ids.push(...await tx.insert(messages).values(fresh.map((f) => ({ ...f, campaignKey: key, status: "queued", statusAt: now })))
            .onConflictDoNothing().returning({ id: messages.id, channel: messages.channel }));
        }
        for (const channel of CHANNELS) {
          const who = retry.filter((r) => r.channel === channel).map((r) => r.candidateId);
          if (!who.length) continue;
          ids.push(...await tx.update(messages).set({ status: "queued", attempts: 0, statusAt: now })
            .where(and(eq(messages.campaignKey, key), eq(messages.channel, channel), eq(messages.status, "failed"), inArray(messages.candidateId, who)))
            .returning({ id: messages.id, channel: messages.channel }));
        }
        const events = [];
        for (const channel of CHANNELS) {
          const list = ids.filter((m) => m.channel === channel).map((m) => m.id);
          for (let i = 0; i < list.length; i += CHUNK) {
            events.push(makeEvent({ type: "notification.send-requested", version: 1, aggregateId: key, producer: "notification",
              payload: { campaignKey: key, channel, messageIds: list.slice(i, i + CHUNK) } }, d.clock));
          }
        }
        await appendOutbox(tx, events);
        if (!rows.length && c.status === "enqueued") {
          // Done when nothing is in flight and no unreached candidate has a channel left to retry.
          const { rows: busy } = await tx.execute(sql`
            select 1 from messages m where m.campaign_key = ${key} and (m.status = 'queued' or (m.status = 'sent' and m.status_at > ${cutoff})
              or (m.status = 'failed' and not exists (select 1 from messages x where x.campaign_key = m.campaign_key and x.candidate_id = m.candidate_id and x.status = 'delivered')))
            limit 1`);
          if (!busy.length) await tx.update(campaigns).set({ status: "done" }).where(eq(campaigns.key, key));
        }
        queued += ids.length;
        return rows.length;
      });
      if (n < SWEEP_BATCH) break;
    }
  }
  return queued;
}

/**
 * Shared token bucket in Redis (all worker replicas together stay under the vendor's rate). Returns
 * 0 when a token was taken, else the ms to wait. Burst is a tenth of a second, so a full bucket
 * never exceeds the vendor's per-second limit.
 */
const BUCKET = `
local rate = tonumber(ARGV[1]); local cap = math.max(1, rate / 10)
local t = redis.call('TIME'); local now = t[1] * 1000 + t[2] / 1000
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = math.min(cap, (tonumber(b[1]) or cap) + (now - (tonumber(b[2]) or now)) * rate / 1000)
local wait = 0
if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) * 1000 / rate) end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], 60000)
return wait`;

export async function takeToken(redis: Redis, channel: Channel, ratePerSec: number) {
  for (;;) {
    const wait = Number(await redis.eval(BUCKET, 1, `notify:bucket:${channel}`, ratePerSec));
    if (wait === 0) return;
    await new Promise((r) => setTimeout(r, wait));
  }
}

/**
 * Sends one chunk of queued messages on one channel, each at the shared rate. Accepted → `sent`.
 * Throttled (429) → left queued, not counted. Refused (5xx, network) → one attempt counted, and
 * `failed` after MAX_ATTEMPTS. Throws while any message is still queued, so the broker retries the
 * chunk with back-off: the messages wait in the database, never lost.
 */
export async function sendChunk(d: Deps, campaignKey: string, channel: Channel, messageIds: string[]) {
  const [c] = await d.db.select().from(campaigns).where(eq(campaigns.key, campaignKey));
  if (!c) throw new Error(`unknown campaign ${campaignKey}`);
  const todo = await d.db.select({ id: messages.id, candidateId: messages.candidateId }).from(messages)
    .where(and(inArray(messages.id, messageIds), eq(messages.channel, channel), eq(messages.status, "queued")));
  const v = d.vendors[channel];
  const text = campaignText(c.exam, c.revision);
  const results = await Promise.all(todo.map(async (m) => {
    await takeToken(d.redis, channel, v.ratePerSec);
    try {
      const r = await fetch(`${v.url}/send`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
        // No real contact data in this system: the candidate id stands in for the phone number.
        body: JSON.stringify({ id: m.id, to: m.candidateId, text, callbackUrl: `${d.receiptUrl}/${channel}` }),
      });
      return { id: m.id, outcome: r.status === 202 ? "sent" : r.status === 429 ? "throttled" : "refused" } as const;
    } catch {
      return { id: m.id, outcome: "refused" } as const;
    }
  }));
  const now = d.clock.now();
  const ids = (o: string) => results.filter((r) => r.outcome === o).map((r) => r.id);
  const sent = ids("sent"), refused = ids("refused"), throttled = ids("throttled");
  // `status = 'queued'` guards: a receipt may already have marked the message delivered.
  if (sent.length) {
    await d.db.update(messages).set({ status: "sent", statusAt: now, attempts: sql`${messages.attempts} + 1` })
      .where(and(inArray(messages.id, sent), eq(messages.status, "queued")));
  }
  let stillQueued = throttled.length;
  if (refused.length) {
    const r = await d.db.update(messages).set({
      attempts: sql`${messages.attempts} + 1`,
      status: sql`case when ${messages.attempts} + 1 >= ${MAX_ATTEMPTS} then 'failed' else 'queued' end`,
      statusAt: now,
    }).where(and(inArray(messages.id, refused), eq(messages.status, "queued"))).returning({ status: messages.status });
    stillQueued += r.filter((x) => x.status === "queued").length;
  }
  if (refused.length || throttled.length) d.log.warn({ campaignKey, channel, sent: sent.length, refused: refused.length, throttled: throttled.length }, "vendor did not take every message");
  if (stillQueued) throw new Error(`${stillQueued} ${channel} messages not accepted yet; retrying with back-off`);
}

/** A vendor delivery receipt. Idempotent: a repeated or late receipt changes nothing more. */
export async function applyReceipt(d: Pick<Deps, "db" | "clock">, channel: Channel, id: string) {
  const r = await d.db.update(messages).set({ status: "delivered", statusAt: d.clock.now() })
    .where(and(eq(messages.id, id), eq(messages.channel, channel), sql`${messages.status} <> 'delivered'`)).returning({ id: messages.id });
  return r.length === 1;
}

export async function campaignStats(db: Db, key: string) {
  const [c] = await db.select().from(campaigns).where(eq(campaigns.key, key));
  if (!c) return undefined;
  const { rows } = await db.execute<{ channel: Channel; status: Status; n: number }>(sql`
    select channel, status, count(*)::int as n from messages where campaign_key = ${key} group by 1, 2`);
  const { rows: [t] } = await db.execute<{ recipients: number; unreached: number }>(sql`
    select count(*)::int as recipients,
           count(*) filter (where not exists (select 1 from messages m where m.campaign_key = r.campaign_key and m.candidate_id = r.candidate_id and m.status = 'delivered'))::int as unreached
    from recipients r where r.campaign_key = ${key}`);
  const channels: Record<string, Record<string, number>> = {};
  for (const ch of CHANNELS) channels[ch] = { queued: 0, sent: 0, delivered: 0, failed: 0 };
  for (const r of rows) channels[r.channel]![r.status] = r.n;
  return { key, exam: c.exam, revision: c.revision, publishAt: c.publishAt, status: c.status, recipients: t!.recipients, unreached: t!.unreached, channels };
}
