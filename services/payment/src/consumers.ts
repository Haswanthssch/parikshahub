import { appendOutbox, idempotent, makeEvent, PoisonMessageError, type Broker, type Clock, type Db } from "@ph/shared";
import { z } from "zod";
import { OBJECTION, OBJECTION_FEE_PAISE, refundUpheldObjection } from "./payments.js";
import { feeAccounts } from "./schema.js";

export const EXAM_FEE_PAISE = 50_000;

const ApplicationSubmittedV1 = z.object({ applicationId: z.uuid(), feeWaiver: z.boolean() });
const ObjectionV1 = z.object({ objectionId: z.uuid() });
const objectionId = (e: { type: string; payload: unknown }) => {
  const p = ObjectionV1.safeParse(e.payload);
  if (!p.success) throw new PoisonMessageError(`bad ${e.type}.v1 payload: ${p.error.message}`);
  return p.data.objectionId;
};

export async function startConsumers(broker: Broker, db: Db, clock: Clock) {
  const queue = "payment.application-submitted";
  // Queue declared at boot from the shared TOPOLOGY registry.
  await broker.consume(queue, idempotent(db, queue, async (e, tx) => {
    const p = ApplicationSubmittedV1.safeParse(e.payload);
    if (!p.success) throw new PoisonMessageError(`bad application.submitted.v1 payload: ${p.error.message}`);
    const inserted = await tx
      .insert(feeAccounts)
      .values({
        applicantId: p.data.applicationId,
        amountPaise: p.data.feeWaiver ? 0 : EXAM_FEE_PAISE,
        status: p.data.feeWaiver ? "waived" : "awaiting_payment",
        traceId: e.traceId,
      })
      .onConflictDoNothing()
      .returning();
    // A waived fee is settled the moment the account exists.
    if (inserted.length && p.data.feeWaiver) {
      await appendOutbox(tx, makeEvent({
        type: "fee.settled", version: 1, aggregateId: p.data.applicationId, producer: "payment", causationId: e.eventId,
        payload: { applicantId: p.data.applicationId, method: "waiver", attemptId: null, amountPaise: 0 },
      }, clock));
    }
  }));

  // A filed objection gets a fee account of its own (keyed by the objection id): ₹100 per question.
  const filed = "payment.objection-filed";
  await broker.consume(filed, idempotent(db, filed, async (e, tx) => {
    await tx.insert(feeAccounts).values({
      applicantId: objectionId(e), purpose: OBJECTION, amountPaise: OBJECTION_FEE_PAISE, status: "awaiting_payment", traceId: e.traceId,
    }).onConflictDoNothing();
  }));
  const upheld = "payment.objection-upheld";
  await broker.consume(upheld, idempotent(db, upheld, async (e, tx) => { await refundUpheldObjection(tx, clock, objectionId(e)); }));
}
