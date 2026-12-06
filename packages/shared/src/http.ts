import express, { type ErrorRequestHandler } from "express";
import type { Logger } from "pino";
import { ZodError } from "zod";
import { authGate } from "./auth.js";
import { currentTraceId, traceMiddleware } from "./trace.js";

/** Error with an HTTP status, for expected client failures. */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function createHttpApp(log: Logger, health: () => Promise<void>): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(traceMiddleware);
  // Keep the exact bytes too: webhook signatures (HMAC) are computed over the raw body.
  app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = buf; } }));
  app.get("/health", async (_req, res) => {
    try {
      await health();
      res.json({ ok: true });
    } catch (err) {
      log.warn({ err }, "health check failed");
      res.status(503).json({ ok: false });
    }
  });
  app.use(authGate);
  return app;
}

/** Register last. Maps validation errors to 400, HttpError to its status, everything else to 500 with the traceId. */
export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    const traceId = currentTraceId();
    if (err instanceof ZodError) return void res.status(400).json({ error: "invalid request", issues: err.issues, traceId });
    if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message, traceId });
    // body-parser errors (body too large, bad JSON) carry their own 4xx status.
    const status = (err as { status?: number }).status;
    if (typeof status === "number" && status >= 400 && status < 500) return void res.status(status).json({ error: (err as Error).message, traceId });
    log.error({ err }, "unhandled request error");
    res.status(500).json({ error: "internal error", traceId });
  };
}
export type { Express, Request, RequestHandler, Response } from "express";
export { default as express } from "express";
