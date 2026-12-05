import { createHash } from "node:crypto";
import { appendOutbox, CorruptSheetError, decodeSheet, HttpError, makeEvent, type Clock, type Db, type Logger, type ObjectStore, type SheetMarks } from "@ph/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { alerts, answerKeys, normalisations, normalisedMarks, rescoreChunks, rescores, scores, sheets } from "./schema.js";
import { normalise, score, type Key } from "./score.js";

export interface Deps { db: Db; clock: Clock; log: Logger; objects: ObjectStore; afterScored?: (n: number) => Promise<void> }
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Q = Db | Tx;

export const RESCORE_CHUNK = 1000;

/**
 * Per-(exam, shift) lock. Scoring a sheet takes it shared; publishing a key takes it exclusive.
 * So a sheet is either committed before a new key (and the re-score enumerates it) or scored against it.
 */
const lockShift = (tx: Tx, exam: string, shift: number, shared: boolean) =>
  shared ? tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext(${`score:${exam}:${shift}`}))`)
    : tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`score:${exam}:${shift}`}))`);

export async function latestKey(q: Q, exam: string, shift: number) {
  const [k] = await q.select().from(answerKeys).where(and(eq(answerKeys.exam, exam), eq(answerKeys.shift, shift)))
    .orderBy(desc(answerKeys.version)).limit(1);
  return k;
}

async function insertScores(tx: Tx, d: Deps, rows: { sheetId: string; sheetVersion: number; exam: string; shift: number; marks: string[] }[], key: { version: number; answers: Key }) {
  if (!rows.length) return 0;
  const out = await tx.insert(scores).values(rows.map((r) => ({
    sheetId: r.sheetId, sheetVersion: r.sheetVersion, keyVersion: key.version, exam: r.exam, shift: r.shift,
    ...score(r.marks, key.answers), scoredAt: d.clock.now(),
  }))).onConflictDoNothing().returning({ id: scores.sheetId });
  return out.length;
}

export type SheetReceived = { sheetId: string; sheetVersion: number; exam: string; shift: number; objectKey: string };

/**
 * A sheet arrived from scan. Read its marks; a corrupt image is set aside and reported, never retried
 * forever (it must not block what is behind it); a sheet with unreadable marks goes to people; the rest
 * is scored against the shift's current key. An older or equal version than the one held is ignored.
 */
export async function onSheetReceived(d: Deps, p: SheetReceived) {
  const bytes = await d.objects.get(p.objectKey);
  if (!bytes) throw new Error(`sheet image ${p.objectKey} missing from object storage`); // transient: retry
  let read: SheetMarks | undefined, problem: string | undefined;
  try { read = decodeSheet(bytes); } catch (err) { if (err instanceof CorruptSheetError) problem = err.message; else throw err; }
  if (read && read.sheetId !== p.sheetId) problem = `image is for sheet ${read.sheetId}`;
  if (read && read.shift !== p.shift) problem = `sheet says shift ${read.shift}, its batch says shift ${p.shift}`;
  const status = problem ? "corrupt" : read!.marks.includes("?") ? "needs_review" : "read";
  await d.db.transaction(async (tx) => {
    await lockShift(tx, p.exam, p.shift, true);
    const [cur] = await tx.select({ v: sheets.sheetVersion }).from(sheets).where(eq(sheets.sheetId, p.sheetId)).for("update");
    if (cur && cur.v >= p.sheetVersion) return;
    const row = {
      sheetId: p.sheetId, sheetVersion: p.sheetVersion, exam: p.exam, shift: p.shift, candidateId: problem ? null : read!.candidateId,
      objectKey: p.objectKey, status, machineMarks: read?.marks ?? null, marks: status === "read" ? read!.marks : null,
      reviewer: null, updatedAt: d.clock.now(),
    } as const;
    // Two versions of a new sheet can both see no row above; only a newer version may overwrite.
    const won = await tx.insert(sheets).values(row)
      .onConflictDoUpdate({ target: sheets.sheetId, set: row, setWhere: sql`${sheets.sheetVersion} < excluded.sheet_version` })
      .returning({ v: sheets.sheetVersion });
    if (!won.length) return;
    if (problem) {
      await tx.insert(alerts).values({ exam: p.exam, sheetId: p.sheetId, sheetVersion: p.sheetVersion, kind: "corrupt-sheet", detail: problem, createdAt: d.clock.now() })
        .onConflictDoNothing();
      d.log.error({ sheetId: p.sheetId, exam: p.exam, problem }, "ALERT: corrupt sheet image set aside; needs a rescan");
      return;
    }
    const key = status === "read" ? await latestKey(tx, p.exam, p.shift) : undefined;
    if (key) await insertScores(tx, d, [{ ...p, marks: read!.marks }], key);
  });
}

