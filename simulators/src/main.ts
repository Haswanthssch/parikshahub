import { createLogger } from "@ph/shared";
import { createGatewaySim } from "./gateway.js";
import { createHubSim } from "./hub.js";
import { createVendorSim } from "./vendor.js";

const log = createLogger("simulators");
const gateway = createGatewaySim({
  secret: process.env.GATEWAY_SECRET ?? (() => { throw new Error("GATEWAY_SECRET must be set"); })(),
  log: (msg, extra) => log.info({ sim: "gateway", ...extra }, msg),
});
const port = Number(process.env.GATEWAY_PORT ?? 4100);
gateway.app.listen(port, () => log.info({ port }, "gateway simulator listening"));

const hub = createHubSim({ scanUrl: process.env.SCAN_URL ?? "http://localhost:4004" });
const hubPort = Number(process.env.HUB_PORT ?? 4101);
hub.listen(hubPort, () => log.info({ port: hubPort }, "scanning hub simulator listening"));

// Messaging vendors (brief, IT cell): SMS 100/s dropping ~2% silently; WhatsApp at a rate we chose
// (ADR 0005 #9: 500/s), more reliable, with late receipts. All settable through /sim/faults.
const env = (k: string, d: number) => Number(process.env[k] ?? d);
const vendors = [
  { name: "sms", port: env("SMS_PORT", 4102), faults: { rate: env("SMS_RATE", 100), dropRate: env("SMS_DROP_RATE", 0.02), receiptDelayMs: [100, 500] as [number, number], down: false } },
  { name: "whatsapp", port: env("WA_PORT", 4103), faults: { rate: env("WA_RATE", 500), dropRate: 0, receiptDelayMs: [2_000, 10_000] as [number, number], down: false } },
];
for (const v of vendors) {
  createVendorSim(v.faults, (msg, extra) => log.warn({ sim: v.name, ...extra }, msg))
    .listen(v.port, () => log.info({ port: v.port }, `${v.name} vendor simulator listening`));
}
