import { idempotent, PoisonMessageError } from "@ph/shared";
import { z } from "zod";
import { bootNotification } from "./deps.js";
import { CHANNELS, createCampaign, enqueueCampaign, sendChunk, sweep } from "./notify.js";

/**
 * Notification worker (scale with --scale notification-worker=N). Consumes:
 * - notification.result-published: a published result becomes a campaign (key `result:<exam>:<revision>`);
 * - notification.campaign: pages the campaign's candidates in from results;
 * - notification.send: sends a chunk of messages on one channel at the shared vendor rate.
 * A sweeper (settable clock) starts sending at publishAt and falls back to the other channel
 * when no receipt came within the timeout.
 */
const { svc, deps } = await bootNotification("notification-worker", Number(process.env.PORT ?? 4027));

const parse = <T>(s: z.ZodType<T>, v: unknown, what: string) => {
  const p = s.safeParse(v);
  if (!p.success) throw new PoisonMessageError(`bad ${what}: ${p.error.message}`);
  return p.data;
};
const Published = z.object({ exam: z.string().regex(/^[\w.-]{1,40}$/), revision: z.number().int().min(1), publishAt: z.iso.datetime({ offset: true }), reason: z.string() });
const Send = z.object({ campaignKey: z.string(), channel: z.enum(CHANNELS), messageIds: z.array(z.uuid()).min(1) });

await svc.broker.consume("notification.result-published", idempotent(svc.db, "notification.result-published", async (e, tx) => {
  const p = parse(Published, e.payload, "result.published");
  await createCampaign(tx, deps, { key: `result:${p.exam}:${p.revision}`, exam: p.exam, revision: p.revision, publishAt: new Date(p.publishAt) });
}));
await svc.broker.consume("notification.campaign", async (e) => {
  await enqueueCampaign(deps, parse(z.object({ key: z.string() }), e.payload, "campaign-requested").key);
}, { prefetch: 1, handlerTimeoutMs: 10 * 60_000 });
// Prefetch bounds the work in hand: when a vendor slows, chunks wait in the queue, not in memory.
await svc.broker.consume("notification.send", async (e) => {
  const p = parse(Send, e.payload, "send-requested");
  await sendChunk(deps, p.campaignKey, p.channel, p.messageIds);
}, { prefetch: 8, maxAttempts: 20, handlerTimeoutMs: 5 * 60_000 });

const SWEEP_MS = Number(process.env.NOTIFY_SWEEP_MS ?? 1000);
const loop = async () => {
  try {
    const n = await sweep(deps);
    if (n) svc.log.info({ queued: n }, "sweep queued messages");
  } catch (err) {
    svc.log.error({ err }, "sweep failed");
  }
  setTimeout(loop, SWEEP_MS).unref();
};
void loop();

svc.listen();
