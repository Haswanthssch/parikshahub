import { createDb, Redis } from "@ph/shared";

/** Where everything is: compose sets these inside the network; the defaults work from the host. */
export const URL = {
  reg: process.env.REGISTRATION_URL ?? "http://localhost:4001",
  pay: process.env.PAYMENT_URL ?? "http://localhost:4002",
  admit: process.env.ADMITCARD_URL ?? "http://localhost:4003",
  scan: process.env.SCAN_URL ?? "http://localhost:4004",
  scoring: process.env.SCORING_URL ?? "http://localhost:4005",
  results: process.env.RESULTS_URL ?? "http://localhost:4006",
  notify: process.env.NOTIFICATION_URL ?? "http://localhost:4007",
  sms: process.env.SIM_SMS_URL ?? "http://localhost:4102",
  wa: process.env.SIM_WA_URL ?? "http://localhost:4103",
  gw: process.env.SIM_GATEWAY_URL ?? "http://localhost:4100",
  hub: process.env.SIM_HUB_URL ?? "http://localhost:4101",
};
const PG = process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433";
const pools = new Map<string, ReturnType<typeof createDb>["pool"]>();
/** Read-only access for the checker: it audits every service's data, it is not a service itself. */
export const pg = (db: string) => {
  if (!pools.has(db)) pools.set(db, createDb(`${PG}/${db}`, 2).pool);
  return pools.get(db)!;
};
export const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true });
export async function closeAll() {
  await Promise.all([...pools.values()].map((p) => p.end()));
  redis.disconnect();
}

/** Log in through the real endpoint and return the session cookie ("ph_session=..."). */
export async function login(path: "/auth/staff" | "/auth/candidate", body: Record<string, string>) {
  const r = await fetch(`${URL.reg}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`login ${path} -> ${r.status} ${await r.text()}`);
  return r.headers.get("set-cookie")!.split(";")[0]!;
}
let admin: Promise<string> | undefined;
/** The runner acts as the demo admin unless a call passes its own cookie (A1). */
const adminCookie = () => (admin ??= login("/auth/staff", { username: "admin", password: process.env.STAFF_PASSWORD ?? "demo-pass" }));

export async function http(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(url, { method, headers: { "content-type": "application/json", cookie: await adminCookie(), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: r.status, json };
}

/** Thrown inside an eventually() condition to stop waiting at once (e.g. the run failed). */
export class Fatal extends Error {}

export async function eventually<T>(fn: () => Promise<T | undefined | false>, timeoutMs: number, what: string): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch((err) => { if (err instanceof Fatal) throw err; return undefined; });
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Deterministic generator from a seed (xorshift over sha-free integer mixing). */
export function rng(seed: number) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
}
export const uuidFrom = (r: () => number) => {
  const h = Array.from({ length: 32 }, () => Math.floor(r() * 16).toString(16)).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
