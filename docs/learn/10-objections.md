# Learning notes 10: Answer key objections, fees and refunds

## Requirements (brief)
- **Finance:** "Objections to the answer key cost ₹100 per question, refunded if the objection is upheld, exactly once."
- **Subject experts:** "We publish a provisional key, take objections, then publish a revised key."
- **Invariant 1:** "... an upheld objection is refunded exactly once."
- **Scenario 9:** "12,000 objections are filed and paid for. Upheld ones are refunded exactly once."

## Who owns what
- **Scoring owns objections**, because it owns the keys. **Payment owns the money.** They talk only through events.
```
candidate ──POST /objections──▶ scoring ──objection.filed──▶ payment (opens a ₹100 fee account)
candidate ──POST /objection-fees/:id/pay──▶ payment ──gateway (same flow as the exam fee)
payment ──objection-fee.settled──▶ scoring (objection: paid)
expert ──POST /admin/objections/decisions──▶ scoring ──objection.upheld──▶ payment ──refund worker──▶ gateway
```

## Decisions
- **One objection per (candidate, exam, shift, question).** A unique index. Filing again returns the same objection (200 instead of 201) and emits nothing.
- **When objections are taken.** Only against the shift's provisional key: key v1, and only while it is still the latest. Publishing the revised key (v2) closes the window. A question the experts have already decided takes no new objections either.
  - When the `answer_keys.final` flag lands, the rule can become "while the latest key is not final".
- **The fee reuses the exam-fee payment flow.** A fee account with purpose `objection`, keyed by the objection id. So every guarantee from notes 02 applies unchanged: one open attempt, one successful attempt (partial unique indexes), `decide()`, the reconciler, voiding failed attempts, duplicate-charge refunds.
  - The shortcut: the payer column `applicant_id` holds the objection id for these rows.
  - The only change in the flow: a successful objection payment emits `objection-fee.settled` instead of `fee.settled`, so registration never sees it.
- **Experts decide a question, not each objection.** `POST /admin/objections/decisions {exam, shift, question, upheld, reason}` decides every *paid* objection on that question in one transaction.
  - The decision is stored (`objection_decisions`). Repeating it is a no-op. Changing it is refused with 409, because money may already have moved.
- **Unpaid objections are not decided.** They stay `awaiting_payment`. If the candidate pays later, the question's stored decision is applied the moment the payment arrives (an upheld one is refunded too). So the outcome never depends on timing.
- **One rule, pure.** `nextStatus(status, paid, decision)`: only an unpaid objection takes a payment, and only a paid one takes a decision. The paid handler uses it; the bulk decision is the same rule as one SQL `update … where status = 'paid'`.
- **Filing, payment and decision for one question take turns** (an advisory lock per question). Without it, a payment could commit just after a decision read the paid objections and miss it.

## Exactly once, layer by layer
1. **Scoring** emits `objection.upheld` only on the `paid → upheld` transition, under the question lock. A redelivered payment event or a repeated decision finds nothing to change.
2. **Payment** turns it into a refund on the objection's successful attempt. Refunds are unique per attempt, so a duplicate event inserts nothing (the inbox also drops it).
3. **Refund worker** calls the gateway with `refundId` as the idempotency key, and moves the row `requested → refunded` once. The sweeper re-sends a stuck one with the same `refundId`.
- A rejected objection emits nothing, so it cannot be refunded.
- An objection paid twice (gateway fault) is handled like the exam fee: the extra charge is a `duplicate_charge` refund on the other attempt. The upheld refund goes on the successful attempt. Net: ₹0 if upheld, ₹100 if rejected.

## Endpoints
| Who | Endpoint | Notes |
|---|---|---|
| Candidate | `POST /objections` (scoring) | `{candidateId, exam, shift, question, keyVersion, claim}` → 201 new, 200 existing; 400 question out of range; 404 no key; 409 closed, wrong key version or question decided |
| Candidate | `GET /objections/:id` (scoring) | status: `awaiting_payment`, `paid`, `upheld`, `rejected` |
| Candidate | `GET /objection-fees/:id`, `POST /objection-fees/:id/pay` (payment) | same as `/fees/:applicantId[/pay]` |
| Expert | `GET /admin/objections?exam&shift[&question][&after][&limit]` (scoring) | counts by status and a page ordered by id |
| Expert | `POST /admin/objections/decisions` (scoring) | `{exam, shift, question, upheld, reason}` → `{outcome, decided, awaitingPayment}` |

## Tests
- `services/scoring/test/objections.test.ts`:
  - `nextStatus` table, plus a fast-check property (2000 random stories of payments and decisions): a refund is asked exactly once if paid and upheld, never otherwise;
  - against a scratch DB: idempotent filing, the window rules, decisions cannot be changed;
  - a DB property test (25 random interleavings; every step runs twice at once, like a redelivery or a double click; late payments): each paid objection gets exactly one `objection.upheld` if upheld, none if rejected.
- `services/payment/test/objection-fee.test.ts`: duplicate callback → paid once, `objection-fee.settled` not `fee.settled`; `objection.upheld` applied three times (two at once) → one refund, one refund request.
- `tests/e2e/objections.test.ts`: through the real services and the gateway simulator, with every callback sent twice.
- Scenario 9: `pnpm scenario 9 --size 12000` (default 1200). 5% of payments hit a gateway timeout and are retried; every success callback arrives twice, one late; 6 of 20 questions are upheld. It checks the gateway ledger: each objection charged once, each upheld one refunded once, no rejected one refunded.
- Invariant 1 checker: upheld objections refunded (FAIL if still not refunded 2 minutes after the decision), no `objection_upheld` refund without an upheld decision, gateway net per objection 0 or 1 (0 once upheld), no attempt refunded twice.

## Interview questions
- *An upheld event is delivered twice. What stops a second refund?* Three things: the inbox, the unique refund per attempt, and the gateway's `refundId` key.
- *A candidate pays after the experts decided.* The stored decision is applied when the payment arrives, under the same question lock. Upheld means refunded.
- *Why can't experts reverse a decision?* An upheld one may already be refunded. A reversal would need a new, deliberate process (charge again?), not an edit.
