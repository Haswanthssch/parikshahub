# Learning notes 05: 9 lakh admit cards in the background

## The requirement in plain words
- One PDF per candidate, with photo, centre, shift and a QR code anyone can check.
- **Scenario 4:** a worker is killed halfway, and the run still ends with no gaps and no duplicates.
- **Scenario 5:** a candidate changes their photo. Only their card is regenerated, and it jumps the bulk queue.
- **Scenario 6:** thousands check "where is my card?" while generation runs, and nothing falls over.
- **Invariant 8:** a replaced card shows invalid everywhere, including its QR.

## 1. Service boundary
- `admitcard` is its own service with its own database. It never reads registration's database.
- It asks registration's internal API for the card data (`POST /internal/admit-data`) when it generates a batch.
- It serves status, downloads and QR checks from **its own** database and S3, so candidates can still download cards while registration is down.

## 2. Release → requests → chunks (crash-safe enqueue)
- `POST /admin/admit-cards/releases {runId}` writes a release row and an event.
- The release consumer pages through the run's applicants, 10,000 at a time. For each page, in one transaction:
  - one `card_requests` row per applicant (the list of cards that **must** exist);
  - one chunk job per 500 applicants (outbox);
  - the cursor moves forward.
- If it crashes, it resumes from the cursor. Releasing the same run twice returns the same release.

## 3. Why a card can't be duplicated or lost
- **The card id is derived from its inputs:** `sha256(applicant, run, centre, shift, seat type, photo version)`. Same inputs, same id, same S3 key, same QR.
- **Killed after the upload but before the commit:** the redelivered chunk renders the same card, overwrites the same S3 object, and commits it once.
- **Killed after the commit:** the redelivered chunk sees the valid card with the same id and skips it.
- **The database refuses a second valid card:** a partial unique index allows only one `valid` card per applicant.
- **No gaps:** `missing` counts requests with no valid card, and must be 0 when the release is done.

## 4. Priority: urgent work overtakes bulk work
- `admitcard.generate` is a RabbitMQ **priority queue**: bulk chunks go in at priority 1, an urgent reissue at 10.
- Workers take one message at a time (prefetch 1), so the urgent job is the next thing any worker picks up. It doesn't wait behind 1,800 bulk chunks.
- **Race:** a bulk chunk read the old photo just before the urgent job wrote the new card. Two rules keep the right card:
  - an advisory lock per applicant serialises the two jobs;
  - a card with an older photo never replaces one with a newer photo.

## 5. "Where is my card?" is cheap
- The status lookup is two primary-key reads.
- "About N ahead of you" = my position in the run minus how many are done. One progress counter per release, updated **once per 500-card batch**: updating it per card made every worker wait on the same row, which halved throughput.

## 6. QR codes
- The QR holds `PUBLIC_URL/verify/<cardId>.<hmac>`.
- The HMAC stops forged cards from pointing at a real record.
- The database lookup catches replaced cards: a signature alone can't.
- The public page shows only valid or invalid, the centre, the shift and a masked roll number. No name, photo or date of birth (invariant 10, ADR 0005).

## 7. What review found (and the fixes)
- **Critical: a stale chunk from an older release could replace a newer card.** The guard only compared photo versions.
  - Fix: releases have a sequence number. A card from an older release never replaces one from a newer release. A card that was once replaced or revoked is never brought back.
  - When a newer release finishes enqueuing, cards of candidates it no longer seats are **revoked** (invariant 8: "withdrawn shows invalid").
- **Releasing a run that doesn't exist** used to finish as an empty release forever. Registration now answers 404 or 409, so the release keeps retrying, and finally lands in the DLQ where it can be redriven.
- **Photo upload used to hold a DB connection across the S3 call.** Now the photo is uploaded first to a unique key; the transaction only bumps the version. S3 calls have timeouts.
- **Registration leaving an applicant out of the admit data** used to leave a silent gap. Now the batch fails and retries, and if it keeps failing it lands in the DLQ.
- **The test did not prove the queue jump.** Chunks are now 100 cards. The test asserts that the new-photo card is ready **while bulk chunks are still queued**.
- **During enqueue,** candidates whose page isn't reached yet now see `preparing`, not "not allocated".

## Measured (laptop, 206,031 candidates)
- **1 worker:** about 30 cards/s with one card at a time; about 60 cards/s with 8 cards at once (CPU-bound on PDF rendering).
- **4 workers:** about 100 cards/s while the counter was updated per card (Postgres hot on one row); **about 200 cards/s** after batching it.
- **So:** 2 lakh in about 17 min; 9 lakh in about 75 min with 4 workers. Add workers and S3 capacity to go faster.
- **Scenario 4 at scale:** one worker crashed through the fault switch (after upload, before commit) and another was killed with SIGKILL mid-run. Result: 206,031 valid cards for 206,031 requests, 0 missing, 0 duplicates, every DLQ empty.

## Interview questions
- *A worker dies after uploading the PDF but before saving the row. What happens?* The message is redelivered. The card id comes from its inputs, so it re-renders the same card to the same S3 key and commits once. No orphaned "second" card exists.
- *How does a single reissue jump 9 lakh queued cards?* A priority queue plus prefetch 1. The urgent job is next for whichever worker frees up first.
- *Why not one message per card?* 9 lakh messages is fine for RabbitMQ, but 500-card chunks mean 1,800 messages, one admit-data request per chunk and fewer round trips. Idempotency is still per card.
