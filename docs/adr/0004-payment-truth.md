# ADR 0004: Which gateway signal to believe

**Status:** accepted (2026-12-05)

**Context.** Finance: "The payment gateway times out and sends the same callback twice." Brief: "The payment gateway confirms by callback and by status query, and the two do not always agree."

**Decision.**
1. **Success from either source is final.** Money moved; we never un-pay.
2. **Failure is believed only from the status query.** A failed callback alone changes nothing; the reconciler confirms it.
3. **A success for an applicant who has already paid becomes a refund**, never a second "paid".
4. All signals go through one pure function, `decide()` (`services/payment/src/decide.ts`). It is applied under row locks: the applicant's fee row first, then the attempt row.
5. **A "failed" attempt is voided at the gateway** (`POST /orders/:id/cancel`) before any new attempt is created, and by the reconciler within a 72 h window. The void answer is authoritative: "cancelled" means it can never be charged; "success" means it was charged after all, and that is applied as a success. This closes the hole where a wrong "failed" plus a lost callback hid a real charge (found in review).
6. A refund still `requested` after `REFUND_RESEND_AFTER_MS` is re-published by the reconciler's sweeper, so a lost or dead-lettered refund message cannot strand a duplicate charge.
7. The database enforces at most one open attempt and at most one successful attempt per applicant (partial unique indexes).

**Consequences.**
- With an honest void endpoint, the gateway never charges an applicant twice. If the gateway's void itself misbehaves, the extra charge is refunded exactly once.
- The reconciler must run. If it is down, payments with lost callbacks wait (safely) until it returns.
