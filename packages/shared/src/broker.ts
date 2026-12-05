import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import type { Logger } from "pino";
import { parseEnvelope, PoisonMessageError, routingKey, type EventEnvelope } from "./envelope.js";
import type { Publisher } from "./outbox.js";
import { withTimeout } from "./timeout.js";
import { TRACE_HEADER, runWithTrace } from "./trace.js";

export const EXCHANGE = "ph.events";
/** Events no queue is bound to (e.g. a new version nobody consumes yet) land here instead of vanishing. */
export const UNROUTED = "ph.unrouted";
const DEFAULT_TIERS = [1_000, 5_000, 30_000, 120_000];

export type Handler = (e: EventEnvelope) => Promise<void>;

export interface QueueSpec {
  queue: string;
  bindings: string[];
  maxPriority?: number;
  retryTiersMs?: number[];
}

/** Declares every queue (with its retry tiers and DLQ) on this connection. Idempotent. */
export async function declareTopology(broker: Broker, specs: QueueSpec[]): Promise<void> {
  for (const s of specs) await broker.declareQueue(s.queue, s.bindings, { maxPriority: s.maxPriority, retryTiersMs: s.retryTiersMs });
}

export interface Broker extends Publisher {
  declareQueue(name: string, bindings: string[], o?: { maxPriority?: number; retryTiersMs?: number[] }): Promise<void>;
  consume(
    queue: string,
    handler: Handler,
    o?: { prefetch?: number; maxAttempts?: number; handlerTimeoutMs?: number },
  ): Promise<{ cancel(): Promise<void> }>;
  close(): Promise<void>;
}

/** Publish on a confirm channel; resolves when the broker has the message. Waits on 'drain' when the socket buffer is full. */
async function confirmedSend(ch: ConfirmChannel, send: (cb: (err: unknown) => void) => boolean): Promise<void> {
  let ok = true;
  const confirmed = new Promise<void>((resolve, reject) => {
    ok = send((err) => (err ? reject(err) : resolve()));
  });
  if (!ok) await once(ch, "drain");
  await confirmed;
}

/**
 * Connects to RabbitMQ. If the connection drops unexpectedly the process exits and the container
 * restarts it: unacked messages are redelivered and consumers are idempotent, so this is safe
 * and simpler than in-process reconnection.
 */
