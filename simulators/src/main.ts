import { createLogger } from "@ph/shared";
import { createGatewaySim } from "./gateway.js";

const log = createLogger("simulators");
const gateway = createGatewaySim({
  secret: process.env.GATEWAY_SECRET ?? (() => { throw new Error("GATEWAY_SECRET must be set"); })(),
  log: (msg, extra) => log.info({ sim: "gateway", ...extra }, msg),
});
const port = Number(process.env.GATEWAY_PORT ?? 4100);
gateway.app.listen(port, () => log.info({ port }, "gateway simulator listening"));
