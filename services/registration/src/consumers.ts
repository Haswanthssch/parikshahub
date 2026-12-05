import { idempotent, PoisonMessageError, type Broker, type Db } from "@ph/shared";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { applications } from "./schema.js";

const FeeSettledV1 = z.object({ applicantId: z.uuid(), method: z.enum(["payment", "waiver"]) });

export async function startConsumers(broker: Broker, db: Db) {
  const queue = "registration.fee-settled";
  await broker.consume(queue, idempotent(db, queue, async (e, tx) => {
    const p = FeeSettledV1.safeParse(e.payload);
    if (!p.success) throw new PoisonMessageError(`bad fee.settled.v1 payload: ${p.error.message}`);
    // Setting true is naturally idempotent and order-independent.
    const done = await tx.update(applications).set({ feeSettled: true, feeSettledSeq: sql`coalesce(${applications.feeSettledSeq}, nextval('fee_settled_seq'))` }).where(eq(applications.id, p.data.applicantId)).returning({ id: applications.id });
    // Not here yet (event overtook the application, or a replay): retry with back-off instead of
    // recording it as handled and losing it. The inbox row rolls back with this throw.
    if (!done.length) throw new Error(`application ${p.data.applicantId} not found yet`);
  }));
}
