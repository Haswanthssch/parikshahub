/**
 * The single place that decides what a gateway signal means for a payment attempt.
 * Callbacks, the reconciler's status queries and any replay all go through here.
 *
 * Rules (ADR-0004):
 * - Success from either source is final: money moved.
 * - Failure is believed only from the status query; a failed callback waits for confirmation.
 * - A success for an applicant who already paid becomes a refund, never a second "paid".
 */
export type AttemptStatus = "initiated" | "succeeded" | "failed" | "duplicate_refunding";
export type Signal = { source: "callback" | "status"; status: "success" | "failed" | "pending"; amountPaise: number };
export type Effect = "mark_fee_paid" | "request_refund";
export type Decision = { next: AttemptStatus; effects: Effect[] } | { reject: string };

export function decide(
  attempt: { status: AttemptStatus; amountPaise: number },
  otherAttemptSucceeded: boolean,
  s: Signal,
): Decision {
  if (s.status !== "pending" && s.amountPaise !== attempt.amountPaise) {
    return { reject: `amount mismatch: attempt ${attempt.amountPaise}, gateway ${s.amountPaise}` };
  }
  const stay = { next: attempt.status, effects: [] as Effect[] };
  const settled = attempt.status === "succeeded" || attempt.status === "duplicate_refunding";

  if (s.status === "success") {
    if (settled) return stay;
    return otherAttemptSucceeded
      ? { next: "duplicate_refunding", effects: ["request_refund"] }
      : { next: "succeeded", effects: ["mark_fee_paid"] };
  }
  if (s.status === "failed" && s.source === "status" && attempt.status === "initiated") {
    return { next: "failed", effects: [] };
  }
  return stay;
}
