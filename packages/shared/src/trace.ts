import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

const store = new AsyncLocalStorage<string>();

export const TRACE_HEADER = "x-trace-id";

export function runWithTrace<R>(traceId: string, fn: () => R): R {
  return store.run(traceId, fn);
}

/** Trace id of the current context, or undefined outside one. */
export function activeTraceId(): string | undefined {
  return store.getStore();
}

/** Trace id of the current request/job/event; a fresh one when called outside any trace. */
export function currentTraceId(): string {
  return store.getStore() ?? randomUUID();
}

/** Accepts a caller's x-trace-id (or makes one), echoes it, and runs the rest of the request inside it. */
export const traceMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.header(TRACE_HEADER);
  const traceId = incoming && /^[\w.-]{1,128}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader(TRACE_HEADER, traceId);
  runWithTrace(traceId, () => next());
};
