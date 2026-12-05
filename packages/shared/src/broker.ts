import { once } from "node:events";
import { connect, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import type { Logger } from "pino";
import { parseEnvelope, PoisonMessageError, routingKey, type EventEnvelope } from "./envelope.js";
import type { Publisher } from "./outbox.js";
import { TRACE_HEADER, runWithTrace } from "./trace.js";

export const EXCHANGE = "ph.events";
const DEFAULT_TIERS = [1_000, 5_000, 30_000, 120_000];

export type Handler = (e: EventEnvelope) => Promise<void>;

export interface Broker extends Publisher {
  declareQueue(name: string, bindings: string[], o?: { maxPriority?: number; retryTiersMs?: number[] }): Promise<void>;
  consume(queue: string, handler: Handler, o?: { prefetch?: number; maxAttempts?: number }): Promise<{ cancel(): Promise<void> }>;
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
  await pub.assertExchange(EXCHANGE, "topic", { durable: true });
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
      await ch.prefetch(o.prefetch ?? 10);

      const forward = (to: string, msg: ConsumeMessage, headers: Record<string, unknown>) =>
        confirmedSend(ch, (cb) =>
          ch.sendToQueue(to, msg.content, {
            ...msg.properties,
            persistent: true,
            headers: { ...msg.properties.headers, ...headers },
          }, cb),
        );

      const onMessage = async (msg: ConsumeMessage) => {
        const attempt = Number(msg.properties.headers?.["x-attempt"] ?? 1);
        try {
          const e = parseEnvelope(msg.content);
          await runWithTrace(e.traceId, () => handler(e));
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
        const p = onMessage(msg).catch((err) => log.error({ err, queue }, "could not route failed message; it will be redelivered"));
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
