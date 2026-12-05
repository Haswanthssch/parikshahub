import { randomUUID } from "node:crypto";
import { systemClock, type Clock } from "./clock.js";
import { currentTraceId } from "./trace.js";

export interface EventEnvelope<T = unknown> {
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  traceId: string;
  causationId: string | null;
  aggregateId: string;
  producer: string;
  /** Optional broker priority (0-10) for priority queues: urgent work overtakes bulk work. */
  priority?: number;
  payload: T;
}

/** A message that can never be processed (bad JSON, missing fields). Goes straight to the DLQ. */
export class PoisonMessageError extends Error {
  override name = "PoisonMessageError";
}

export function makeEvent<T>(
  p: { type: string; version: number; aggregateId: string; payload: T; producer: string; causationId?: string | null; priority?: number },
  clock: Clock = systemClock,
): EventEnvelope<T> {
  return {
    eventId: randomUUID(),
    type: p.type,
    version: p.version,
    occurredAt: clock.now().toISOString(),
    traceId: currentTraceId(),
    causationId: p.causationId ?? null,
    aggregateId: p.aggregateId,
    producer: p.producer,
    ...(p.priority !== undefined ? { priority: p.priority } : {}),
    payload: p.payload,
  };
}

export function routingKey(e: Pick<EventEnvelope, "type" | "version">): string {
  return `${e.type}.v${e.version}`;
}

export function parseEnvelope(raw: Buffer): EventEnvelope {
  let v: unknown;
  try {
    v = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new PoisonMessageError("message body is not JSON");
  }
  const e = v as Partial<EventEnvelope>;
  if (
    !e || typeof e !== "object" ||
    typeof e.eventId !== "string" || typeof e.type !== "string" || typeof e.version !== "number" ||
    typeof e.traceId !== "string" || typeof e.aggregateId !== "string" || !("payload" in e)
  ) {
    throw new PoisonMessageError("message is not a valid event envelope");
  }
  return e as EventEnvelope;
}
