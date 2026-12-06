import { createHmac, timingSafeEqual } from "node:crypto";
import type { RequestHandler, Response } from "express";

/**
 * Sessions: a short-lived HS256 JWT in an HttpOnly cookie (browsers) or an `Authorization: Bearer`
 * header (machines such as the hub). Every service checks it locally with the shared secret,
 * so no service calls another to authenticate a request.
 */
export const ROLES = ["candidate", "admin", "finance", "expert", "department", "hub"] as const;
export type Role = (typeof ROLES)[number];
export interface Session { sub: string; role: Role; exp: number }

export const SESSION_COOKIE = "ph_session";
export const SESSION_TTL_S = 3600;
// shortcut: a dev default keeps `docker compose up` one command; production sets AUTH_SECRET from a secret store.
const secret = () => process.env.AUTH_SECRET ?? "dev-only-auth-secret";

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const HEADER = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
const mac = (data: string, key: string) => createHmac("sha256", key).update(data).digest("base64url");

export function signSession(s: { sub: string; role: Role }, key = secret(), ttlS = SESSION_TTL_S, now = Date.now()): string {
  const body = `${HEADER}.${b64(JSON.stringify({ sub: s.sub, role: s.role, exp: Math.floor(now / 1000) + ttlS }))}`;
  return `${body}.${mac(body, key)}`;
}

export function verifySession(token: string, key = secret(), now = Date.now()): Session | undefined {
  const [h, p, sig] = token.split(".");
  if (h !== HEADER || !p || !sig) return undefined;
  const want = Buffer.from(mac(`${h}.${p}`, key)), got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  try {
    const s = JSON.parse(Buffer.from(p, "base64url").toString()) as Session;
    if (typeof s.sub !== "string" || !ROLES.includes(s.role) || !(s.exp * 1000 > now)) return undefined;
    return s;
  } catch { return undefined; }
}

// Open without a session: health, login, the public QR check, signed webhooks (they verify their own
// HMAC), and /internal/* which is reachable only inside the compose network (see operations.md).
const OPEN = [/^\/health$/, /^\/auth\//, /^\/verify\//, /^\/gateway\/callback$/, /^\/vendor\/receipts\//, /^\/internal\//];
// Staff areas: the first matching prefix decides who besides admin may enter. Any other /admin path is admin only.
const STAFF: [string, Role[]][] = [
  ["/admin/keys", ["expert"]], ["/admin/scoring", ["expert"]], ["/admin/normalisations", ["expert"]], ["/admin/objections", ["expert"]],
  ["/admin/stats", ["finance"]], ["/admin/", []], ["/hub/", ["hub"]],
];

/** Who may call `method path`: 200, 401 (no valid session) or 403 (wrong role). Deny by default. */
export function access(method: string, path: string, s: Session | undefined): 200 | 401 | 403 {
  if (OPEN.some((r) => r.test(path)) || (method === "POST" && path === "/applications")) return 200;
  if (!s) return 401;
  const rule = STAFF.find(([prefix]) => path.startsWith(prefix));
  if (!rule) return 200; // a candidate route: the handler checks the id is the caller's own (requireSelf)
  return s.role === "admin" || rule[1].includes(s.role) ? 200 : 403;
}

function tokenOf(cookie: string | undefined, authz: string | undefined) {
  if (authz?.startsWith("Bearer ")) return authz.slice(7);
  return cookie?.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
}

/** App-wide gate, installed before every route by createHttpApp. */
export const authGate: RequestHandler = (req, res, next) => {
  const t = tokenOf(req.header("cookie"), req.header("authorization"));
  const s = t ? verifySession(t) : undefined;
  res.locals.session = s;
  const code = access(req.method, req.path, s);
  if (code === 200) return next();
  res.status(code).json({ error: code === 401 ? "log in first" : "not allowed for your role" });
};

/** Candidates may only reach their own records; staff pass. 404, so ids of others are not confirmed. */
export const requireSelf = (param: string): RequestHandler => (req, res, next) => {
  const s = res.locals.session as Session | undefined;
  if (s && (s.role !== "candidate" || req.params[param] === s.sub)) return next();
  res.status(404).json({ error: "not found" });
};

export function setSession(res: Response, s: { sub: string; role: Role }) {
  // No `Secure` flag: the demo runs on http://localhost. Behind TLS in production add it.
  res.cookie(SESSION_COOKIE, signSession(s), { httpOnly: true, sameSite: "lax", path: "/", maxAge: SESSION_TTL_S * 1000 });
}
