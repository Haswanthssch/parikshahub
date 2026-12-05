# Learning notes 09: Telling 9 lakh candidates their result

## Requirement
- About 9 lakh notifications within 30 minutes of publication.
- IT cell: the SMS vendor takes 100 messages a second and silently drops about 2%. WhatsApp is more reliable and costs more, and its delivery receipts arrive late.
- **Invariant 9:** every candidate is told through at least one channel, and nobody gets the same notification twice on one channel.
- **Scenario 13:** candidates who were not reached are found and reached another way, with no duplicates.

## The arithmetic
- 9,00,000 messages / 1,800 s = **500 messages a second**.
- SMS at 100/s covers 1.8 lakh in 30 min. Sending everyone by SMS would take 2.5 hours.
- So **WhatsApp goes first**, at a rate we chose (ADR 0005 #9): 500/s by default, a simulator setting. Meta's WhatsApp Cloud API allows 80/s per number by default and up to 1,000/s on an upgraded tier, so 500/s is realistic for a board.
- **SMS is the fallback**, for anyone WhatsApp did not reach. At 100/s it covers up to 1.8 lakh in the window.

## How it works (service `notification`, API 4007, worker 4027)
1. **A campaign starts.** Results publishes `result.published.v1 {exam, revision, publishAt, reason}`. The worker makes campaign `result:<exam>:<revision>` and pages the candidate ids from results (`GET /internal/results/:exam/revisions/:rev/candidates?after=&limit=`). The cursor is saved with each page, so a crash resumes. Staff (and tests) can also start one with `POST /admin/notifications/campaigns {key, exam, revision, candidateIds?, publishAt?}`.
2. **The sweeper** (worker, every second, settable clock) does nothing before `publishAt`. Then, for each candidate who needs a next step, it records the message row and writes a send job (100 messages) to the outbox, in one transaction.
3. **Send workers** consume the jobs. Each message takes a token from a **Redis token bucket** for its channel (shared by all worker replicas), then goes to the vendor with the **message row id as the idempotency key**.
4. **Receipts:** the vendor POSTs `/vendor/receipts/:channel {id, status: delivered}`. A candidate counts as reached only on a receipt.

## One decision per candidate: `nextStep`
- Anything delivered → done.
- A message queued, or sent less than the timeout ago → wait (a receipt may still come).
- A channel with no message yet → send on it, WhatsApp first.
- Every channel tried and nobody reached → retry a channel whose vendor **refused** the message (it was never accepted), after the timeout, under the same id.
- A message the vendor **accepted** is never sent again. It may still arrive late, so a second send could be a duplicate. A silently dropped SMS is therefore covered by WhatsApp, not by a second SMS.
- A fast-check property test drives `nextStep` against 2,000 random vendor behaviours. Each channel is accepted at most once, and the candidate ends reached exactly when some channel would deliver. Mutation check: letting it resend an accepted message fails with `whatsapp: drop, sms: refuse`.

## Why nobody gets a duplicate
- Unique `(candidate, campaign, channel)` row in the database. The sweeper inserts with `ON CONFLICT DO NOTHING`, under a per-campaign row lock.
- The row id is the vendor's idempotency key. A retried send (timeout, crash, redelivered job) is the same message to the vendor, not a new one.
- A receipt only moves a row to `delivered`. A repeated or late receipt changes nothing.

## When a vendor slows down or stops
- **429 (over the rate):** the message stays `queued` and is not counted as an attempt. The job is retried with back-off (1, 2, 5, 10, 30 s).
- **5xx or no answer:** one attempt is counted. After 3 the message is `failed` and the sweeper moves the candidate to the other channel at once.
- **Back-pressure:** each worker holds at most 8 jobs. When a vendor slows down, the jobs wait in RabbitMQ and the messages wait in Postgres. Nothing floods the vendor and nothing is lost. A job that keeps failing ends in `notification.send.dlq`, for redrive.

## Simulators (`simulators`, SMS on 4102, WhatsApp on 4103)
- `POST /send {id, to, text, callbackUrl}` → 202. Over the rate → 429. The same id again → 202 with `duplicate: true`, and no second message.
- `POST /sim/faults {rate, dropRate, receiptDelayMs: [min, max], down}`. Defaults: SMS 100/s, 2% dropped, receipt in 0.1–0.5 s. WhatsApp 500/s, no drops, receipt in 2–10 s.
- `GET /sim/ledger?to=a,b` lists each message with how often it reached the phone. That is the oracle for "no duplicates".
- There is no real contact data in this system, so the candidate id stands in for the phone number.

## Settings
- `NOTIFY_RECEIPT_TIMEOUT_MS`: how long to wait for a receipt before falling back. Production would use about 10 minutes; compose uses 15 s so the demo is quick. WhatsApp receipts arrive late, so this must be longer than the slowest normal receipt.
- `WA_RATE` and `SMS_RATE` (worker and simulator): 500 and 100.

## Tested
- Property test of `nextStep` (above).
- Integration test (scratch DB, in-process simulators, real Redis): 300 candidates, WhatsApp down, 5% SMS dropped. Everyone ends reached, one ledger entry per candidate per vendor, nothing sent before `publishAt`, and the campaign ends `done`.
- e2e against compose: the same with 2% drops and WhatsApp coming back; and WhatsApp with late receipts, where nobody needs SMS.

## Limits
- The sweeper groups the campaign's recipients in SQL on each pass. That is fine for a demo; at 9 lakh a pass reads the whole campaign. The next step would be a "next check at" column with an index.
- If both channels accepted a message and neither sent a receipt, the candidate stays unreached and is counted as `unreached` in `GET /admin/notifications/campaigns/:key`. A person follows up.
- Receipt endpoints are not signed (a real vendor's signature would be checked).
