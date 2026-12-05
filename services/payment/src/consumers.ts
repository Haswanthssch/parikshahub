import { idempotent, PoisonMessageError, type Broker, type Db } from "@ph/shared";
import { z } from "zod";
import { feeAccounts } from "./schema.js";

export const EXAM_FEE_PAISE = 50_000;

const ApplicationSubmittedV1 = z.object({ applicationId: z.uuid(), feeWaiver: z.boolean() });

export async function startConsumers(broker: Broker, db: Db) {
  const queue = "payment.application-submitted";
  await broker.declareQueue(queue, ["application.submitted.v1"]);
  await broker.consume(queue, idempotent(db, queue, async (e, tx) => {
    const p = ApplicationSubmittedV1.safeParse(e.payload);
    if (!p.success) throw new PoisonMessageError(`bad application.submitted.v1 payload: ${p.error.message}`);
    await tx
      .insert(feeAccounts)
      .values({
        applicantId: p.data.applicationId,
        amountPaise: p.data.feeWaiver ? 0 : EXAM_FEE_PAISE,
        status: p.data.feeWaiver ? "waived" : "awaiting_payment",
        traceId: e.traceId,
      })
      .onConflictDoNothing();
  }));
}
