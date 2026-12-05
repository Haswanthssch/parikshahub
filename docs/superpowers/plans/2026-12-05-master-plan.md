# Master plan: from now to submission

> **Update (Sat 5 Dec, from Algohire): no deployment needed.**
> - Run locally and record the video.
> - Build a scaled-down version, explain how it grows, and put the load test results in the docs.
> - X1 (Oracle VM) is dropped.
> - L1 (k6) runs locally and its numbers go in operations.md together with the "how it grows" section.
> - The deadline is unchanged.

**Written:** Sat 5 Dec 2026, 16:07 IST. **Deadline:** Sun 6 Dec, 23:59 IST (about 32 h). No push after the deadline.

**Source of truth:** the brief PDF (`take-home_assessment_….pdf`). Re-read it before every merge and tally the feature against its words (see "Gates").

## Where we are
| Brief item | State |
|---|---|
| Scenario 1 (fee: timeout, duplicate and late callbacks) | done, tested |
| Scenario 2 (allocation, 9 lakh, deterministic) | done, tested; manual at 2 lakh with a kill |
| Scenarios 4, 5, 6, invariant 8 (admit cards) | built (C3). Finishing the clean-suite run and review |
| Invariants 1–3 | hold, with property tests for 1, 2, 3 |
| Architecture rules (outbox, inbox, retry/DLQ, priority, back-pressure, trace, settable clock, broker outage) | done (C0, H0) |
| Services | registration, payment, admitcard (3). Workers: allocation, reconciler, refund, admit card (4) |

## Feasibility (honest)
| Block | Brief level | Estimate |
|---|---|---|
| C3 finish | min (S4) | 1.5 h |
| C4 scan ingestion + hub simulator | min (S7) | 3 h |
| C5 scoring, versioned keys, normalisation, re-score | min (S10), strong (S11) | 5 h |
| C6 scenario runner + invariant checker | min | 3 h |
| D1 solution.md (first full version) | min | 1.5 h |
| **Minimum level total** | | **14 h**, done by about Sun 06:00 |
| R1 results read model, publish minute, revisions, merit rebuild | strong (S12), outstanding (S18) | 3.5 h |
| N1 notifications (SMS and WhatsApp simulators, fallback, dedup) | strong (S13) | 3 h |
| A1 auth + roles + plain React UI | required (login per role, invariant 10) | 4 h |
| ~~X1 deployment~~ | dropped by Algohire's update | 0 |
| L1 k6 load test of result lookups + operations.md numbers | required | 1.5 h |
| D2 openapi.yaml, operations.md, README final | required | 2 h |
| O1 objections + ₹100 refunds | strong (S9) | 2 h |
| S16 corrupt sheet to DLQ with alert | strong | 0.5 h (falls out of C4/C5) |
| S3 centre cancellation + allocation freeze | strong | 2.5 h |
| S14, S15, S17 | outstanding | 1.5–2 h each |
| **Everything** | | **about 45 h**, more than the time left |

**So:**
- Minimum level first, without exception.
- Then strong items in the order below.
- S14, S15 and S17 are the planned cuts.
- If an earlier block overruns, the cut list grows from the bottom of the order and solution.md says what was cut and why. This follows the brief: "an honest, well-reasoned submission at the minimum level beats an ambitious one that does not run."

## Order of work
1. **C3 finish:** the 2-lakh scenario 4 result, the clean suite, review, PR, merge.
2. **C4 scan:** scenario 7, invariant 4, scenario 16.
3. **C5 scoring:** scenarios 10 and 11, invariant 5, the scenario 8 decision.
4. **C6 runner:** `pnpm scenario <n> --seed <s>` plus the invariant checker; scenarios 1, 2, 4, 7, 10 through it.
5. **D1 solution.md.** The **minimum level is complete** here; checkpoint commit and push.
6. **R1 results:** scenarios 12 and 18, invariants 6 and 7.
7. **A1 auth + UI:** invariant 10, login per role.
8. **L1 load test (local k6)** plus the operations.md growth story.
9. **N1 notifications:** scenario 13, invariant 9.
10. **O1 objections:** scenario 9.
11. **S3 centre cancellation + freeze.**
12. **D2 final docs**, then a final brief audit (every scenario and invariant line against the code and tests), then make the repo public. The user records the video.

