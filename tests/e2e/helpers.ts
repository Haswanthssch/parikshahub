import { randomUUID } from "node:crypto";

export const REG = process.env.REGISTRATION_URL ?? "http://localhost:4001";
export const PAY = process.env.PAYMENT_URL ?? "http://localhost:4002";
export const GW = process.env.SIM_GATEWAY_URL ?? "http://localhost:4100";

/** A random, valid Indian mobile number: candidates are unique by mobile. */
export const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

export const applicationBody = (over: Record<string, unknown> = {}) => ({
  fullName: "Test Candidate",
  mobile: mobile(),
  dob: "2000-01-15",
  districtPrefs: [3, 7, 12],
  needsGroundFloor: false,
  needsScribe: false,
  feeWaiver: false,
  ...over,
});

/** Log in through the real endpoint; returns the session cookie ("ph_session=...") to send back. */
export async function login(path: "/auth/staff" | "/auth/candidate", body: Record<string, string>) {
  const r = await fetch(`${REG}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`login ${path} -> ${r.status} ${await r.text()}`);
  return r.headers.get("set-cookie")!.split(";")[0]!;
}
/** The suite acts as admin unless a test passes its own cookie (A1: every non-public route needs a session). */
export const ADMIN = { cookie: await login("/auth/staff", { username: "admin", password: process.env.STAFF_PASSWORD ?? "demo-pass" }) };
export const asCandidate = async (applicationId: string, dob = "2000-01-15") =>
  ({ cookie: await login("/auth/candidate", { applicationId, dob }) });

export async function http(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...ADMIN, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = undefined;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json };
}

export async function apply(over: Record<string, unknown> = {}, key = randomUUID(), traceId?: string) {
  return http("POST", `${REG}/applications`, applicationBody(over), {
    "idempotency-key": key,
    ...(traceId ? { "x-trace-id": traceId } : {}),
  });
}

export async function eventually<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000, what = "condition"): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function applicantWithFee(over: Record<string, unknown> = {}) {
  const { json } = await apply(over);
  await eventually(async () => (await http("GET", `${PAY}/fees/${json.id}`)).status === 200, 8000, "fee account");
  return json.id as string;
}

export const gwFaults = (f: Record<string, unknown>) => http("POST", `${GW}/sim/faults`, f);
export const gwReset = () => http("POST", `${GW}/sim/reset`, {});
export const gwLedger = async (attemptIds: string[]) => {
  const all = await Promise.all(attemptIds.map((id) => http("GET", `${GW}/sim/ledger?attemptId=${id}`)));
  return { charges: all.flatMap((r) => r.json.charges), refunds: all.flatMap((r) => r.json.refunds) };
};

// Smallest valid PNG (1x1 pixel).
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
