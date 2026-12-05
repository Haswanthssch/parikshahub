import { fileURLToPath } from "node:url";
import { bootService } from "@ph/shared";
import type { Deps } from "./notify.js";

export async function bootNotification(name: string, port: number) {
  const svc = await bootService({ name, database: "notification", port, migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  const env = process.env;
  const deps: Deps = {
    db: svc.db, clock: svc.clock, log: svc.log, redis: svc.redis,
    resultsUrl: env.RESULTS_URL ?? "http://localhost:4006",
    receiptUrl: `${env.NOTIFICATION_URL ?? "http://localhost:4007"}/vendor/receipts`,
    vendors: {
      // WhatsApp: our choice of rate (ADR 0005 #9); 9 lakh in 30 min needs 500/s. SMS: the vendor's 100/s.
      whatsapp: { url: env.SIM_WA_URL ?? "http://localhost:4103", ratePerSec: Number(env.WA_RATE ?? 500) },
      sms: { url: env.SIM_SMS_URL ?? "http://localhost:4102", ratePerSec: Number(env.SMS_RATE ?? 100) },
    },
    // Production would wait about 10 minutes for a receipt; compose sets a demo value.
    timeoutMs: Number(env.NOTIFY_RECEIPT_TIMEOUT_MS ?? 600_000),
  };
  return { svc, deps };
}
