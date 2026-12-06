import { describe, expect, it } from "vitest";
import { apply, asCandidate, http, login, REG } from "./helpers.js";

const anon = { cookie: "" };

describe("auth (A1): sessions, roles, own data only", () => {
  it("a candidate logs in with application id + DOB and sees only their own application", async () => {
    const a = (await apply()).json.id as string, b = (await apply()).json.id as string;
    const me = await asCandidate(a);
    expect((await http("GET", `${REG}/auth/me`, undefined, me)).json).toEqual({ sub: a, role: "candidate" });
    expect((await http("GET", `${REG}/applications/${a}`, undefined, me)).status).toBe(200);
    expect((await http("GET", `${REG}/applications/${b}`, undefined, me)).status).toBe(404);
    expect((await http("GET", `${REG}/admin/stats`, undefined, me)).status).toBe(403);
    expect((await http("GET", `${REG}/applications/${a}`, undefined, anon)).status).toBe(401);
  });

  it("a wrong DOB is refused, and repeated failures lock that application id out", async () => {
    const a = (await apply()).json.id as string;
    const tryDob = (dob: string) => http("POST", `${REG}/auth/candidate`, { applicationId: a, dob }, anon);
    for (let i = 0; i < 10; i++) expect((await tryDob("1999-01-01")).status).toBe(401);
    expect((await tryDob("2000-01-15")).status).toBe(429); // even the right DOB, until the window passes
  });

  it("staff roles get only their areas; tampered cookies are rejected", async () => {
    const expert = { cookie: await login("/auth/staff", { username: "expert", password: "demo-pass" }) };
    expect((await http("GET", `${REG}/admin/stats`, undefined, expert)).status).toBe(403);
    expect((await http("POST", `${REG}/auth/staff`, { username: "nobody", password: "nope" }, anon)).status).toBe(401);
    expect((await http("GET", `${REG}/auth/me`, undefined, { cookie: `${expert.cookie.slice(0, -3)}abc` })).status).toBe(401);
  });
});
