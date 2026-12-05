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
  /** False while the connection is down and being re-established. */
  connected(): boolean;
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

type ConsumeOpts = { prefetch?: number; maxAttempts?: number; handlerTimeoutMs?: number };
type Conn = Awaited<ReturnType<typeof connect>>;

/**
 * Connects to RabbitMQ and stays connected. If the connection drops, publish() fails fast (the
 * outbox relay rolls back and retries later, so the APIs keep accepting writes), and a background
 * loop reconnects with back-off, re-declares every queue and re-attaches every consumer.
 * Unacked messages are redelivered by the broker; consumers are idempotent.
 */
export async function connectBroker(
  url: string,
  log: Logger,
  onConnectionLost: () => void = () => {},
  o: { name?: string; reconnectDelaysMs?: number[] } = {},
): Promise<Broker> {
  const delays = o.reconnectDelaysMs ?? [500, 1_000, 2_000, 5_000, 10_000];
  const queues = new Map<string, { bindings: string[]; o: { maxPriority?: number; retryTiersMs?: number[] } }>();
  const consumers = new Set<{ queue: string; handler: Handler; o: ConsumeOpts; ch?: ConfirmChannel; tag?: string }>();
  let conn: Conn | undefined;
  let pub: ConfirmChannel | undefined;
  let closing = false;

  async function open() {
    const c = await connect(url, { clientProperties: { connection_name: o.name ?? process.env.SERVICE_NAME ?? "ph" } });
    c.on("error", (err) => log.error({ err }, "amqp connection error"));
    c.on("close", () => {
      if (closing || conn !== c) return;
      conn = undefined; pub = undefined;
      log.error("amqp connection lost; reconnecting");
      onConnectionLost();
      void reconnect();
    });
    const p = await c.createConfirmChannel();
    p.on("error", (err) => log.error({ err }, "amqp publish channel error"));
    await p.assertExchange(UNROUTED, "fanout", { durable: true });
    // Bounded so events nobody consumes yet cannot fill the disk; oldest are dropped first.
    await p.assertQueue(UNROUTED, { durable: true, arguments: { "x-max-length": 100_000 } });
    await p.bindQueue(UNROUTED, UNROUTED, "");
    await p.assertExchange(EXCHANGE, "topic", { durable: true, alternateExchange: UNROUTED });
    conn = c; pub = p;
    for (const [name, q] of queues) await declareOn(c, name, q.bindings, q.o);
    for (const k of consumers) await attach(c, k);
  }

  async function reconnect() {
    for (let i = 0; !closing; i++) {
      await new Promise((r) => setTimeout(r, delays[Math.min(i, delays.length - 1)]));
      try {
        await open();
        log.info({ attempt: i + 1 }, "amqp reconnected");
        return;
      } catch (err) {
        log.warn({ err, attempt: i + 1 }, "amqp reconnect failed");
      }
    }
  }

  async function declareOn(c: Conn, name: string, bindings: string[], qo: { maxPriority?: number; retryTiersMs?: number[] }) {
    const tiers = qo.retryTiersMs ?? DEFAULT_TIERS;
    const ch = await c.createChannel();
    await ch.assertQueue(name, { durable: true, arguments: qo.maxPriority ? { "x-max-priority": qo.maxPriority } : {} });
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
  }

  async function attach(c: Conn, k: { queue: string; handler: Handler; o: ConsumeOpts; ch?: ConfirmChannel; tag?: string }) {
    const { queue, handler } = k;
    const tiers = queues.get(queue)!.o.retryTiersMs ?? DEFAULT_TIERS;
    const maxAttempts = k.o.maxAttempts ?? tiers.length + 1;
    const ch = await c.createConfirmChannel();
    ch.on("error", (err) => log.error({ err, queue }, "amqp consumer channel error"));
    // prefetch = back-pressure: at most this many unacked messages in flight per consumer.
    await ch.prefetch(k.o.prefetch ?? 32);
    const handlerTimeoutMs = k.o.handlerTimeoutMs ?? 60_000;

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
    k.ch = ch; k.tag = consumerTag;
  }

  const inFlight = new Set<Promise<void>>();
  await open();

  return {
    connected: () => !!pub,

    async publish(e) {
      const ch = pub;
      if (!ch) throw new Error("broker unavailable (reconnecting)");
      await confirmedSend(ch, (cb) =>
        ch.publish(EXCHANGE, routingKey(e), Buffer.from(JSON.stringify(e)), {
          persistent: true,
          contentType: "application/json",
          messageId: e.eventId,
          type: routingKey(e),
          ...(e.priority !== undefined ? { priority: e.priority } : {}),
          headers: { [TRACE_HEADER]: e.traceId },
        }, cb),
      );
    },

    async declareQueue(name, bindings, qo = {}) {
      if (!conn) throw new Error("broker unavailable (reconnecting)");
      await declareOn(conn, name, bindings, qo);
      queues.set(name, { bindings, o: qo });
    },

    async consume(queue, handler, co = {}) {
      if (!queues.has(queue)) throw new Error(`declareQueue("${queue}") must be called before consume`);
      if (!conn) throw new Error("broker unavailable (reconnecting)");
      const k = { queue, handler, o: co } as { queue: string; handler: Handler; o: ConsumeOpts; ch?: ConfirmChannel; tag?: string };
      await attach(conn, k);
      consumers.add(k);
      return {
        async cancel() {
          consumers.delete(k);
          try { await k.ch?.cancel(k.tag!); } catch { /* channel already gone */ }
          await Promise.allSettled(inFlight);
          try { await k.ch?.close(); } catch { /* channel already gone */ }
        },
      };
    },

    async close() {
      closing = true;
      try { await conn?.close(); } catch { /* already closed */ }
    },
  };
}

/**
 * Operator tool: moves every message in `<queue>.dlq` back to `<queue>` (after the cause is fixed),
 * with the attempt counter reset. Each message is acked from the DLQ only after the broker
 * confirmed the copy, so a crash mid-way can duplicate (consumers dedupe) but never lose.
 */
export async function redriveDlq(url: string, queue: string): Promise<number> {
  const c = await connect(url, { clientProperties: { connection_name: "redrive" } });
  try {
    const ch = await c.createConfirmChannel();
    let n = 0;
    for (;;) {
      const m = await ch.get(`${queue}.dlq`, { noAck: false });
      if (!m) break;
      const { "x-attempt": _a, "x-last-error": lastError, ...headers } = m.properties.headers ?? {};
      await confirmedSend(ch, (cb) => ch.sendToQueue(queue, m.content, {
        ...m.properties, persistent: true, headers: { ...headers, "x-redriven-after": lastError },
      } as Parameters<typeof ch.sendToQueue>[2], cb));
      ch.ack(m);
      n++;
    }
    await ch.waitForConfirms();
    return n;
  } finally {
    await c.close();
  }
}
