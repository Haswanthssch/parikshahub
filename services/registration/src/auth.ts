import { createHash, timingSafeEqual } from "node:crypto";
import { HttpError, SESSION_COOKIE, setSession, type Db, type Express, type Redis, type Role, type Session } from "@ph/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { applications } from "./schema.js";

// shortcut: seeded demo staff sharing one password from env; production uses the state's SSO/IdP with per-user credentials and MFA.
const STAFF: Record<string, Role> = { admin: "admin", finance: "finance", expert: "expert", department: "department", hub: "hub" };
const STAFF_PASSWORD = process.env.STAFF_PASSWORD ?? "demo-pass";
const MAX_TRIES = 10, WINDOW_S = 900;

const sha = (s: string) => createHash("sha256").update(s).digest();

/** Too many failed tries for `key` in the window is a 429 (stops DOB guessing for one application id). */
async function guard(redis: Redis, key: string, ok: () => Promise<boolean>) {
  const k = `auth:fails:${key}`;
  if (Number(await redis.get(k)) >= MAX_TRIES) throw new HttpError(429, "too many failed login attempts; try again later");
  if (await ok()) return;
  if ((await redis.incr(k)) === 1) await redis.expire(k, WINDOW_S);
  throw new HttpError(401, "wrong credentials");
}

export function authRoutes(app: Express, db: Db, redis: Redis) {
  app.post("/auth/candidate", async (req, res) => {
    const b = z.object({ applicationId: z.uuid(), dob: z.iso.date() }).parse(req.body);
    // Same answer for "no such id" and "wrong DOB", so the endpoint does not confirm which ids exist.
    await guard(redis, `cand:${b.applicationId}`, async () => {
      const [row] = await db.select({ dob: applications.dob }).from(applications).where(eq(applications.id, b.applicationId));
      return row?.dob === b.dob;
    });
    setSession(res, { sub: b.applicationId, role: "candidate" });
    res.json({ sub: b.applicationId, role: "candidate" });
  });

  app.post("/auth/staff", async (req, res) => {
    const b = z.object({ username: z.string().max(64), password: z.string().max(200) }).parse(req.body);
    const role = STAFF[b.username];
    await guard(redis, `staff:${b.username}`, async () => !!role && timingSafeEqual(sha(b.password), sha(STAFF_PASSWORD)));
    setSession(res, { sub: b.username, role: role! });
    res.json({ sub: b.username, role });
  });

  app.get("/auth/me", (_req, res) => {
    const s = res.locals.session as Session | undefined;
    if (!s) throw new HttpError(401, "not logged in");
    res.json({ sub: s.sub, role: s.role });
  });

  app.post("/auth/logout", (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.status(204).end();
  });
}
