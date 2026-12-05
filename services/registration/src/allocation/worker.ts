import { fileURLToPath } from "node:url";
import { bootService, PoisonMessageError } from "@ph/shared";
import { z } from "zod";
import { handleRunRequest } from "./store.js";

/**
 * Allocation worker: computes a whole run and commits it atomically. If it is killed mid-run the
 * transaction never commits, the message is redelivered, and the run is computed again from the
 * same inputs, giving the same result.
 */
const svc = await bootService({
  name: "allocation-worker",
  database: "registration",
  migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
  port: Number(process.env.PORT ?? 4021),
});
const Payload = z.object({ runId: z.uuid() });

await svc.broker.consume("registration.allocation-worker", async (e) => {
  const p = Payload.safeParse(e.payload);
  if (!p.success) throw new PoisonMessageError(`bad allocation.run-requested.v1 payload: ${p.error.message}`);
  await handleRunRequest(svc, p.data.runId, e.eventId);
}, { prefetch: 1, handlerTimeoutMs: 15 * 60_000 });

svc.listen();
