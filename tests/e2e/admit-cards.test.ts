import { randomUUID } from "node:crypto";
import { connectBroker, createLogger, makeEvent, Redis } from "@ph/shared";
import { afterAll, describe, expect, it } from "vitest";
import { ADMIN, eventually, http, mobile, PNG, REG } from "./helpers.js";

const ADMIT = process.env.ADMITCARD_URL ?? "http://localhost:4003";
const AMQP_URL = process.env.AMQP_URL ?? "amqp://ph:ph@localhost:5672";
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
afterAll(async () => { await redis.del("faults:admitcard-worker:crashAfter"); redis.disconnect(); });

const release = (id: string) => http("GET", `${ADMIT}/admin/admit-cards/releases/${id}`).then((r) => r.json);
// The QR holds the public URL; inside the test network call the same path on the API.
const local = (url: string) => `${ADMIT}${new URL(url).pathname}`;
const status = (id: string) => http("GET", `${ADMIT}/admit-cards/${id}`).then((r) => r.json);

describe("C3: admit cards (scenarios 4, 5, 6; invariant 8)", () => {
  it("a release survives a worker crash, a photo change jumps the queue, and replaced cards show invalid", async () => {
    // A small world of our own.
    const tag = randomUUID().slice(0, 6);
    await http("PUT", `${REG}/admin/centres`, { centres: Array.from({ length: 4 }, (_, i) => ({
      code: `AC-${tag}-${i}`, district: 21 + i, seatsPerShift: 100, groundSeatsPerShift: 20, scribeSlotsPerShift: 2 })) });
    const ids = Array.from({ length: 300 }, () => randomUUID()).sort();
    await http("POST", `${REG}/admin/applications/bulk`, { applicants: ids.map((id, i) => ({
      id, fullName: `Card ${i}`, mobile: mobile(), dob: "2001-02-03", appliedAt: new Date(Date.UTC(2026, 8, 2, 0, 0, i)).toISOString(),
      districtPrefs: [21 + (i % 4), 25, 26], needsGroundFloor: i % 50 === 0, needsScribe: false, feeWaiver: true })) });
    await eventually(async () => {
      const rs = await Promise.all([ids[0], ids.at(-1)].map((id) => http("GET", `${REG}/applications/${id}`)));
      return rs.every((r) => r.json?.feeSettled);
    }, 60_000, "fees settled");
    const runId = (await http("POST", `${REG}/admin/allocation/runs`, {})).json.runId;
    await eventually(async () => (await http("GET", `${REG}/admin/allocation/runs/${runId}`)).json.status === "completed", 120_000, "allocation");

    // Scenario 4: a worker will crash after its 20th upload (after upload, before commit).
    const crashesBefore = Number(await redis.get("faults:admitcard-worker:crashes"));
    await redis.set("faults:admitcard-worker:crashAfter", "20");

    const first = await http("POST", `${ADMIT}/admin/admit-cards/releases`, { runId });
    expect(first.status).toBe(202);
    const again = await http("POST", `${ADMIT}/admin/admit-cards/releases`, { runId });
    expect(again.json.releaseId).toBe(first.json.releaseId); // releasing twice is one release
    const releaseId = first.json.releaseId;

    // Scenario 6: thousands of candidates ask "where is my card?" while it runs; nothing falls over.
    await eventually(async () => (await release(releaseId)).status === "enqueued", 60_000, "enqueued");
    const polls = await Promise.all(Array.from({ length: 500 }, (_, i) => http("GET", `${ADMIT}/admit-cards/${ids[i % ids.length]}`)));
    expect(polls.every((p) => p.status === 200)).toBe(true);
    const queued = polls.map((p) => p.json).find((j) => j.status === "queued");
    if (queued) expect(queued.aheadOfYou).toEqual(expect.any(Number));

    // Scenario 5: a candidate near the end of the run updates their photo; their card overtakes the bulk run.
    const late = ids.at(-1)!; // ids are sorted and the run is enqueued in id order
    await fetch(`${REG}/applications/${late}/photo`, { method: "PUT", headers: { ...ADMIN, "content-type": "image/png" }, body: new Uint8Array(PNG) });

    // It overtakes the bulk run: its new-photo card is ready while bulk chunks are still queued.
    const jumped = await eventually(async () => {
      const [s, r] = await Promise.all([status(late), release(releaseId)]);
      return s.status === "ready" && s.photoVersion === 1 && { queuedAtThatMoment: r.check.queued };
    }, 120_000, "urgent card");
    expect(jumped.queuedAtThatMoment).toBeGreaterThan(0);

    const v1Token = await eventually(async () => { const s = await status(ids[0]!); return s.status === "ready" && s.verifyUrl; }, 240_000, "first card");
    await eventually(async () => (await release(releaseId)).check.queued === 0, 300_000, "release finished");
    const done = await release(releaseId);
    expect(done.check).toMatchObject({ missing: 0, duplicates: 0, queued: 0 });
    expect(Number(await redis.get("faults:admitcard-worker:crashes"))).toBeGreaterThan(crashesBefore);

    // The photo-updated card exists as a new version; every card downloads as a PDF.
    const lateCard = await status(late);
    expect(lateCard).toMatchObject({ status: "ready" });
    const pdf = await fetch(`${ADMIT}/admit-cards/${late}/pdf`, { headers: ADMIN });
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");

    // Invariant 8: a replaced card's QR shows invalid; the public check reveals nothing personal.
    const ok = (await http("GET", local(v1Token))).json;
    expect(ok).toMatchObject({ valid: true });
    expect(JSON.stringify(ok)).not.toContain("Card 0");
    await fetch(`${REG}/applications/${ids[0]}/photo`, { method: "PUT", headers: { ...ADMIN, "content-type": "image/png" }, body: new Uint8Array(PNG) });
    const v2 = await eventually(async () => { const s = await status(ids[0]!); return s.verifyUrl !== v1Token && s.version >= 2 && s; }, 60_000, "reissued card");
    expect((await http("GET", local(v1Token))).json).toMatchObject({ valid: false, status: "replaced" });
    expect((await http("GET", local(v2.verifyUrl))).json).toMatchObject({ valid: true });
    expect((await http("GET", local(v1Token).replace(/\.[^.]+$/, ".forged"))).status).toBe(404);
  }, 600_000);

  it("C1: a stale chunk from an older release never replaces a newer release's card", async () => {
    const id = randomUUID();
    await http("POST", `${REG}/admin/applications/bulk`, { applicants: [{
      id, fullName: "Two Releases", mobile: mobile(), dob: "2000-01-01", appliedAt: new Date().toISOString(),
      districtPrefs: [21, 22, 23], needsGroundFloor: false, needsScribe: false, feeWaiver: true }] });
    await eventually(async () => (await http("GET", `${REG}/applications/${id}`)).json?.feeSettled, 30_000, "settled");
    const runAndRelease = async () => {
      const runId = (await http("POST", `${REG}/admin/allocation/runs`, {})).json.runId;
      await eventually(async () => (await http("GET", `${REG}/admin/allocation/runs/${runId}`)).json.status === "completed", 120_000, "run");
      const releaseId = (await http("POST", `${ADMIT}/admin/admit-cards/releases`, { runId })).json.releaseId;
      // One snapshot: enqueued (requests exist) and none still queued.
      await eventually(async () => { const r = await release(releaseId); return r.status === "enqueued" && r.total > 0 && r.check?.queued === 0; }, 400_000, "release done");
      return { runId, releaseId };
    };
    const r1 = await runAndRelease();
    const r2 = await runAndRelease();
    const current = await status(id);
    expect(current.status).toBe("ready");
    // Replay r1's work for this candidate (a redelivered or late chunk from the old release).
    const broker = await connectBroker(AMQP_URL, createLogger("test"), () => {});
    await broker.publish(makeEvent({ type: "admitcard.generate-requested", version: 1, aggregateId: id, producer: "test", priority: 10,
      payload: { releaseId: r1.releaseId, runId: r1.runId, applicantIds: [id] } }));
    await broker.close();
    await new Promise((r) => setTimeout(r, 5000));
    const after = await status(id);
    expect(after.cardId).toBe(current.cardId); // the r2 card stands
    expect(after.runId).toBe(r2.runId);
  }, 900_000);

  it("I1: releasing a run that does not exist (or is not complete) never ends as an empty, finished release", async () => {
    const r = await http("POST", `${ADMIT}/admin/admit-cards/releases`, { runId: randomUUID() });
    await new Promise((res) => setTimeout(res, 4000));
    const rel = await release(r.json.releaseId);
    expect(rel.status).not.toBe("enqueued");
  });
});
