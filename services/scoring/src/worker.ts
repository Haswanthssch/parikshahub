import { PoisonMessageError } from "@ph/shared";
import { z } from "zod";
import { bootScoring } from "./deps.js";
import { onObjectionPaid } from "./objections.js";
import { onKeyPublished, onSheetReceived, rescoreChunk } from "./scoring.js";

/**
 * Scoring worker (scale with --scale scoring-worker=N). Consumes:
 * - scoring.sheet-received: read marks, score, set aside corrupt or unreadable sheets;
 * - scoring.key-published: turn a key version into re-score chunk jobs;
 * - scoring.rescore: score a chunk against a key version (idempotent), then normalise when nothing is pending;
 * - scoring.objection-paid: an objection's fee is settled (applies its question's decision if already made).
 */
const { svc, deps } = await bootScoring("scoring-worker", Number(process.env.PORT ?? 4025));
const FAULT = "faults:scoring-worker:crashAfter";

// Scenario 11 fault switch: crash after N sheets re-scored.
let scored = 0;
deps.afterScored = async (n) => {
  scored += n;
  const after = Number(await svc.redis.get(FAULT));
  if (after > 0 && scored >= after && (await svc.redis.del(FAULT)) === 1) {
    await svc.redis.incr("faults:scoring-worker:crashes");
    svc.log.warn({ scored }, "fault switch: crashing scoring worker now");
    process.exit(1);
  }
};

const parse = <T>(s: z.ZodType<T>, v: unknown, what: string) => {
  const p = s.safeParse(v);
  if (!p.success) throw new PoisonMessageError(`bad ${what}: ${p.error.message}`);
  return p.data;
};
const Sheet = z.object({ sheetId: z.string(), sheetVersion: z.number().int().min(1), exam: z.string(), shift: z.number().int(), objectKey: z.string() });
const KeyPublished = z.object({ exam: z.string(), shift: z.number().int(), keyVersion: z.number().int() });
const Rescore = KeyPublished.extend({ chunk: z.number().int().min(0), sheetIds: z.array(z.string()).min(1) });

await svc.broker.consume("scoring.sheet-received", async (e) => onSheetReceived(deps, parse(Sheet, e.payload, "sheet.received")));
await svc.broker.consume("scoring.key-published", async (e) => {
  const p = parse(KeyPublished, e.payload, "answer-key.published");
  await onKeyPublished(deps, p.exam, p.shift, p.keyVersion);
}, { prefetch: 1, handlerTimeoutMs: 10 * 60_000 });
await svc.broker.consume("scoring.rescore", async (e) => {
  const p = parse(Rescore, e.payload, "rescore");
  const made = await rescoreChunk(deps, p.exam, p.shift, p.keyVersion, p.sheetIds, p.chunk);
  svc.log.info({ exam: p.exam, shift: p.shift, keyVersion: p.keyVersion, sheets: p.sheetIds.length, made }, "re-score chunk done");
}, { prefetch: 4, handlerTimeoutMs: 10 * 60_000 });

const ObjectionPaid = z.object({ objectionId: z.uuid(), attemptId: z.uuid() });
await svc.broker.consume("scoring.objection-paid", async (e) => onObjectionPaid(deps, parse(ObjectionPaid, e.payload, "objection-fee.settled")));

svc.listen();
