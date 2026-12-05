import { PoisonMessageError } from "@ph/shared";
import { z } from "zod";
import { buildRevision } from "./build.js";
import { bootResults } from "./deps.js";

/** Results worker (scale with --scale results-worker=N): builds and rebuilds merit lists, loads the read model. */
const { svc, deps } = await bootResults("results-worker", Number(process.env.PORT ?? 4026));
const Build = z.object({ exam: z.string(), revision: z.number().int().min(1), mode: z.enum(["build", "rebuild"]) });

await svc.broker.consume("results.build", async (e) => {
  const p = Build.safeParse(e.payload);
  if (!p.success) throw new PoisonMessageError(`bad results.build-requested: ${p.error.message}`);
  await buildRevision(deps, p.data.exam, p.data.revision, p.data.mode);
}, { prefetch: 1, handlerTimeoutMs: 15 * 60_000 });

svc.listen();