export async function connectBroker(
  url: string,
  log: Logger,
  onConnectionLost: () => void = () => process.exit(1),
): Promise<Broker> {
  const conn = await connect(url);
  let closing = false;
  conn.on("error", (err) => log.error({ err }, "amqp connection error"));
  conn.on("close", () => {
    if (!closing) { log.fatal("amqp connection lost"); onConnectionLost(); }
  });
  const pub = await conn.createConfirmChannel();
  await pub.assertExchange(UNROUTED, "fanout", { durable: true });
  // Bounded so events nobody consumes yet cannot fill the disk; oldest are dropped first.
  await pub.assertQueue(UNROUTED, { durable: true, arguments: { "x-max-length": 100_000 } });
  await pub.bindQueue(UNROUTED, UNROUTED, "");
  await pub.assertExchange(EXCHANGE, "topic", { durable: true, alternateExchange: UNROUTED });
  const tiersByQueue = new Map<string, number[]>();

  const broker: Broker = {
    async publish(e) {
      await confirmedSend(pub, (cb) =>
        pub.publish(EXCHANGE, routingKey(e), Buffer.from(JSON.stringify(e)), {
          persistent: true,
          contentType: "application/json",
          messageId: e.eventId,
          type: routingKey(e),
          headers: { [TRACE_HEADER]: e.traceId },
        }, cb),
      );
    },

    async declareQueue(name, bindings, o = {}) {
      const tiers = o.retryTiersMs ?? DEFAULT_TIERS;
      const ch = await conn.createChannel();
      await ch.assertQueue(name, {
        durable: true,
        arguments: o.maxPriority ? { "x-max-priority": o.maxPriority } : {},
      });
      for (const b of bindings) await ch.bindQueue(name, EXCHANGE, b);
      // One retry queue per delay: a queue-level TTL expires in order, so a 2-minute retry never
      // blocks a 1-second one (per-message TTL would only expire at the head of the queue).
      for (const ms of tiers) {
        await ch.assertQueue(`${name}.retry.${ms}`, {
          durable: true,
          arguments: { "x-message-ttl": ms, "x-dead-letter-exchange": "", "x-dead-letter-routing-key": name },
        });
      }
      await ch.assertQueue(`${name}.dlq`, { durable: true });
      await ch.close();
      tiersByQueue.set(name, tiers);
    },

    async consume(queue, handler, o = {}) {
      const tiers = tiersByQueue.get(queue);
      if (!tiers) throw new Error(`declareQueue("${queue}") must be called before consume`);
      const maxAttempts = o.maxAttempts ?? tiers.length + 1;
      const ch = await conn.createConfirmChannel();
      // prefetch = back-pressure: at most this many unacked messages in flight per consumer.
      await ch.prefetch(o.prefetch ?? 32);
      const handlerTimeoutMs = o.handlerTimeoutMs ?? 60_000;

      // A forward to a missing queue is unroutable: RabbitMQ returns it (mandatory) and then
      // still confirms it. Track returns so such a forward counts as failed, not delivered.
      const returned = new Set<string>();
      ch.on("return", (m: ConsumeMessage) => {
        const id = m.properties.headers?.["x-forward-id"];
        if (typeof id === "string") returned.add(id);
      });
      const forward = async (to: string, msg: ConsumeMessage, headers: Record<string, unknown>) => {
        const forwardId = randomUUID();
        await confirmedSend(ch, (cb) =>
          ch.sendToQueue(to, msg.content, {
            ...msg.properties,
            persistent: true,
            mandatory: true,
            headers: { ...msg.properties.headers, ...headers, "x-forward-id": forwardId },
          } as Parameters<typeof ch.sendToQueue>[2], cb),
        );
        if (returned.delete(forwardId)) throw new Error(`forward to ${to} was unroutable (queue missing?)`);
      };

      const onMessage = async (msg: ConsumeMessage) => {
        const attempt = Number(msg.properties.headers?.["x-attempt"] ?? 1);
        try {
          const e = parseEnvelope(msg.content);
          // A hung handler would hold a prefetch slot forever. On timeout the message follows the
          // retry path; the handler may still finish later, which is safe because handlers are idempotent.
          await runWithTrace(e.traceId, () => withTimeout(handler(e), handlerTimeoutMs, `handler for ${queue}`));
        } catch (err) {
          const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          if (err instanceof PoisonMessageError || attempt >= maxAttempts) {
            log.error({ err, queue, attempt }, "message dead-lettered");
            await forward(`${queue}.dlq`, msg, { "x-last-error": reason.slice(0, 1000), "x-attempt": attempt });
          } else {
            const delay = tiers[Math.min(attempt - 1, tiers.length - 1)]!;
            log.warn({ err, queue, attempt, delay }, "handler failed, scheduling retry");
            await forward(`${queue}.retry.${delay}`, msg, { "x-attempt": attempt + 1, "x-last-error": reason.slice(0, 1000) });
          }
        }
        // Ack only after the effect committed or the message was safely re-queued elsewhere.
        ch.ack(msg);
      };

      const inFlight = new Set<Promise<void>>();
      const { consumerTag } = await ch.consume(queue, (msg) => {
        if (!msg) return;
        const p = onMessage(msg).catch((err) => {
          // Could not move it to retry/DLQ: put it back on the queue after a pause, never drop it
          // and never leave it unacked (that would hold a prefetch slot until the channel dies).
          log.error({ err, queue }, "could not route failed message; requeueing");
          setTimeout(() => {
            try { ch.nack(msg, false, true); } catch (e) { log.error({ err: e }, "nack failed; broker will redeliver on channel close"); }
          }, 1000);
        });
        inFlight.add(p);
        void p.finally(() => inFlight.delete(p));
      });
      return {
        async cancel() {
          await ch.cancel(consumerTag);
          await Promise.allSettled(inFlight);
          await ch.close();
        },
      };
    },

    async close() {
      closing = true;
      await conn.close();
    },
  };
  return broker;
}
