import { randomUUID } from "node:crypto";
import { createDb } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { ADMIN, http } from "./helpers.js";

const SCAN = process.env.SCAN_URL ?? "http://localhost:4004";
const HUB = process.env.SIM_HUB_URL ?? "http://localhost:4101";
const { pool } = createDb(`${process.env.PG_URL_BASE ?? "postgres://ph:ph@localhost:5433"}/scan`, 1);
afterAll(() => pool.end());

const upload = (b: Record<string, unknown>) => http("POST", `${HUB}/hub/upload`, b).then((r) => r.json);
const batch = (id: string) => http("GET", `${SCAN}/hub/batches/${id}`).then((r) => r.json);
/** sheet.received events written for a batch: must be exactly one per sheet. */
const events = async (batchId: string) => Number((await pool.query(
  `select count(*)::int as n from outbox where routing_key = 'sheet.received.v1' and envelope->'payload'->>'batchId' = $1`, [batchId])).rows[0].n);

describe("C4: scan ingestion (scenario 7, invariant 4)", () => {
  it("an upload that breaks halfway resumes by sending only what is missing; every sheet is stored and announced once", async () => {
    const batchId = `b-${randomUUID().slice(0, 8)}`;
    const first = await upload({ hubId: "hub-07", batchId, shift: 1, sheets: 100, seed: 11, breakAfter: 30 });
    expect(first).toMatchObject({ uploaded: 30, stoppedEarly: true });
    expect(await batch(batchId)).toMatchObject({ declared: 100, received: 30 });
    const resumed = await upload({ hubId: "hub-07", batchId, shift: 1, sheets: 100, seed: 11 });
    expect(resumed).toMatchObject({ uploaded: 70, stoppedEarly: false }); // only the missing ones
    expect(await batch(batchId)).toMatchObject({ declared: 100, received: 100, missing: [] });
    expect(await events(batchId)).toBe(100);
  });

  it("a hub uploading the same batch twice changes nothing", async () => {
    const batchId = `b-${randomUUID().slice(0, 8)}`;
    await upload({ hubId: "hub-12", batchId, shift: 2, sheets: 50, seed: 5 });
    const again = await upload({ hubId: "hub-12", batchId, shift: 2, sheets: 50, seed: 5, force: true }); // re-sends every sheet
    expect(again.duplicates).toBe(50);
    expect(await batch(batchId)).toMatchObject({ declared: 50, received: 50 });
    expect(await events(batchId)).toBe(50);
  });

  it("the same sheet id with different bytes is refused, and a corrupted transfer (hash mismatch) is rejected", async () => {
    const batchId = `b-${randomUUID().slice(0, 8)}`;
    await upload({ hubId: "hub-03", batchId, shift: 1, sheets: 3, seed: 1 });
    const sheetId = (await batch(batchId)).sheets[0];
    const other = Buffer.from("89504e470d0a1a0a", "hex");
    const put = (body: Buffer, sha: string) => fetch(`${SCAN}/hub/batches/${batchId}/sheets/${sheetId}`, {
      method: "PUT", headers: { ...ADMIN, "content-type": "image/png", "x-content-sha256": sha }, body: new Uint8Array(body) });
    expect((await put(other, "0".repeat(64))).status).toBe(422); // bytes don't match the sent hash
    const sha = (await import("node:crypto")).createHash("sha256").update(other).digest("hex");
    expect((await put(other, sha)).status).toBe(409); // a different image for a sheet we already hold
    const declared = await http("GET", `${SCAN}/hub/batches/${batchId}`);
    expect(declared.json.received).toBe(3);
  });

  it("re-declaring a batch with a different manifest is a conflict", async () => {
    const batchId = `b-${randomUUID().slice(0, 8)}`;
    await upload({ hubId: "hub-01", batchId, shift: 1, sheets: 5, seed: 2 });
    const r = await http("PUT", `${SCAN}/hub/batches/${batchId}`, { hubId: "hub-01", shift: 1, sheets: [{ sheetId: "x", sha256: "0".repeat(64) }] });
    expect(r.status).toBe(409);
  });

  it("a damaged sheet that was stored can be replaced by a rescan: versioned, audited, announced again", async () => {
    const batchId = `b-${randomUUID().slice(0, 8)}`;
    await upload({ hubId: "hub-09", batchId, shift: 1, sheets: 2, seed: 4, corruptEvery: 1000 }); // sheet 0 is damaged
    const sheetId = (await batch(batchId)).sheets[0];
    const { encodeSheet } = await import("@ph/shared");
    const rescan = encodeSheet({ sheetId, candidateId: randomUUID(), shift: 1, marks: ["A"] });
    const sha = (await import("node:crypto")).createHash("sha256").update(rescan).digest("hex");
    const replace = (reason?: string) => fetch(`${SCAN}/admin/scan/sheets/${sheetId}/replacement`, {
      method: "PUT", headers: { ...ADMIN, "content-type": "image/png", "x-content-sha256": sha, ...(reason ? { "x-reason": reason } : {}) }, body: new Uint8Array(rescan) });
    expect((await replace()).status).toBe(400); // a reason is required
    const r = await replace("rescanned: original image damaged");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ sheetVersion: 2 });
    expect((await replace("same again")).status).toBe(200); // idempotent: same bytes, no new version
    const ev = (await pool.query(`select envelope->'payload' as p from outbox where routing_key = 'sheet.received.v1'
      and envelope->'payload'->>'sheetId' = $1 order by (envelope->'payload'->>'sheetVersion')::int`, [sheetId])).rows.map((x) => x.p);
    expect(ev.map((p) => p.sheetVersion)).toEqual([1, 2]);
    expect(ev[1].sha256).toBe(sha);
    expect((await batch(batchId))).toMatchObject({ received: 2, conflicts: [] });
  });
});
