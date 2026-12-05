import { createLogger } from "@ph/shared";
import { createGatewaySim } from "./gateway.js";
import { createHubSim } from "./hub.js";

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