/** A person resolves an unreadable sheet. Idempotent for the same marks. */
export async function submitReview(d: Deps, sheetId: string, marks: string[], reviewer: string) {
  const [s] = await d.db.select().from(sheets).where(eq(sheets.sheetId, sheetId));
  if (!s) throw new HttpError(404, "no such sheet");
  if (s.status === "corrupt") throw new HttpError(409, "corrupt sheets are rescanned, not reviewed");
  if (marks.length !== s.machineMarks!.length) throw new HttpError(400, `expected ${s.machineMarks!.length} marks`);
  return d.db.transaction(async (tx) => {
    await lockShift(tx, s.exam, s.shift, true);
    const [cur] = await tx.select().from(sheets).where(eq(sheets.sheetId, sheetId)).for("update");
    if (cur!.sheetVersion !== s.sheetVersion) throw new HttpError(409, "the sheet was replaced; review it again");
    if (cur!.status === "read") {
      if (JSON.stringify(cur!.marks) === JSON.stringify(marks)) return { sheetId, status: "read" };
      throw new HttpError(409, "this sheet was already resolved with other marks");
    }
    await tx.update(sheets).set({ status: "read", marks, reviewer, updatedAt: d.clock.now() }).where(eq(sheets.sheetId, sheetId));
    const key = await latestKey(tx, cur!.exam, cur!.shift);
    if (key) await insertScores(tx, d, [{ ...cur!, marks }], key);
    return { sheetId, status: "read" };
  }).then(async (r) => {
    // Scenario 8: normalisation waited for people; the last resolved review lets it run.
    const { rows: [o] } = await d.db.execute<{ n: number }>(sql`select count(*)::int as n from sheets where exam = ${s.exam} and status = 'needs_review'`);
    if (o!.n === 0) await maybeNormalise(d, s.exam).catch((err) => d.log.warn({ err, exam: s.exam }, "normalisation after review deferred"));
    return r;
  });
}

/** Publish a key version (provisional, then revised). Always triggers a (re-)score of the shift. */
export async function publishKey(d: Deps, exam: string, shift: number, answers: Key, reason: string) {
  return d.db.transaction(async (tx) => {
    await lockShift(tx, exam, shift, false);
    const last = await latestKey(tx, exam, shift);
    // The paper does not change: a revision changes or drops questions, never adds or removes them.
    if (last && last.answers.length !== answers.length) throw new HttpError(400, `the shift's key has ${last.answers.length} questions; a revision must too`);
    const version = (last?.version ?? 0) + 1;
    await tx.insert(answerKeys).values({ exam, shift, version, answers, reason, publishedAt: d.clock.now() });
    await appendOutbox(tx, makeEvent({ type: "answer-key.published", version: 1, aggregateId: `${exam}:${shift}`, producer: "scoring",
      payload: { exam, shift, keyVersion: version } }, d.clock));
    return { version };
  });
}

/** Turn a key publication into chunk jobs over every readable sheet of the shift. Once per key version. */
export async function onKeyPublished(d: Deps, exam: string, shift: number, keyVersion: number) {
  const latest = await latestKey(d.db, exam, shift);
  if (latest && latest.version > keyVersion) return; // a newer key's re-score covers it
  const ids = (await d.db.select({ id: sheets.sheetId }).from(sheets)
    .where(and(eq(sheets.exam, exam), eq(sheets.shift, shift), eq(sheets.status, "read"))).orderBy(sheets.sheetId)).map((r) => r.id);
  const created = await d.db.transaction(async (tx) => {
    const chunks = Math.ceil(ids.length / RESCORE_CHUNK);
    const [row] = await tx.insert(rescores).values({ exam, shift, keyVersion, total: ids.length, chunks, startedAt: d.clock.now() }).onConflictDoNothing().returning();
    if (!row) return false;
    const jobs = [];
    for (let i = 0; i < ids.length; i += RESCORE_CHUNK) {
      jobs.push(makeEvent({ type: "scoring.rescore-requested", version: 1, aggregateId: `${exam}:${shift}`, producer: "scoring",
        payload: { exam, shift, keyVersion, chunk: i / RESCORE_CHUNK, sheetIds: ids.slice(i, i + RESCORE_CHUNK) } }, d.clock));
    }
    if (jobs.length) await appendOutbox(tx, jobs);
    return true;
  });
  if (created && ids.length === 0) await maybeNormalise(d, exam, { refreshOnly: true });
}

