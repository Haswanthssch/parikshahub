import { idempotent, PoisonMessageError, type Broker, type Db } from "@ph/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { applications } from "./schema.js";

const FeeSettledV1 = z.object({ applicantId: z.uuid(), method: z.enum(["payment", "waiver"]) });

export async function startConsumers(broker: Broker, db: Db) {
  const queue = "registration.fee-settled";
  await broker.consume(queue, idempotent(db, queue, async (e, tx) => {
    const p = FeeSettledV1.safeParse(e.payload);
    if (!p.success) throw new PoisonMessageError(`bad fee.settled.v1 payload: ${p.error.message}`);
    // Setting true is naturally idempotent and order-independent.
    await tx.update(applications).set({ feeSettled: true }).where(eq(applications.id, p.data.applicantId));
  }));
}
