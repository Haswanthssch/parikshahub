import { HttpError, requireSelf, type Session } from "@ph/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { bootScoring } from "./deps.js";
import { alerts, normalisations, rescores, sheets } from "./schema.js";
import { finaliseKey, marksPage, publishable } from "./publication.js";
import { candidateTrace, normaliseExam, pendingScores, publishKey, submitReview } from "./scoring.js";
import { decideQuestion, fileObjection, getObjection, listObjections } from "./objections.js";

/** Scoring API: answer keys (experts), manual review queue, normalisation, and per-candidate traceability. */
const { svc, deps } = await bootScoring("scoring", Number(process.env.PORT ?? 4005));
const Exam = z.string().regex(/^[\w.-]{1,40}$/);
const Option = z.enum(["A", "B", "C", "D"]);
const Question = z.object({ accept: z.array(Option).max(4), dropped: z.boolean().optional() })
  .refine((q) => q.dropped || q.accept.length > 0, "a question needs at least one correct option unless it is dropped");

// Staff only (auth block A1).
svc.app.post("/admin/keys", async (req, res) => {
  const b = z.object({ exam: Exam, shift: z.number().int().min(1).max(3), answers: z.array(Question).min(1).max(300), reason: z.string().trim().min(3).max(500) }).parse(req.body);
  res.status(201).json(await publishKey(deps, b.exam, b.shift, b.answers, b.reason));
});

svc.app.post("/admin/keys/:exam/:shift/:version/final", async (req, res) => {
  const p = z.object({ exam: Exam, shift: z.coerce.number().int().min(1).max(3), version: z.coerce.number().int().min(1) }).parse(req.params);
  res.json(await finaliseKey(deps, p.exam, p.shift, p.version));
});

// Service to service (results): the invariant 6 gate, and the marks of one normalisation version, paged.
svc.app.get("/internal/scoring/exams/:exam/normalisations/:version/publishable", async (req, res) => {
  res.json(await publishable(deps, Exam.parse(req.params.exam), z.coerce.number().int().min(1).parse(req.params.version)));
});
svc.app.get("/internal/scoring/exams/:exam/normalisations/:version/marks", async (req, res) => {
  const q = z.object({ after: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(20_000).default(5_000) }).parse(req.query);
  res.json(await marksPage(deps, Exam.parse(req.params.exam), z.coerce.number().int().min(1).parse(req.params.version), q.after, q.limit));
});

svc.app.get("/admin/scoring/reviews", async (req, res) => {
  const exam = Exam.parse(req.query.exam);
  const rows = await svc.db.select({ sheetId: sheets.sheetId, shift: sheets.shift, marks: sheets.machineMarks, objectKey: sheets.objectKey })
    .from(sheets).where(and(eq(sheets.exam, exam), eq(sheets.status, "needs_review"))).orderBy(sheets.sheetId).limit(500);
  res.json({ reviews: rows });
});

svc.app.post("/admin/scoring/reviews/:sheetId", async (req, res) => {
  const b = z.object({ marks: z.array(z.string().regex(/^[ABCD]{0,4}$/)).min(1), reviewer: z.string().min(1).max(80) }).parse(req.body);
  res.json(await submitReview(deps, z.string().min(1).parse(req.params.sheetId), b.marks, b.reviewer));
});

svc.app.post("/admin/normalisations", async (req, res) => {
  const r = await normaliseExam(deps, Exam.parse(req.body?.exam));
  res.status(r.created ? 201 : 200).json(r);
});

svc.app.get("/admin/scoring/exams/:exam", async (req, res) => {
  const exam = Exam.parse(req.params.exam);
  const { rows: [c] } = await svc.db.execute<{ scored: number; needs_review: number; corrupt: number }>(sql`
    select count(*) filter (where status = 'read')::int as scored, count(*) filter (where status = 'needs_review')::int as needs_review,
      count(*) filter (where status = 'corrupt')::int as corrupt from sheets where exam = ${exam}`);
  const [n] = await svc.db.select({ v: normalisations.version }).from(normalisations).where(eq(normalisations.exam, exam)).orderBy(desc(normalisations.version)).limit(1);
  const [r] = await svc.db.select().from(rescores).where(eq(rescores.exam, exam)).orderBy(desc(rescores.seq)).limit(1);
  res.json({
    exam, scored: c!.scored, needsReview: c!.needs_review, corrupt: c!.corrupt, normalisationVersion: n?.v ?? null,
    rescore: r ? { shift: r.shift, keyVersion: r.keyVersion, total: r.total, missing: await pendingScores(svc.db, exam, r.shift, r.keyVersion) } : null,
  });
});

svc.app.get("/admin/scoring/exams/:exam/candidates", async (req, res) => {
  const q = z.object({ shift: z.coerce.number().int().min(1).max(3), limit: z.coerce.number().int().min(1).max(1000).default(100) }).parse(req.query);
  const rows = await svc.db.select({ id: sheets.candidateId }).from(sheets)
    .where(and(eq(sheets.exam, Exam.parse(req.params.exam)), eq(sheets.shift, q.shift), eq(sheets.status, "read"))).orderBy(sheets.candidateId).limit(q.limit);
  res.json({ candidates: rows.map((r) => r.id) });
});

svc.app.get("/admin/scoring/alerts", async (req, res) => {
  res.json({ alerts: await svc.db.select().from(alerts).where(eq(alerts.exam, Exam.parse(req.query.exam))).orderBy(alerts.createdAt) });
});

// Candidate's own view (ownership enforced in auth block A1).
svc.app.get("/scoring/candidates/:candidateId", requireSelf("candidateId"), async (req, res) => {
  const id = z.string().min(1).max(64).parse(req.params.candidateId);
  if (!req.query.exam) throw new HttpError(400, "exam is required");
  res.json(await candidateTrace(deps, Exam.parse(req.query.exam), id));
});

// Answer key objections: the candidate files (and then pays payment's /objection-fees/:id/pay); experts decide per question.
const Shift = z.coerce.number().int().min(1).max(3);
const QuestionNo = z.coerce.number().int().min(1).max(300);
svc.app.post("/objections", async (req, res) => {
  const b = z.object({ candidateId: z.string().min(1).max(64), exam: Exam, shift: Shift, question: QuestionNo, keyVersion: z.number().int().min(1), claim: z.string().trim().min(3).max(2000) }).parse(req.body);
  const s = res.locals.session as Session;
  if (s.role === "candidate" && b.candidateId !== s.sub) throw new HttpError(403, "you can only object for yourself");
  const r = await fileObjection(deps, b);
  res.status(r.created ? 201 : 200).json({ ...r.objection, feeUrl: `/objection-fees/${r.objection.id}` });
});
svc.app.get("/objections/:id", async (req, res) => { res.json(await getObjection(deps, z.uuid().parse(req.params.id))); });
svc.app.get("/admin/objections", async (req, res) => {
  const q = z.object({ exam: Exam, shift: Shift, question: QuestionNo.optional(), after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(1000).default(100) }).parse(req.query);
  res.json(await listObjections(deps, q));
});
svc.app.post("/admin/objections/decisions", async (req, res) => {
  const b = z.object({ exam: Exam, shift: Shift, question: QuestionNo, upheld: z.boolean(), reason: z.string().trim().min(3).max(500) }).parse(req.body);
  res.json(await decideQuestion(deps, b));
});

svc.listen();
