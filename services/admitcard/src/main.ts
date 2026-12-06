import { appendOutbox, HttpError, makeEvent, requireSelf } from "@ph/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { bootAdmitcard } from "./deps.js";
import { signToken, verifyToken } from "./render.js";
import { admitCards, cardRequests, releases } from "./schema.js";

/**
 * Admit card API: release, status, download and the public QR check. Serves from its own
 * database and object storage, so it keeps working when registration or the workers are down.
 */
const { svc, deps } = await bootAdmitcard("admitcard", Number(process.env.PORT ?? 4003));
const { app, db, clock } = svc;

app.post("/admin/admit-cards/releases", async (req, res) => {
  const { runId } = z.object({ runId: z.uuid() }).parse(req.body);
  const out = await db.transaction(async (tx) => {
    const [created] = await tx.insert(releases).values({ runId, status: "enqueuing", requestedAt: clock.now() })
      .onConflictDoNothing().returning();
    if (!created) return { status: 200, release: (await tx.select().from(releases).where(eq(releases.runId, runId)))[0]! };
    await appendOutbox(tx, makeEvent({
      type: "admitcard.release-requested", version: 1, aggregateId: created.id, producer: "admitcard",
      payload: { releaseId: created.id, runId },
    }, clock));
    return { status: 202, release: created };
  });
  res.status(out.status).json({ releaseId: out.release.id, runId: out.release.runId });
});

app.get("/admin/admit-cards/releases/:id", async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const [rel] = await db.select().from(releases).where(eq(releases.id, id));
  if (!rel) throw new HttpError(404, "no such release");
  const one = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0]?.n ?? 0);
  res.json({
    ...rel,
    check: {
      // Requests with no valid card (gaps) and candidates with more than one valid card (duplicates).
      missing: await one(sql`select count(*)::int as n from card_requests r where r.release_id = ${id}
        and not exists (select 1 from admit_cards c where c.applicant_id = r.applicant_id and c.status = 'valid')`),
      duplicates: await one(sql`select count(*)::int as n from (select applicant_id from admit_cards where status = 'valid'
        group by applicant_id having count(*) > 1) x`),
      queued: await one(sql`select count(*)::int as n from card_requests where release_id = ${id} and status = 'queued'`),
    },
  });
});

/** Where is my admit card? Cheap enough to serve thousands of polls during a bulk run. */
app.get("/admit-cards/:applicantId", requireSelf("applicantId"), async (req, res) => {
  const applicantId = z.uuid().parse(req.params.applicantId);
  const [card] = await db.select().from(admitCards).where(and(eq(admitCards.applicantId, applicantId), eq(admitCards.status, "valid")));
  // The candidate's request in the newest release that includes them.
  const [request] = await db.select({ seq: cardRequests.seq, status: cardRequests.status, generated: releases.generated, total: releases.total })
    .from(cardRequests).innerJoin(releases, eq(releases.id, cardRequests.releaseId))
    .where(eq(cardRequests.applicantId, applicantId)).orderBy(desc(releases.seq)).limit(1);
  if (card && (!request || request.status === "ready")) {
    return void res.json({ status: "ready", cardId: card.id, version: card.version, runId: card.runId, photoVersion: card.photoVersion,
      centreCode: card.centreCode, shift: card.shift,
      downloadUrl: `/admit-cards/${applicantId}/pdf`, verifyUrl: `${deps.publicUrl}/verify/${signToken(deps.qrSecret, card.id)}` });
  }
  if (request) {
    // Approximate: progress is counted per batch and workers run out of order.
    return void res.json({ status: "queued", aheadOfYou: Math.max(0, request.seq - request.generated - 1), total: request.total, generated: request.generated });
  }
  const [latest] = await db.select({ status: releases.status }).from(releases).orderBy(desc(releases.seq)).limit(1);
  // While a release is still being enqueued, an applicant whose page is not reached yet is "preparing", not "not allocated".
  res.json({ status: !latest ? "not_released" : latest.status === "enqueuing" ? "preparing" : "not_allocated" });
});

app.get("/admit-cards/:applicantId/pdf", requireSelf("applicantId"), async (req, res) => {
  const applicantId = z.uuid().parse(req.params.applicantId);
  const [card] = await db.select().from(admitCards).where(and(eq(admitCards.applicantId, applicantId), eq(admitCards.status, "valid")));
  if (!card) throw new HttpError(404, "admit card not ready yet");
  const pdf = await deps.objects.get(card.objectKey);
  if (!pdf) throw new HttpError(503, "admit card file temporarily unavailable");
  res.type("application/pdf").setHeader("content-disposition", `inline; filename="admit-card-v${card.version}.pdf"`).send(pdf);
});

/**
 * Public QR check (anyone can scan). Shows validity and where/when only: no name, photo or date of
 * birth (invariant 10). A replaced or revoked card shows invalid (invariant 8).
 */
app.get("/verify/:token", async (req, res) => {
  const id = verifyToken(deps.qrSecret, req.params.token);
  if (!id) return void res.status(404).json({ valid: false, reason: "not a genuine admit card" });
  const [card] = await db.select().from(admitCards).where(eq(admitCards.id, id));
  if (!card) return void res.status(404).json({ valid: false, reason: "not a genuine admit card" });
  res.json({
    valid: card.status === "valid", status: card.status, centreCode: card.centreCode, shift: card.shift,
    rollMasked: `****${card.applicantId.slice(-4)}`, version: card.version,
  });
});

svc.listen();
