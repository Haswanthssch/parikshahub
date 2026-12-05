# C3 Admit Cards Implementation Plan

**Goal:** One PDF admit card per allocated candidate (photo, centre, shift, QR that anyone can check).
- Generated in the background by a scalable worker. A worker killed halfway still finishes with no gaps and no duplicates (scenario 4).
- A photo change regenerates only that card and jumps the bulk queue (scenario 5).
- Candidates see where their card is while generation runs (scenario 6).
- A replaced card shows invalid everywhere, including its QR (invariant 8).

**Architecture:**
- New service `admitcard`, with its own database `admitcard`:
  - `admitcard-api`: release, status, download, QR verify.
  - `admitcard-worker`: generation; `--scale` safe.
- Registration owns candidate data and photos. It stores photos in S3 and announces `candidate.photo-updated.v1`.
- Admitcard pulls the card data it needs from a registration internal HTTP endpoint at generation time. No service reads another's database.
- The bulk run is fed through the RabbitMQ priority queue `admitcard.generate` (x-max-priority 10):
  - bulk chunks of 500 candidates at priority 1;
  - urgent single-candidate jobs at priority 10;
  - worker prefetch 1, so an urgent job is the next one taken.
- PDFs live in S3 under a content key (sha of the card inputs). Re-generating the same inputs overwrites the same object, so a crash can never leave two different files for one card.

**Spec:**
- Brief: Facts (admit cards); scenarios 4, 5, 6; invariant 8; Architecture (priorities, object storage, read models).
- `docs/design.md`.

## Global Constraints
- **A card's inputs:** `(runId, centreCode, shift, seatType, photoVersion)`.
  - A valid card whose inputs equal the desired inputs means nothing to do.
  - Otherwise a new version (n+1) is written, and the previous one becomes `replaced` in the same transaction.
  - One `valid` card per applicant, enforced by a partial unique index.
- **Release** = all seats of one completed allocation run. The release consumer pages through the run's applicant ids from registration (10,000 per page). For each page, in one transaction:
  - insert `card_requests` (release, applicant, seq) with `on conflict do nothing`;
  - write the outbox chunk events;
  - advance the cursor.
  A crash resumes from the cursor.
- **Status for a candidate:** `not_released | queued (aheadOfYou ≈ seq − release.generated) | ready | none` (not allocated).
- **QR token** = `base64url(cardId).hmac`. `GET /verify/:token` → `{valid, status, centreCode, shift, rollMasked}`. It shows no name, photo or date of birth (invariant 10; ADR 0005).
- **Fault switch for scenario 4:** Redis `faults:admitcard-worker:crashAfter` = N makes the worker `process.exit(1)` after its Nth card. Docker restarts it.

## Review Focus
1. Worker killed between S3 upload and DB commit → redelivery regenerates the same content key and commits once.
2. An urgent photo job and a bulk chunk for the same candidate at the same time → one valid card, with the newest photo (advisory lock per applicant).
3. Photo updated before the bulk chunk reaches the candidate → the bulk chunk sees matching inputs and skips.
4. Registration down during generation → the chunk retries with back-off; status and download still serve from admitcard's own DB and S3.
5. Releasing the same run twice → no duplicate requests or cards.

## Tasks
1. **Registration:** photo upload `PUT /applications/:id/photo` (S3, `photo_version`, outbox `candidate.photo-updated.v1`), and internal endpoints `GET /internal/allocation/runs/:id/applicants?after&limit` and `POST /internal/admit-data`. Tests: e2e photo upload → event; internal endpoints shape.
2. **Admitcard service + worker:** schema, release consumer, generate consumer (pdfkit + qrcode), status, download, verify, photo-updated consumer → urgent job; compose services; TOPOLOGY. Tests:
   - e2e release → every allocated applicant has exactly one valid card, and the PDF downloads;
   - the crash fault switch → still no gaps or duplicates;
   - photo update → new version, old QR invalid, jumped the queue;
   - status during a run → queued with `aheadOfYou`.
3. **Docs:** learn/05-admit-cards.md, events.md, STATUS. A manual run on the 2-lakh seed: kill the worker, measure throughput.
