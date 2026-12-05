import { appendOutbox, HttpError, makeEvent, PoisonMessageError, type Db } from "@ph/shared";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { objectionDecisions, objections } from "./schema.js";
import { latestKey, type Deps } from "./scoring.js";

/**
 * Answer key objections. Scoring owns them (it owns the keys); payment owns the ₹100 fee and its refund.
 *   filed (awaiting_payment) → paid (objection-fee.settled from payment) → upheld | rejected (experts, per question)
 * An upheld objection emits objection.upheld once; payment refunds its fee exactly once.
 */
export type ObjectionStatus = (typeof objections.$inferSelect)["status"];
export type Outcome = "upheld" | "rejected";
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The one rule (pure): only a paid objection takes its question's decision, and only an unpaid one takes a payment.
 * So an objection paid after its question was decided gets that decision at once; nothing is decided twice.
 */
export function nextStatus(status: ObjectionStatus, paid: boolean, decision?: Outcome): { status: ObjectionStatus; refund: boolean } {
  const s = status === "awaiting_payment" && paid ? "paid" : status;
  if (s === "paid" && decision) return { status: decision, refund: decision === "upheld" };
  return { status: s, refund: false };
}

// Filing, payment and the decision for one question take turns, so a payment can never slip past a decision.
const lockQuestion = (tx: Tx, exam: string, shift: number, question: number) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`objection:${exam}:${shift}:${question}`}))`);

const decisionOf = async (tx: Tx, exam: string, shift: number, question: number) =>
  (await tx.select().from(objectionDecisions).where(and(eq(objectionDecisions.exam, exam), eq(objectionDecisions.shift, shift), eq(objectionDecisions.question, question))))[0];

const upheldEvent = (d: Deps, o: { id: string; candidateId: string; exam: string; shift: number; question: number; attemptId: string | null }) =>
  makeEvent({ type: "objection.upheld", version: 1, aggregateId: o.id, producer: "scoring",
    payload: { objectionId: o.id, candidateId: o.candidateId, exam: o.exam, shift: o.shift, question: o.question, attemptId: o.attemptId } }, d.clock);

export type Filing = { candidateId: string; exam: string; shift: number; question: number; keyVersion: number; claim: string };

/**
 * File an objection. Window: only against the shift's provisional key, i.e. key v1 while it is still the latest
 * (a revised key closes it), and only on a question the experts have not decided yet. Filing again returns the same one.
 */
export async function fileObjection(d: Deps, f: Filing) {
  return d.db.transaction(async (tx) => {
    await lockQuestion(tx, f.exam, f.shift, f.question);
    const [existing] = await tx.select().from(objections).where(and(eq(objections.candidateId, f.candidateId),
      eq(objections.exam, f.exam), eq(objections.shift, f.shift), eq(objections.question, f.question)));
    if (existing) return { created: false, objection: existing };
    const key = await latestKey(tx, f.exam, f.shift);
    if (!key) throw new HttpError(404, "this shift has no answer key yet");
    if (key.version > 1) throw new HttpError(409, "objections are closed: the revised key is published");
    if (f.keyVersion !== key.version) throw new HttpError(409, `objections are taken against key v${key.version}`);
    if (f.question > key.answers.length) throw new HttpError(400, `the key has ${key.answers.length} questions`);
    if (await decisionOf(tx, f.exam, f.shift, f.question)) throw new HttpError(409, "this question has already been decided");
    const [o] = await tx.insert(objections).values({ ...f, status: "awaiting_payment", createdAt: d.clock.now() }).returning();
    await appendOutbox(tx, makeEvent({ type: "objection.filed", version: 1, aggregateId: o!.id, producer: "scoring",
      payload: { objectionId: o!.id, candidateId: o!.candidateId, exam: o!.exam, shift: o!.shift, question: o!.question } }, d.clock));
    return { created: true, objection: o! };
  });
}

/** Payment settled an objection's fee (objection-fee.settled). Redelivery-safe: only an unpaid objection changes. */
export async function onObjectionPaid(d: Deps, p: { objectionId: string; attemptId: string }) {
  await d.db.transaction(async (tx) => {
    const [peek] = await tx.select().from(objections).where(eq(objections.id, p.objectionId));
    if (!peek) throw new PoisonMessageError(`objection ${p.objectionId} does not exist`);
    await lockQuestion(tx, peek.exam, peek.shift, peek.question);
    const [o] = await tx.select().from(objections).where(eq(objections.id, p.objectionId));
    const decision = await decisionOf(tx, o!.exam, o!.shift, o!.question);
    const next = nextStatus(o!.status, true, decision?.outcome);
    if (next.status === o!.status) return;
    await tx.update(objections).set({ status: next.status, attemptId: p.attemptId, decidedAt: decision ? d.clock.now() : null })
      .where(eq(objections.id, o!.id));
    if (next.refund) await appendOutbox(tx, upheldEvent(d, { ...o!, attemptId: p.attemptId }));
  });
}

/**
 * The experts decide one question: every paid objection on it is upheld or rejected together. Unpaid ones wait and
 * take this decision if they are paid later. Repeating the same decision is safe; changing it is refused (money moved).
 */
export async function decideQuestion(d: Deps, b: { exam: string; shift: number; question: number; upheld: boolean; reason: string }) {
  const outcome: Outcome = b.upheld ? "upheld" : "rejected";
  return d.db.transaction(async (tx) => {
    await lockQuestion(tx, b.exam, b.shift, b.question);
    const prev = await decisionOf(tx, b.exam, b.shift, b.question);
    if (prev && prev.outcome !== outcome) throw new HttpError(409, `question ${b.question} was already ${prev.outcome}`);
    const now = d.clock.now();
    if (!prev) await tx.insert(objectionDecisions).values({ exam: b.exam, shift: b.shift, question: b.question, outcome, reason: b.reason, decidedAt: now });
    // nextStatus(paid, _, outcome) for every paid objection on the question, as one statement.
    const decided = await tx.update(objections).set({ status: outcome, decidedAt: now }).where(and(eq(objections.exam, b.exam),
      eq(objections.shift, b.shift), eq(objections.question, b.question), eq(objections.status, "paid"))).returning();
    if (outcome === "upheld") {
      for (let i = 0; i < decided.length; i += 5000) await appendOutbox(tx, decided.slice(i, i + 5000).map((o) => upheldEvent(d, o)));
    }
    const { rows: [w] } = await tx.execute<{ n: number }>(sql`select count(*)::int as n from objections
      where exam = ${b.exam} and shift = ${b.shift} and question = ${b.question} and status = 'awaiting_payment'`);
    return { exam: b.exam, shift: b.shift, question: b.question, outcome, decided: decided.length, awaitingPayment: w!.n };
  });
}

/** Experts' list for one shift: counts by status, and a page of objections (optionally one question), ordered by id. */
export async function listObjections(d: Deps, q: { exam: string; shift: number; question?: number; after?: string; limit: number }) {
  const where = and(eq(objections.exam, q.exam), eq(objections.shift, q.shift), q.question ? eq(objections.question, q.question) : undefined);
  const { rows } = await d.db.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from objections
    where exam = ${q.exam} and shift = ${q.shift} ${q.question ? sql`and question = ${q.question}` : sql``} group by status`);
  const page = await d.db.select().from(objections).where(q.after ? and(where, gt(objections.id, q.after)) : where).orderBy(asc(objections.id)).limit(q.limit);
  return { counts: Object.fromEntries(rows.map((r) => [r.status, r.n])), objections: page };
}

export async function getObjection(d: Deps, id: string) {
  const [o] = await d.db.select().from(objections).where(eq(objections.id, id));
  if (!o) throw new HttpError(404, "no such objection");
  return o;
}
