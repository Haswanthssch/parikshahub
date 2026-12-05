import { fileURLToPath } from "node:url";
import { bootService, activeTraceId, HttpError, TRACE_HEADER } from "@ph/shared";
import type { Deps, Source } from "./build.js";

const url = (name: string, fallback: string) => process.env[name] ?? fallback;
const SCORING = url("SCORING_URL", "http://localhost:4005"), SCAN = url("SCAN_URL", "http://localhost:4004"), REG = url("REGISTRATION_URL", "http://localhost:4001");

async function call<T>(method: string, u: string, body?: unknown): Promise<T> {
  const trace = activeTraceId();
  const r = await fetch(u, { method, signal: AbortSignal.timeout(30_000), body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", ...(trace ? { [TRACE_HEADER]: trace } : {}) } });
  if (!r.ok) throw new HttpError(r.status === 404 ? 404 : 502, `${method} ${u} -> ${r.status} ${await r.text()}`);
  return r.json() as Promise<T>;
}

/** Results pulls from scan, scoring and registration over their internal APIs, never their databases. */
export const httpSource: Source = {
  async gate(exam, v) {
    const scan = await call<{ declared: number; missing: number; conflicts: number }>("GET", `${SCAN}/internal/scan/exams/${exam}/completeness`);
    const scoring = await call<{ ok: boolean; problems: string[] }>("GET", `${SCORING}/internal/scoring/exams/${exam}/normalisations/${v}/publishable`);
    const problems = [...scoring.problems];
    if (scan.missing) problems.push(`${scan.missing} declared sheet(s) not yet received by scan`);
    if (scan.conflicts) problems.push(`${scan.conflicts} sheet(s) in conflict at scan`);
    return { ok: problems.length === 0, problems };
  },
  marks: (exam, v, after, limit) => call("GET", `${SCORING}/internal/scoring/exams/${exam}/normalisations/${v}/marks?limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ""}`),
  dobs: async (ids) => (await call<{ dobs: { id: string; dob: string }[] }>("POST", `${REG}/internal/applicants/dob`, { ids })).dobs,
};

export async function bootResults(name: string, port: number) {
  const svc = await bootService({ name, database: "results", port, migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  const deps: Deps = { db: svc.db, redis: svc.redis, clock: svc.clock, log: svc.log, source: httpSource };
  return { svc, deps };
}
