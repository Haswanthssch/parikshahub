import { appendOutbox, idempotent, makeEvent, PoisonMessageError, type Broker, type Clock, type Db } from "@ph/shared";
import { z } from "zod";
import { feeAccounts } from "./schema.js";

export const EXAM_FEE_PAISE = 50_000;

const ApplicationSubmittedV1 = z.object({ applicationId: z.uuid(), feeWaiver: z.boolean() });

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
}
