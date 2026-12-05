# ADR 0004: Which gateway signal to believe

**Status:** accepted (2026-12-05)

**Context.** Finance: "The payment gateway times out and sends the same callback twice." Brief: "The payment gateway confirms by callback and by status query, and the two do not always agree."

**Decision.**
1. **Success from either source is final.** Money moved; we never un-pay.
2. **Failure is believed only from the status query.** A failed callback alone changes nothing; the reconciler confirms it.
3. **A success for an applicant who has already paid becomes a refund**, never a second "paid".
4. All signals go through one pure function, `decide()` (`services/payment/src/decide.ts`). It is applied under row locks: the applicant's fee row first, then the attempt row.
5. The database enforces at most one open attempt and at most one successful attempt per applicant (partial unique indexes).

**Consequences.**
- A gateway that lies "failed" and later charges anyway costs a refund, not a double charge.
- The reconciler must run. If it is down, payments with lost callbacks wait (safely) until it returns.
