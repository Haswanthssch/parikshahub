import { fileURLToPath } from "node:url";
import { bootService, createObjectStore } from "@ph/shared";
import type { Deps } from "./scoring.js";

export async function bootScoring(name: string, port: number) {
  const svc = await bootService({ name, database: "scoring", port, migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  const deps: Deps = { db: svc.db, clock: svc.clock, log: svc.log, objects: await createObjectStore() };
  return { svc, deps };
}
