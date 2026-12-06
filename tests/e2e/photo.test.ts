import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ADMIN, apply, http, PNG, REG } from "./helpers.js";


const putPhoto = async (id: string, body: Buffer, type = "image/png") => {
  const r = await fetch(`${REG}/applications/${id}/photo`, { method: "PUT", headers: { ...ADMIN, "content-type": type }, body: new Uint8Array(body) });
  return { status: r.status, json: await r.json().catch(() => undefined) };
};

describe("C3: candidate photo", () => {
  it("uploading a photo stores it and bumps photoVersion each time", async () => {
    const { json } = await apply();
    expect((await putPhoto(json.id, PNG)).json).toMatchObject({ photoVersion: 1 });
    expect((await putPhoto(json.id, PNG)).json).toMatchObject({ photoVersion: 2 });
    expect((await http("GET", `${REG}/applications/${json.id}`)).json.photoVersion).toBe(2);
  });

  it("a file that is not a JPEG or PNG is rejected", async () => {
    const { json } = await apply();
    expect((await putPhoto(json.id, Buffer.from("not an image at all"), "image/png")).status).toBe(415);
  });

  it("a photo for an unknown application is 404", async () => {
    expect((await putPhoto(randomUUID(), PNG)).status).toBe(404);
  });
});
