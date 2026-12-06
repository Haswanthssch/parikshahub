import { describe, expect, it } from "vitest";
import { access, signSession, verifySession } from "../src/auth.js";

describe("session tokens", () => {
  it("round-trips and rejects tampering, other secrets and expiry", () => {
    const t = signSession({ sub: "a1", role: "candidate" }, "s1", 60, 1_000_000);
    expect(verifySession(t, "s1", 1_000_000)).toMatchObject({ sub: "a1", role: "candidate" });
    expect(verifySession(t, "s2", 1_000_000)).toBeUndefined();
    expect(verifySession(t.slice(0, -2) + "xx", "s1", 1_000_000)).toBeUndefined();
    expect(verifySession(t, "s1", 1_000_000 + 61_000)).toBeUndefined();
    const [h, , s] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "a1", role: "admin", exp: 9e9 })).toString("base64url");
    expect(verifySession(`${h}.${forged}.${s}`, "s1", 1_000_000)).toBeUndefined();
  });
});

describe("access rules (deny by default)", () => {
  const cand = { sub: "a1", role: "candidate" as const, exp: 0 };
  const expert = { sub: "e", role: "expert" as const, exp: 0 };
  const admin = { sub: "x", role: "admin" as const, exp: 0 };
  it("leaves public and network-internal paths open", () => {
    for (const [m, p] of [["GET", "/health"], ["POST", "/auth/candidate"], ["POST", "/applications"], ["GET", "/verify/abc"],
      ["POST", "/gateway/callback"], ["POST", "/vendor/receipts/sms"], ["GET", "/internal/x"]] as const) expect(access(m, p, undefined)).toBe(200);
  });
  it("needs a session everywhere else", () => {
    expect(access("GET", "/applications/a1", undefined)).toBe(401);
    expect(access("GET", "/admin/stats", undefined)).toBe(401);
    expect(access("GET", "/applications/a1", cand)).toBe(200);
  });
  it("gives staff routes by role; admin may do everything", () => {
    expect(access("GET", "/admin/stats", cand)).toBe(403);
    expect(access("POST", "/admin/keys", expert)).toBe(200);
    expect(access("POST", "/admin/results/publications", expert)).toBe(403);
    expect(access("POST", "/admin/results/publications", admin)).toBe(200);
    expect(access("PUT", "/hub/batches/b", cand)).toBe(403);
    expect(access("PUT", "/hub/batches/b", { ...cand, role: "hub" })).toBe(200);
  });
});
