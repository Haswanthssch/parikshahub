import type { QueueSpec } from "./broker.js";

/**
 * Every consumer queue in the platform. Every service declares ALL of them at boot, before its
 * outbox relay starts, so an event is never published into an exchange with no queue bound yet
 * (RabbitMQ would confirm and drop it). Add a queue here when adding a consumer.
 */
export const TOPOLOGY: QueueSpec[] = [
  { queue: "payment.application-submitted", bindings: ["application.submitted.v1"] },
  { queue: "registration.fee-settled", bindings: ["fee.settled.v1"] },
  { queue: "payment.refund-worker", bindings: ["payment.refund-requested.v1"] },
  { queue: "registration.allocation-worker", bindings: ["allocation.run-requested.v1"] },
  { queue: "admitcard.release", bindings: ["admitcard.release-requested.v1"] },
  // Priority queue: bulk chunks at 1, a single reissued card at 10 (it overtakes the bulk run).
  { queue: "admitcard.generate", bindings: ["admitcard.generate-requested.v1"], maxPriority: 10 },
  { queue: "admitcard.photo-updated", bindings: ["candidate.photo-updated.v1"] },
  { queue: "scoring.sheet-received", bindings: ["sheet.received.v1"] },
  { queue: "scoring.key-published", bindings: ["answer-key.published.v1"] },
  { queue: "scoring.rescore", bindings: ["scoring.rescore-requested.v1"] },
  { queue: "results.build", bindings: ["results.build-requested.v1"] },
  // Answer key objections: scoring files and decides, payment takes and refunds the ₹100 fee.
  { queue: "payment.objection-filed", bindings: ["objection.filed.v1"] },
  { queue: "payment.objection-upheld", bindings: ["objection.upheld.v1"] },
  { queue: "scoring.objection-paid", bindings: ["objection-fee.settled.v1"] },
  { queue: "notification.result-published", bindings: ["result.published.v1"] },
  { queue: "notification.campaign", bindings: ["notification.campaign-requested.v1"] },
  // Short tiers: a throttled or refused chunk waits seconds, not minutes, before its next try.
  { queue: "notification.send", bindings: ["notification.send-requested.v1"], retryTiersMs: [1_000, 2_000, 5_000, 10_000, 30_000] },
];
