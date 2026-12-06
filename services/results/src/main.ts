import { appendOutbox, HttpError, makeEvent, requireSelf } from "@ph/shared";
import { and, asc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { deleteMerit, requestPublication } from "./build.js";
import { bootResults } from "./deps.js";
import { lookup, reloadReadModel } from "./readmodel.js";
import { entries, revisions } from "./schema.js";

/** Results: publication at an announced minute, numbered revisions, and the lookup read model (scenario 12). */
const { svc, deps } = await bootResults("results", Number(process.env.PORT ?? 4006));
const Exam = z.string().regex(/^[\w.-]{1,40}$/);
const Rev = z.coerce.number().int().min(1);
const revision = async (exam: string, rev: number) => {
  const [r] = await svc.db.select().from(revisions).where(and(eq(revisions.exam, exam), eq(revisions.revision, rev)));
  if (!r) throw new HttpError(404, "no such revision");
  return r;
};

// Candidates see only their own result (requireSelf); staff any. Never cached across the publish minute.
svc.app.get("/results/:exam/candidates/:id", requireSelf("id"), async (req, res) => {
  const r = await lookup(deps, Exam.parse(req.params.exam), z.string().min(1).max(100).parse(req.params.id));
  res.set("cache-control", "no-store").status(r.status === "published" ? 200 : 404).json(r);
});

// Staff only (authGate: /admin is admin).
svc.app.post("/admin/results/publications", async (req, res) => {
  const b = z.object({ exam: Exam, normalisationVersion: z.number().int().min(1), publishAt: z.iso.datetime({ offset: true }), reason: z.string().max(500) }).parse(req.body);
  const r = await requestPublication(deps, { ...b, publishAt: new Date(b.publishAt) });
  res.status(r.created ? 202 : 200).json(r);
});

svc.app.get("/admin/results/:exam", async (req, res) => {
  const exam = Exam.parse(req.params.exam);
  res.json({ exam, now: deps.clock.now(), revisions: await svc.db.select().from(revisions).where(eq(revisions.exam, exam)).orderBy(asc(revisions.revision)) });
});

// Invariant 6 applies to staff too: no merit list before its minute.
svc.app.get("/admin/results/:exam/revisions/:rev/merit", async (req, res) => {
  const exam = Exam.parse(req.params.exam), r = await revision(exam, Rev.parse(req.params.rev));
  if (r.publishAt > deps.clock.now()) throw new HttpError(403, `not before the announced minute (${r.publishAt.toISOString()})`);
  const q = z.object({ afterRank: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(100) }).parse(req.query);
  const rows = await svc.db.select().from(entries).where(and(eq(entries.exam, exam), eq(entries.revision, r.revision), gt(entries.rank, q.afterRank)))
    .orderBy(asc(entries.rank)).limit(q.limit);
  res.json({ exam, revision: r.revision, merit: rows.map(({ exam: _e, revision: _r, ...x }) => x) });
});

// Scenario 18 drill: delete a merit list, then rebuild it from history and compare with the published hash.
svc.app.delete("/admin/results/:exam/revisions/:rev/merit", async (req, res) => {
  const exam = Exam.parse(req.params.exam), r = await revision(exam, Rev.parse(req.params.rev));
  res.json({ deleted: await deleteMerit(deps, exam, r.revision) });
});
svc.app.post("/admin/results/:exam/revisions/:rev/rebuild", async (req, res) => {
  const exam = Exam.parse(req.params.exam), r = await revision(exam, Rev.parse(req.params.rev));
  if (r.status !== "ready") throw new HttpError(409, "revision is still building");
  await svc.db.transaction((tx) => appendOutbox(tx, makeEvent({ type: "results.build-requested", version: 1, aggregateId: exam, producer: "results",
    payload: { exam, revision: r.revision, mode: "rebuild" } }, deps.clock)));
  res.status(202).json({ exam, revision: r.revision, publishedHash: r.meritHash });
});

svc.app.post("/admin/results/:exam/read-model/reload", async (req, res) => {
  res.json({ revisions: await reloadReadModel(deps, Exam.parse(req.params.exam)) });
});

// Service to service (notifications): candidates of a ready revision, paged.
svc.app.get("/internal/results/:exam/revisions/:rev/candidates", async (req, res) => {
  const exam = Exam.parse(req.params.exam), r = await revision(exam, Rev.parse(req.params.rev));
  if (r.status !== "ready") throw new HttpError(409, "revision is still building");
  const q = z.object({ after: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(20_000).default(5_000) }).parse(req.query);
  const rows = await svc.db.select({ id: entries.candidateId }).from(entries)
    .where(and(eq(entries.exam, exam), eq(entries.revision, r.revision), q.after ? gt(entries.candidateId, q.after) : undefined))
    .orderBy(asc(entries.candidateId)).limit(q.limit);
  const candidateIds = rows.map((x) => x.id);
  res.json({ candidateIds, next: candidateIds.length === q.limit ? candidateIds.at(-1) : null });
});

svc.listen();
