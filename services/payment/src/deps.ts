import { fileURLToPath } from "node:url";
import { bootService } from "@ph/shared";
import { createGatewayClient } from "./gateway-client.js";
import type { Deps } from "./payments.js";

/** Shared boot for every payment process (API and workers): same database, migrations, relay and health endpoint. */
export async function bootPayment(name: string, defaultPort: number) {
  const svc = await bootService({
    name,
    database: "payment",
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    port: Number(process.env.PORT ?? defaultPort),
  });
  const deps: Deps = {
    db: svc.db, clock: svc.clock, log: svc.log,
    gateway: createGatewayClient(process.env.GATEWAY_URL ?? "http://localhost:4100"),
    callbackUrl: process.env.PAYMENT_CALLBACK_URL ?? "http://localhost:4002/gateway/callback",
  };
  return { svc, deps };
}