## Design of each block (fits what exists)
Common to every block:
- Each service owns its database.
- Events go through the outbox and the inbox.
- Bulk work runs on queues with retry and a DLQ.
- Files live in S3.
- Time comes from the settable clock.
- Faults are switched through simulator endpoints or Redis keys `faults:<component>:*`.

### C4 Scan ingestion (new `scan` service + hub simulator)
- **Upload protocol:** resumable at sheet granularity, which is simple and robust on poor networks.
  1. `PUT /hub/batches/:batchId {hubId, shift, sheets:[{sheetId, sha256}]}` declares the manifest. It is idempotent: the same batch again returns the same manifest.
  2. `PUT /hub/batches/:batchId/sheets/:sheetId` sends the image bytes. The sha256 is checked, the image is stored in S3 `sheets/<sheetId>`, and the sheet row plus `sheet.received.v1` commit together.
  3. `GET /hub/batches/:batchId` lists what is missing, so a broken upload resumes by sending only the missing sheets.
- **No loss, no double count (invariant 4):**
  - the sheet id is the primary key, with the content hash stored;
  - the same sheet uploaded twice is a no-op;
  - the same id with different bytes is a 409 and is flagged.
- **Hub simulator:** generates answer sheets from a seed. The "image" is a small PNG carrying the OMR marks in a text chunk; the generator also writes unreadable and corrupt ones on request. Switches: break after N sheets, upload the same batch twice, corrupt rate, unreadable rate.

### C5 Scoring (new `scoring` service + scoring worker)
- **Answer keys are versioned data:** `key_versions(shift, version, status provisional|revised|final, answers jsonb)`, where each question has a set of accepted options or is dropped.
- **Per-sheet scoring:**
  - consumes `sheet.received`;
  - reads the OMR marks from S3;
  - unreadable sheets go to `review_tasks` (scenario 8), and a person submits the marks through the API;
  - each mark is stored as `marks(sheet_id, key_version_id) unique`, with raw, correct, wrong and blank. It is idempotent, so a re-delivered sheet is never scored twice.
- **Scoring rule:** +1 correct, −0.25 wrong, 0 blank. A dropped question gives +1 to everyone. If a question has several correct options, any of them counts.
- **Re-score (scenarios 10, 11):**
  - publishing a revised key emits `answer-key.published`;
  - an orchestrator enqueues 1,000-sheet chunks for the affected shifts;
  - workers are idempotent per (sheet, key version);
  - a progress row per re-score tells us when the last chunk is done, and only then does normalisation run;
  - a crash mid-way is just a redelivery.
- **Normalisation is versioned data:** `normalisation_versions(version, key_versions used, per-shift mean and sd, overall mean and sd)`. The brief's formula, rounded to 2 dp.
- **Traceability (invariant 5):** each normalised mark points to its sheet, key version and normalisation version.
- **"Why did my marks change":** a per-candidate diff between two key versions (which questions changed, and the effect on raw marks).
- **Decision (scenario 8):**
  - raw scoring never waits for manual review;
  - normalising a shift waits for that shift's review queue to empty, because its mean and sd depend on every sheet;
  - publishing results waits for all shifts (invariant 6).

### C6 Scenario runner
- **Command:** `docker compose run --rm runner <scenario> --seed <n>`, a Node CLI in the tools profile with the docker socket mounted so it can kill containers.
- **What it does:** it seeds data deterministically from the seed, drives the documented HTTP APIs, injects faults (simulator switches, Redis fault keys, `docker kill`), then calls the **invariant checker**.
- **Invariant checker:** reads each service's admin check endpoint and recounts across services, for example:
  - gateway ledger charges minus refunds ≤ 1 per applicant;
  - seats ≤ capacity;
  - one valid card per seated applicant;
  - every received sheet has a mark.
