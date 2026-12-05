import { fileURLToPath } from "node:url";
import { bootService, createObjectStore } from "@ph/shared";
import type { Deps } from "./cards.js";

export async function bootAdmitcard(name: string, port: number) {
  const svc = await bootService({
    name, database: "admitcard", port,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  });
  const qrSecret = process.env.QR_SECRET;
  if (!qrSecret) throw new Error("QR_SECRET must be set"); // a known secret would let anyone forge valid-looking QR tokens
  const deps: Deps = {
    db: svc.db, clock: svc.clock, log: svc.log, objects: await createObjectStore(),
    registrationUrl: process.env.REGISTRATION_URL ?? "http://localhost:4001",
    publicUrl: process.env.PUBLIC_URL ?? "http://localhost:4003",
    qrSecret,
  };
  return { svc, deps };
}