/** Score one chunk against one key version. Idempotent per (sheet version, key version), so a crash is just a redelivery. */
export async function rescoreChunk(d: Deps, exam: string, shift: number, keyVersion: number, sheetIds: string[], chunk: number) {
  const [key] = await d.db.select().from(answerKeys)
    .where(and(eq(answerKeys.exam, exam), eq(answerKeys.shift, shift), eq(answerKeys.version, keyVersion)));
  if (!key) throw new Error(`key ${exam}/${shift}/v${keyVersion} not found`);
  let made = 0;
  for (let i = 0; i < sheetIds.length; i += 100) {
    const rows = await d.db.select().from(sheets).where(and(inArray(sheets.sheetId, sheetIds.slice(i, i + 100)), eq(sheets.status, "read"))).orderBy(sheets.sheetId);
    made += await d.db.transaction((tx) => insertScores(tx, d, rows.map((r) => ({ ...r, marks: r.marks! })), key));
    await d.afterScored?.(rows.length);
  }
  // Progress by finished chunks (a redelivered chunk counts once). Only the last chunk goes on to the
  // exam-wide normalisation check, which itself copes with sheets that changed status meanwhile.
  await d.db.insert(rescoreChunks).values({ exam, shift, keyVersion, chunk }).onConflictDoNothing();
  const [r] = await d.db.select({ chunks: rescores.chunks }).from(rescores)
    .where(and(eq(rescores.exam, exam), eq(rescores.shift, shift), eq(rescores.keyVersion, keyVersion)));
  const { rows: [c] } = await d.db.execute<{ n: number }>(sql`
    select count(*)::int as n from rescore_chunks where exam = ${exam} and shift = ${shift} and key_version = ${keyVersion}`);
  if (r && c!.n >= r.chunks) await maybeNormalise(d, exam, { retryIfBusy: true, refreshOnly: true });
  return made;
}

/**
 * Normalise automatically once nothing is pending; "not yet" is a normal outcome here.
 * refreshOnly: key and re-score triggers only refresh an existing normalisation. The first one comes from the
 * last resolved review or an explicit request, so sheets still arriving are never normalised as v1.
 */
export async function maybeNormalise(d: Deps, exam: string, o: { retryIfBusy?: boolean; refreshOnly?: boolean } = {}) {
  if (o.refreshOnly && !(await d.db.select({ v: normalisations.version }).from(normalisations).where(eq(normalisations.exam, exam)).limit(1)).length) return;
  try {
    // Busy usually means a run that started a moment ago and may not see our change: wait it out briefly.
    let r;
    for (let attempt = 1; ; attempt++) {
      try { r = await normaliseExam(d, exam); break; } catch (err) {
        if (!(err instanceof HttpError && err.message === BUSY) || attempt === 8) throw err;
        await new Promise((res) => setTimeout(res, 150 * attempt));
      }
    }
    if (r.created) d.log.info({ exam, version: r.version }, "normalisation recomputed");
  } catch (err) {
    // Busy: another normalisation is running and may not see this chunk's scores; retry the message.
    if (err instanceof HttpError && err.status === 409 && err.message === BUSY && o.retryIfBusy) throw new Error(BUSY);
    if (err instanceof HttpError && err.status === 409) return d.log.info({ exam, why: err.message }, "normalisation not yet");
    throw err;
  }
}
const BUSY = "normalisation in progress";

