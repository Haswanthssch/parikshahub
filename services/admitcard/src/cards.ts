import { appendOutbox, makeEvent, type Clock, type Db, type Logger, type ObjectStore } from "@ph/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { admitCards, cardRequests, releases } from "./schema.js";
import { cardId, renderCard, signToken, type CardData } from "./render.js";

/** Small chunks: an urgent job waits for at most one chunk per busy worker (prefetch 1). */
export const CHUNK = Number(process.env.ADMITCARD_CHUNK ?? 100);
export const BULK_PRIORITY = 1;
export const URGENT_PRIORITY = 10;

export interface Deps {
  db: Db; clock: Clock; log: Logger; objects: ObjectStore;
  registrationUrl: string; publicUrl: string; qrSecret: string;
  /** Test hook for scenario 4: called after a PDF is uploaded and before it is committed. */
  beforeCommit?: () => Promise<void>;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/json" } });
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${url} → ${r.status}`);
  return (await r.json()) as T;
}

/**
 * Enqueue a release: page through the run's seated applicants (from registration) and, per page,
 * in one transaction: record each card request, write the chunk events, advance the cursor.
 * A crash resumes from the cursor; requests are inserted with ON CONFLICT DO NOTHING.
 */
export async function enqueueRelease(d: Deps, releaseId: string) {
  for (;;) {
    const [rel] = await d.db.select().from(releases).where(eq(releases.id, releaseId));
    if (!rel || rel.status === "enqueued") return;
    const qs = new URLSearchParams({ limit: "10000", ...(rel.cursor ? { after: rel.cursor } : {}) });
    const page = await fetchJson<{ applicantIds: string[]; next: string | null }>(
      `${d.registrationUrl}/internal/allocation/runs/${rel.runId}/applicants?${qs}`);
    await d.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(releases).where(eq(releases.id, releaseId)).for("update");
      if (!locked || locked.cursor !== rel.cursor) return; // another delivery advanced it; re-read
      const ids = page.applicantIds;
      if (ids.length) {
        await tx.insert(cardRequests).values(ids.map((applicantId, i) => ({ releaseId, applicantId, seq: locked.total + i + 1, status: "queued" })))
          .onConflictDoNothing();
        const events = [];
        for (let i = 0; i < ids.length; i += CHUNK) {
          events.push(makeEvent({
            type: "admitcard.generate-requested", version: 1, aggregateId: releaseId, producer: "admitcard", priority: BULK_PRIORITY,
            payload: { releaseId, runId: locked.runId, applicantIds: ids.slice(i, i + CHUNK) },
          }, d.clock));
        }
        await appendOutbox(tx, events);
      }
      await tx.update(releases).set({
        total: locked.total + ids.length,
        cursor: ids.at(-1) ?? locked.cursor,
        ...(page.next ? {} : { status: "enqueued", enqueuedAt: d.clock.now() }),
      }).where(eq(releases.id, releaseId));
      if (!page.next) {
        // A newer release supersedes older ones: anyone no longer seated loses their card (invariant 8).
        await tx.execute(sql`
          update admit_cards c set status = 'revoked', replaced_at = ${d.clock.now().toISOString()}
          where c.status = 'valid' and c.release_seq < ${locked.seq}
            and not exists (select 1 from card_requests r where r.release_id = ${releaseId} and r.applicant_id = c.applicant_id)`);
      }
    });
    if (!page.next) return;
  }
}

/**
 * Generate (or confirm) the cards for a batch of applicants. Idempotent per card: the card id is
 * derived from its inputs, so a redelivered batch skips cards already committed, and a crash
 * between upload and commit re-uploads the same object and commits once.
 */
export async function generateBatch(d: Deps, releaseId: string, applicantIds: string[]) {
  const [rel] = await d.db.select().from(releases).where(eq(releases.id, releaseId));
  if (!rel) throw new Error(`release ${releaseId} not found`);
  const runId = rel.runId;
  const { cards } = await fetchJson<{ cards: CardData[] }>(`${d.registrationUrl}/internal/admit-data`, {
    method: "POST", body: JSON.stringify({ runId, applicantIds }),
  });
  const r = { runId, seq: rel.seq };
  let made = 0;
  const ready = new Map<string, number>(); // release id → requests settled in this batch
  const settled = (m: Map<string, number>) => { for (const [k, v] of m) ready.set(k, (ready.get(k) ?? 0) + v); };
  // Several cards at once: rendering, S3 and the DB overlap. Each card is still idempotent on its own.
  const queue = [...cards];
  const one = async () => { for (let c = queue.shift(); c; c = queue.shift()) if (await generateOne(d, r, c, settled)) made++; };
  await Promise.all(Array.from({ length: Number(process.env.ADMITCARD_CONCURRENCY ?? 8) }, one));
  // One progress update per batch: a per-card update of this single row serialised every worker.
  // Progress is approximate (a crash before this line undercounts); exact checks use card_requests.
  for (const [rid, n] of ready) await d.db.update(releases).set({ generated: sql`${releases.generated} + ${n}` }).where(eq(releases.id, rid));
  // Registration must return every applicant we asked for; a silent gap would stay queued forever.
  const got = new Set(cards.map((c) => c.applicantId));
  const lost = applicantIds.filter((id) => !got.has(id));
  if (lost.length) throw new Error(`registration returned no admit data for ${lost.length} applicant(s), e.g. ${lost[0]}`);
  return made;
}

/** Is the current valid card at least as new as the candidate card? (release order, then photo version) */
const notOlder = (cur: { releaseSeq: number; photoVersion: number; id: string }, seq: number, photoVersion: number, id: string) =>
  cur.releaseSeq > seq || (cur.releaseSeq === seq && (cur.id === id || cur.photoVersion > photoVersion));

async function generateOne(d: Deps, r: { runId: string; seq: number }, c: CardData, settled: (m: Map<string, number>) => void): Promise<boolean> {
  const runId = r.runId;
  {
    const id = cardId(runId, c);
    const [current] = await d.db.select({ id: admitCards.id, photoVersion: admitCards.photoVersion, releaseSeq: admitCards.releaseSeq }).from(admitCards)
      .where(and(eq(admitCards.applicantId, c.applicantId), eq(admitCards.status, "valid")));
    if (current && notOlder(current, r.seq, c.photoVersion, id)) {
      settled(await markReadyTx(d.db, c.applicantId)); // already done (or a newer card exists): just settle the request
      return false;
    }
    const photo = c.photoKey ? await d.objects.get(c.photoKey) : undefined;
    if (c.photoKey && !photo) throw new Error(`photo ${c.photoKey} missing from object storage`); // never print "photo pending" for a real photo
    const objectKey = `admit-cards/${c.applicantId}/${id}.pdf`;
    const pdf = await renderCard({ ...c, cardId: id, verifyUrl: `${d.publicUrl}/verify/${signToken(d.qrSecret, id)}` }, photo);
    await d.objects.put(objectKey, pdf, "application/pdf");
    await d.beforeCommit?.();
    return commitCard(d, r, c, id, objectKey, settled);
  }
}

async function commitCard(d: Deps, r: { runId: string; seq: number }, c: CardData, id: string, objectKey: string, settled: (m: Map<string, number>) => void): Promise<boolean> {
  const runId = r.runId;
  return d.db.transaction(async (tx) => {
    // One applicant at a time: an urgent reissue and a bulk chunk can race for the same candidate.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${c.applicantId}))`);
    const [current] = await tx.select().from(admitCards).where(and(eq(admitCards.applicantId, c.applicantId), eq(admitCards.status, "valid")));
    if (current && notOlder(current, r.seq, c.photoVersion, id)) return false;
    // The same card already exists but is no longer valid (revoked/replaced): never resurrect it.
    const [seen] = await tx.select({ id: admitCards.id }).from(admitCards).where(eq(admitCards.id, id));
    if (seen) return false;
    const now = d.clock.now();
    const [{ max }] = (await tx.execute<{ max: number }>(sql`select coalesce(max(version), 0)::int as max from admit_cards where applicant_id = ${c.applicantId}`)).rows as [{ max: number }];
    if (current) await tx.update(admitCards).set({ status: "replaced", replacedAt: now }).where(eq(admitCards.id, current.id));
    await tx.insert(admitCards).values({
      id, applicantId: c.applicantId, version: max + 1, runId, releaseSeq: r.seq, centreCode: c.centreCode, shift: c.shift,
      seatType: c.seatType, photoVersion: c.photoVersion, objectKey, status: "valid", createdAt: now,
    });
    const m = await markReadyTx(tx, c.applicantId);
    await appendOutbox(tx, makeEvent({
      type: "admitcard.issued", version: 1, aggregateId: c.applicantId, producer: "admitcard",
      payload: { applicantId: c.applicantId, cardId: id, version: max + 1, replacedCardId: current?.id ?? null },
    }, d.clock));
    return m;
  }).then((m) => { if (m === false) return false; settled(m); return true; });
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Settle this applicant's queued requests; returns how many moved queued → ready, per release. */
async function markReadyTx(tx: Tx | Db, applicantId: string): Promise<Map<string, number>> {
  const { rows } = await tx.execute<{ release_id: string }>(sql`
    update card_requests set status = 'ready' where applicant_id = ${applicantId} and status = 'queued' returning release_id`);
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.release_id, (m.get(r.release_id) ?? 0) + 1);
  return m;
}

/** A candidate's photo changed after release: regenerate just their card, ahead of the bulk run. */
export async function onPhotoUpdated(d: Deps, applicantId: string, causationId: string) {
  // The latest release that includes this candidate.
  const [req] = await d.db.select({ releaseId: releases.id, runId: releases.runId }).from(cardRequests)
    .innerJoin(releases, eq(releases.id, cardRequests.releaseId)).where(eq(cardRequests.applicantId, applicantId))
    .orderBy(desc(releases.seq)).limit(1);
  if (!req) return; // not released yet: the bulk run will use the new photo anyway
  await d.db.transaction(async (tx) => {
    await appendOutbox(tx, makeEvent({
      type: "admitcard.generate-requested", version: 1, aggregateId: applicantId, producer: "admitcard",
      priority: URGENT_PRIORITY, causationId, payload: { releaseId: req.releaseId, runId: req.runId, applicantIds: [applicantId], urgent: true },
    }, d.clock));
  });
}