- **Cross-service count:** scan's sheets = scoring's sheets per exam, and every DLQ is empty (a dead-lettered `sheet.received` is otherwise invisible).
- **Output:** a pass/fail table, with exit code 1 on any failure.
- Scenarios with an automated e2e test reuse the same steps.

### R1 Results (new `results` service; it is the read model)
- **Publication:** `POST /admin/results/publications {publishAt, normalisationVersion}`.
  - The results service pulls the final normalised marks and the candidates' tie-break data (DOB, wrong count) through internal APIs, builds the merit list and stores it **hidden**.
  - At `publishAt` (settable clock) it becomes visible to everyone at once, and Redis serves the lookups.
  - Before that minute every lookup gets "not yet", including for staff (invariant 6).
- **Publication gate (from the C5 review):** refuse unless all four hold:
  1. scan reports every manifest received, with no conflicts;
  2. scoring has no corrupt or needs-review sheets;
  3. the chosen normalisation's input hash equals a fresh recompute;
  4. every shift's key is marked final.
- **Corrections (invariant 7):** every correction is revision n+1 with a reason; the previous revisions stay visible.
- **Merit:** normalised marks descending, then fewer wrong answers, then earlier DOB.
- **Resilience:** lookups never call scoring, so they keep working with scoring stopped (scenario 12).
- **Rebuild (scenario 18):** the merit list is rebuilt from the results service's stored revision events (outbox history) and compared by hash with the published one.

### N1 Notifications (new `notification` service + SMS and WhatsApp simulators)
- **Conflict to document:** 9 lakh SMS at 100/s takes 2.5 h, but the brief wants everyone notified within 30 min.
  - **Decision:** WhatsApp is the primary channel for result day (faster, reliable, costs more). SMS goes at 100/s as the second channel, through a token bucket.
  - A candidate counts as reached when a delivery receipt arrives. Late WhatsApp receipts are handled by a timeout, and anyone without a receipt is retried on the other channel.
- **No duplicates per channel (invariant 9):** `(candidate, notification, channel)` is unique, and the same id is sent to the vendor as its idempotency key.
- **SMS simulator:** a 100/s limit (429 when exceeded) and 2% silent drops (accepted, never delivered, no receipt).

### A1 Auth + UI
- **Login (ADR 0005):** candidates use application id + DOB; staff use seeded users with a password.
- **Session:** a signed JWT in an HttpOnly cookie, checked by a shared `requireRole` middleware.
- **Ownership:** candidate routes use the token's own application id (invariant 10).
- **UI:** React + Vite, plain. Pages:
  - login;
  - candidate (application, fee, admit card status and download, result);
  - admin (allocation, release, publish);
  - finance (fees and refunds view);
  - expert (keys and objections);
  - department (selections);
  - public QR check.

### X1 Deploy
- Oracle VM (ARM): `docker compose -f docker-compose.yml -f deploy/compose.prod.yml up -d`.
- Caddy terminates HTTPS on a sslip.io hostname and exposes only the UI and the public APIs.
- Secrets are set in an env file, not committed. The demo data is seeded at start.

## Gates (the user's rules, applied to every block)
1. **Before coding:** a failing test for each behaviour, run and seen to fail.
2. **During:** run the block's tests at least every second step.
3. **Before the PR:**
   - a clean container suite (`down -v`, `up --build`, `run tests`), **run twice**;
   - for scale features, one manual run at 2 lakh.
4. **Brief tally:** re-read the PDF sections for the scenarios, invariants and architecture rules the block touches. Record in the PR body a line for each one, with the words it says and what we do.
5. **Review:** one fresh reviewer on the branch; fix Critical and Important findings with failing tests first.
6. **After merge:** update the STATUS scenario table and the learning notes. Give the user a short summary.

## Risks
- **Laptop capacity** (Postgres CPU at 2 lakh scale): measured numbers go in operations.md, with clear notes on what scales how.
- **The VM might not be ready in time:** the deploy scripts are written and tested locally. If there is no VM by Sunday 18:00 IST, the README says so honestly.
- **Context loss during long runs:** STATUS, the plans and the git log are the record. Re-read them, plus this plan and the brief, after any compaction.