/** What a normalisation of the exam would be computed from right now, and its hash (the publication gate re-checks it). */
export async function examInputs(q: Q, exam: string, keys?: Map<number, number>) {
  keys ??= await currentKeys(q, exam);
  const { rows } = await q.execute<{ sheet_id: string; sheet_version: number; candidate_id: string; shift: number; key_version: number; raw: number; wrong: number }>(sql`
    select s.sheet_id, s.sheet_version, s.candidate_id, s.shift, c.key_version, c.raw, c.wrong from sheets s
    join scores c on c.sheet_id = s.sheet_id and c.sheet_version = s.sheet_version
      and c.key_version = (select max(version) from answer_keys k where k.exam = s.exam and k.shift = s.shift)
    where s.exam = ${exam} and s.status = 'read' order by s.sheet_id`);
  const keyVersions = Object.fromEntries([...keys].map(([s, v]) => [String(s), v]));
  const inputsHash = createHash("sha256").update(JSON.stringify([keyVersions, rows.map((r) => [r.sheet_id, r.sheet_version, r.raw])])).digest("hex");
  return { rows, keyVersions, inputsHash };
}

/** Current key version per shift of an exam. */
export async function currentKeys(q: Q, exam: string) {
  const { rows } = await q.execute<{ shift: number; version: number }>(sql`
    select distinct on (shift) shift, version from answer_keys where exam = ${exam} order by shift, version desc`);
  return new Map(rows.map((r) => [Number(r.shift), Number(r.version)]));
}

/** Readable sheets with no score against their shift's current key (the re-score is not finished). */
export async function pendingScores(q: Q, exam: string, shift?: number, keyVersion?: number) {
  const { rows } = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from sheets s
    left join lateral (select max(version) as v from answer_keys k where k.exam = s.exam and k.shift = s.shift) k on true
    where s.exam = ${exam} and s.status = 'read' ${shift ? sql`and s.shift = ${shift}` : sql``}
      and not exists (select 1 from scores c where c.sheet_id = s.sheet_id and c.sheet_version = s.sheet_version
        and c.key_version = ${keyVersion ?? sql`k.v`})`);
  return rows[0]!.n;
}

/**
 * Scenario 8 decision: raw scoring never waits for people, but normalisation must. A shift's mean and
 * standard deviation depend on every sheet in it, so normalising before reviews finish would give
 * different marks to everyone later. Re-running with unchanged inputs returns the existing version.
 */
export async function normaliseExam(d: Deps, exam: string) {
  // One snapshot (REPEATABLE READ) for every check and the rows: a key or sheet change committed
  // mid-way cannot make the population and the recorded key versions disagree.
  return d.db.transaction(async (tx) => {
    const { rows: [l] } = await tx.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext(${`normalise:${exam}`})) as ok`);
    if (!l!.ok) throw new HttpError(409, BUSY);
    const [{ open }] = (await tx.execute<{ open: number }>(sql`select count(*)::int as open from sheets where exam = ${exam} and status = 'needs_review'`)).rows as [{ open: number }];
    if (open > 0) throw new HttpError(409, `${open} sheet(s) still await manual review`);
    const keys = await currentKeys(tx, exam);
    const { rows: noKey } = await tx.execute<{ shift: number }>(sql`select distinct shift from sheets where exam = ${exam} and status = 'read'`);
    for (const r of noKey) if (!keys.has(Number(r.shift))) throw new HttpError(409, `shift ${r.shift} has no answer key`);
    const pending = await pendingScores(tx, exam);
    if (pending > 0) throw new HttpError(409, `re-scoring in progress: ${pending} sheet(s) not yet scored against the current key`);
    const { rows, keyVersions, inputsHash } = await examInputs(tx, exam, keys);
    if (!rows.length) throw new HttpError(409, "no scored sheets");
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.candidate_id)) throw new HttpError(409, `candidate ${r.candidate_id} has more than one sheet; resolve before normalising`);
      seen.add(r.candidate_id);
    }
    const [last] = await tx.select().from(normalisations).where(eq(normalisations.exam, exam)).orderBy(desc(normalisations.version)).limit(1);
    const sample = { candidateId: rows[0]!.candidate_id };
    if (last?.inputsHash === inputsHash) return { version: last.version, created: false, sample };
    const n = normalise(rows.map((r) => ({ id: r.candidate_id, shift: Number(r.shift), raw: Number(r.raw) })));
    const version = (last?.version ?? 0) + 1;
    const { rows: [corrupt] } = await tx.execute<{ n: number }>(sql`select count(*)::int as n from sheets where exam = ${exam} and status = 'corrupt'`);
    await tx.insert(normalisations).values({ exam, version, keyVersions, stats: n.stats, excluded: { corrupt: corrupt!.n }, inputsHash, createdAt: d.clock.now() });
    for (let i = 0; i < rows.length; i += 5000) {
      await tx.insert(normalisedMarks).values(rows.slice(i, i + 5000).map((r) => ({
        exam, version, candidateId: r.candidate_id, sheetId: r.sheet_id, sheetVersion: r.sheet_version, shift: Number(r.shift),
        keyVersion: Number(r.key_version), raw: Number(r.raw), wrong: Number(r.wrong), normalised: n.marks.get(r.candidate_id)!,
      })));
    }
    await appendOutbox(tx, makeEvent({ type: "normalisation.computed", version: 1, aggregateId: exam, producer: "scoring",
      payload: { exam, normalisationVersion: version, keyVersions, candidates: rows.length } }, d.clock));
    return { version, created: true, sample };
  }, { isolationLevel: "repeatable read" }).catch((err: { cause?: { code?: string }; code?: string }) => {
    // A normalisation committed between our snapshot and our lock took this version number.
    if ((err.cause?.code ?? err.code) === "23505") throw new HttpError(409, BUSY);
    throw err;
  });
}

