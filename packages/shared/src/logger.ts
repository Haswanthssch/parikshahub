import { pino, type Logger } from "pino";
import { activeTraceId } from "./trace.js";

/** JSON logger; every line carries the active traceId so one id finds a request across services. */
export function createLogger(service: string): Logger {
  return pino({
    name: service,
    level: process.env.LOG_LEVEL ?? "info",
    mixin: () => {
      const traceId = activeTraceId();
      return traceId ? { traceId } : {};
    },
  });
}
export type { Logger } from "pino";
