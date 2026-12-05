import { idempotent, PoisonMessageError } from "@ph/shared";
import { z } from "zod";
import { enqueueRelease, generateBatch, onPhotoUpdated } from "./cards.js";
import { bootAdmitcard } from "./deps.js";

/**
 * Admit card worker (scale with --scale admitcard-worker=N). Consumes:
 * - admitcard.release: turn a release into chunk jobs (prefetch 1);
 * - admitcard.generate: priority queue of chunk / urgent jobs (prefetch 1, so an urgent job is next);
 * - admitcard.photo-updated: a changed photo becomes an urgent job.
 */
const { svc, deps } = await bootAdmitcard("admitcard-worker", Number(process.env.PORT ?? 4023));
const FAULT = "faults:admitcard-worker:crashAfter";

// Scenario 4 fault switch: crash after the Nth card upload, before it is committed.
let uploads = 0;
deps.beforeCommit = async () => {
  uploads++;
  const after = Number(await svc.redis.get(FAULT));
  if (after > 0 && uploads >= after && (await svc.redis.del(FAULT)) === 1) {
    await svc.redis.incr("faults:admitcard-worker:crashes");
    svc.log.warn({ uploads }, "fault switch: crashing admit card worker now");
    process.exit(1);
  }
};

const Release = z.object({ releaseId: z.uuid() });
const Generate = z.object({ releaseId: z.uuid(), applicantIds: z.array(z.uuid()).min(1) });
const Photo = z.object({ applicantId: z.uuid() });
const parse = <T>(s: z.ZodType<T>, v: unknown, what: string) => {
  const p = s.safeParse(v);
  if (!p.success) throw new PoisonMessageError(`bad ${what}: ${p.error.message}`);
  return p.data;
};

await svc.broker.consume("admitcard.release", async (e) => {
  await enqueueRelease(deps, parse(Release, e.payload, "release").releaseId);
}, { prefetch: 1, handlerTimeoutMs: 15 * 60_000 });

await svc.broker.consume("admitcard.generate", async (e) => {
  const p = parse(Generate, e.payload, "generate");
  const made = await generateBatch(deps, p.releaseId, p.applicantIds);
  svc.log.info({ applicants: p.applicantIds.length, made, priority: e.priority ?? 0 }, "admit card batch done");
}, { prefetch: 1, handlerTimeoutMs: 10 * 60_000 });

await svc.broker.consume("admitcard.photo-updated", idempotent(svc.db, "admitcard.photo-updated", async (e) => {
  await onPhotoUpdated(deps, parse(Photo, e.payload, "photo-updated").applicantId, e.eventId);
}));

svc.listen();