const points = (q: Key[number] | undefined, m: string) =>
  !q ? 0 : q.dropped ? 1 : m === "" ? 0 : m.length === 1 && q.accept.includes(m) ? 1 : -0.25;

/** Invariant 5 + scenario 10: the candidate's current mark, its full lineage, and why it changed. */
export async function candidateTrace(d: Deps, exam: string, candidateId: string) {
  const history = await d.db.select().from(normalisedMarks)
    .where(and(eq(normalisedMarks.exam, exam), eq(normalisedMarks.candidateId, candidateId))).orderBy(normalisedMarks.version);
  const cur = history.at(-1);
  if (!cur) throw new HttpError(404, "no normalised mark for this candidate yet");
  const [sheet] = await d.db.select().from(sheets).where(eq(sheets.sheetId, cur.sheetId));
  // Why the mark changed since the previous normalisation: the key, the sheet, or (neither) the statistics.
  const prev = history.at(-2);
  const reasons: { kind: string; from?: number; to?: number }[] = [];
  let changes: { question: number; change: string; marked: string; before: number; after: number }[] = [];
  if (prev && prev.sheetVersion !== cur.sheetVersion) reasons.push({ kind: "sheet replaced", from: prev.sheetVersion, to: cur.sheetVersion });
  if (prev && prev.keyVersion !== cur.keyVersion) {
    reasons.push({ kind: "answer key revised", from: prev.keyVersion, to: cur.keyVersion });
    const keyOf = async (v: number) => (await d.db.select().from(answerKeys)
      .where(and(eq(answerKeys.exam, exam), eq(answerKeys.shift, cur.shift), eq(answerKeys.version, v))))[0]!.answers;
    const [a, b] = [await keyOf(prev.keyVersion), await keyOf(cur.keyVersion)];
    const marks = sheet?.sheetVersion === cur.sheetVersion ? sheet.marks ?? [] : [];
    // Per question with the current sheet's marks (a replaced sheet is reported above, separately).
    changes = b.flatMap((q, i) => {
      if (JSON.stringify(a[i]) === JSON.stringify(q)) return [];
      return [{ question: i + 1, change: q.dropped ? "dropped" : "answer changed", marked: marks[i] ?? "",
        before: points(a[i], marks[i] ?? ""), after: points(q, marks[i] ?? "") }];
    });
  }
  if (prev && !reasons.length && prev.normalised !== cur.normalised) reasons.push({ kind: "shift or overall statistics changed" });
  const view = (h: typeof cur) => ({ normalisationVersion: h.version, keyVersion: h.keyVersion, sheetId: h.sheetId, sheetVersion: h.sheetVersion, raw: h.raw, normalised: h.normalised });
  return {
    candidateId, exam, shift: cur.shift,
    current: { ...view(cur), sheetObjectKey: sheet?.objectKey },
    history: history.map(view),
    reasons,
    changes,
  };
}
