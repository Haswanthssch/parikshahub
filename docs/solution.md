# ParikshaHub: solution document

A living document, updated as each block lands. The last update is in git history.

- **Work clock:** started Sat 5 Dec 2026, 10:00 IST (confirmed by Algohire). Deadline Sun 6 Dec, 23:59 IST.
- **Deployment:** Algohire's update of 5 Dec says no deployment is needed. The system runs locally with one command, and growth is explained with local load-test numbers in `operations.md`.

## 1. What we built first, and why

The brief says "you will not finish", and it judges correctness under failure first. So the order was:
1. **The plumbing every invariant depends on:** outbox, inbox, retry tiers and DLQ, a settable clock and trace ids.
2. **The money and seat invariants:** fees, then allocation.
3. **The paper pipeline:** admit cards, then scan, then scoring.
4. **The scenario runner and invariant checker**, which prove the rest.

Results, notifications, auth/UI, objections and centre cancellation come after, in that order. Section 6 tracks the state of each.

## 2. Requirements we derived

The brief gives facts and quotes, not requirements. These are the requirements we read out of them; each one is something a test or the invariant checker can check.

| From | Requirement |
|---|---|
| Finance, invariant 1 | A fee is settled from whichever gateway signal says success first (callback or status query). A failure is final only after a status query confirms it. A second success for the same purpose is refunded automatically, exactly once. |
| Controller, invariants 2–3 | Allocation is a **pure function** of (centres, settled applicants). It is ordered by accessibility pass, then application time, then application id, a total order. Capacity is checked in code **and** by database CHECK constraints. Every run records its input hash and output hash. |
| Controller | Accessibility candidates are placed first, on ground-floor seats. Scribe candidates also need a scribe slot. They never get a general seat. |
| "Thousands of admit cards carried an old photo" | A card's id is derived from its inputs (applicant, seat, photo version). A newer input always wins. An older card shows invalid in its QR (invariant 8). |
| Scanning agency, invariant 4 | Sheet-level resumable upload against a declared manifest. The sheet id is the primary key and the content hash is stored, so the same bytes again are a no-op and different bytes under the same id are a conflict. |
| Subject experts, invariant 5 | Answer keys are versioned per (exam, shift). A question has a *set* of accepted options, or is dropped. Every score row names its sheet version and key version. Every normalisation names the key versions it used and a hash of its inputs. |
| "Revised key applied to two shifts but not the third" | A re-score is tracked chunk by chunk. Normalisation refuses to run while any shift's sheets are unscored against that shift's latest key. |
| Helpdesk | "Where is my card": the status endpoint shows the queue position. "Why did my marks change": a per-candidate trace lists the questions whose key changed, the sheet replacement, and the statistics shift. |
| Architecture | Each service owns its database; there are no cross-database reads. State and its event commit in one transaction (outbox). Every consumer is idempotent (inbox). |

## 3. Conflicts and open questions, and what we decided

The full table, with sources, is **ADR 0005**. Summary:

| Conflict or gap | Decision |
|---|---|
| 9 lakh SMS at 100/s takes 2.5 h; the brief wants 30 min | WhatsApp first at a configurable rate (default 500/s; Meta allows 80/s per number by default and up to 1,000/s upgraded), with SMS as the fallback for anyone without a receipt. One message per (candidate, notification, channel). Algohire confirmed that adding WhatsApp is acceptable. |
| Applicant with no seat in any of their 3 districts | Place them in the district nearest their first preference that has a suitable seat, flagged. If none has one, put them on the run's `unallocated` list with a reason, for staff. Nobody is silently dropped, and the checker proves it. Algohire confirmed both are acceptable. |
| 3 shifts over 2 days | Day 1: shifts 1 and 2. Day 2: shift 3. Day 2 afternoon is kept free for a re-exam. |
| Manual review vs "scoring must not wait" (scenario 8) | Raw scoring never waits. **Normalisation** of an exam waits until its review queue is empty, because the shift mean and SD depend on every sheet. Publication waits for normalisation on final keys. |
| Fee waiver verification | Self-declared at application; verified later. A rejected claim cancels the candidature. |
| Duplicate applications | One application per mobile number (unique index; 409 returns the existing id). |
| Re-running allocation after admit cards are issued | Not allowed. A centre cancellation moves only that centre's candidates (scenario 3, pending). |
| What the QR shows | A signed token. The verify endpoint checks the signature, then the database. It shows only status, exam, centre, shift and a masked roll number. |
| Merit ties beyond DOB | Application id last, so the order is total and a rebuild is exact. |
| Normalisation when a shift's SD is 0 | Everyone in that shift gets the overall mean. |

## 4. Architecture

```mermaid
flowchart LR
  subgraph Sims[Simulators]
    GW[payment gateway]
    HUB[scanning hub]
  end
  subgraph Reg[registration]
    RA[registration-api]
    AW[allocation-worker]
  end
  subgraph Pay[payment]
    PA[payment-api]
    PR[reconciler]
    PF[refund-worker]
  end
  subgraph Adm[admitcard]
    AA[admitcard-api]
    AC[admitcard-worker]
  end
  subgraph Scan[scan]
    SA[scan-api]
  end
  subgraph Sco[scoring]
    CA[scoring-api]
    CW[scoring-worker]
  end
  MQ{{RabbitMQ topic exchange ph.events<br/>per-queue retry tiers + DLQ, priority queues}}
  S3[(SeaweedFS S3<br/>photos, cards, sheets)]
  R[(Redis<br/>clock offset, fault switches, rate buckets)]
  PG[(Postgres<br/>one database per service)]

  RA -- application.submitted --> MQ --> PA
  PA <-- start / status query / HMAC callback --> GW
  PA -- fee.settled --> MQ --> RA
  RA -- allocation.requested --> MQ --> AW
  AA -- pulls completed run --> RA
  AA -- generate chunks, urgent reissues --> MQ --> AC
  RA -- photo.updated --> MQ --> AC
  HUB -- manifest + sheets --> SA
  SA -- sheet.received --> MQ --> CW
  CA -- answer-key.published --> MQ --> CW
  AC & SA & CW & RA --- S3
```

Every service writes its events to an **outbox** table in the same transaction as its state. A relay publishes them with publisher confirms. Consumers record `(consumer, eventId)` in an **inbox** in the same transaction as their effect. The full event and queue catalogue is in `docs/events.md`.

### Service and worker boundaries, with reasons

| Service | Owns | Workers | Why this boundary |
|---|---|---|---|
| registration | applications, photos, centres, allocation runs and seats | allocation-worker | Allocation needs applications and centres together, in one consistent snapshot. Splitting them would mean a distributed read for every run. |
| payment | fee accounts, attempts, refunds | reconciler, refund-worker | Money has its own truth (the gateway) and its own failure modes. Its database is the audit trail. Refunds run separately so that a slow gateway never blocks payments. |
| admitcard | releases, card requests, cards (PDF in S3) | admitcard-worker | Card generation is heavy (9 lakh PDFs) and spiky. Download traffic (scenario 6) must not touch registration. |
| scan | batches, manifests, sheets (images in S3), replacements | (none: the API does the work) | Ingestion faces the hubs' poor networks. It must accept and deduplicate fast and know nothing about scoring. |
| scoring | answer keys, sheets as scored, scores, re-scores, normalisations, review queue, alerts | scoring-worker | Keys, scores and normalisation version together, so that invariant 5's lineage lives in one database. |
| simulators | gateway and hub fault switches | — | One container, separate routers. The gateway keeps an in-memory charge ledger that the checker uses as the oracle. |

Each worker kind is its own compose service, so `docker compose up -d --scale scoring-worker=4` scales it alone, and `docker kill` can hit any one of them.

## 5. Key decisions (short records)

The long forms are in `docs/adr/`.

| ADR | Decision | Because |
|---|---|---|
| 0001 | **RabbitMQ.** Per-queue retry tiers (TTL queues that dead-letter back), a DLQ per queue, priority queues, prefetch for back-pressure. | Fan-out events plus work queues with priorities and DLQs in one broker. BullMQ has no pub/sub fan-out. Kafka is heavy on an 8 GB laptop and has no per-message priority or DLQ, and our replay history lives in each service's outbox. |
| 0002 | **Drizzle with one database per service**, plus migrations under an advisory lock. | It is SQL-shaped, so CHECK constraints, advisory locks and `SKIP LOCKED` stay visible. Separate databases make "no service reads another's DB" a physical fact. |
| 0003 | **SeaweedFS** as the S3 store. | MinIO no longer publishes public Docker images, so a fresh clone could not start it. SeaweedFS runs in one container, and the standard AWS SDK is used, so switching store is a config change. |
| 0004 | **Which gateway signal to believe:** success from either source is final; failure is final only after a status query. Duplicates are refunded. | The callback and the status query disagree, and neither is always right. Charging someone twice is worse than a delayed refund. |
| 0005 | The brief's open questions (section 3). | Indian board practice plus Algohire's answers. |
| — | **Settable clock:** `now()` = real time plus a Redis offset. | Publication minutes and deadlines can be tested without waiting. |
| — | **Content-addressed object keys** (`sheets/<id>/<sha>.png`, cards by input hash). | A retried upload can never overwrite a different version. |
| — | **Versioned data, never updates in place:** keys, sheets, scores, normalisations, releases. | Invariants 5 and 7, and "why did my marks change", fall out of the history. |
| — | **Normalisation in REPEATABLE READ under an advisory try-lock**, refused while any re-score chunk or review is open. | A normalisation can never mix two key versions, which was last year's withdrawn-results bug. |

## 6. Scenarios: what passes

"Runner" means `docker compose run --rm runner <n> --seed <s>`, which also runs the whole-system invariant check.

| # | Scenario | State | Proof |
|---|---|---|---|
| 1 | Gateway timeout, double callback, one an hour late | **pass** | `tests/e2e/payment*.test.ts`, property test (2000 random sequences), runner 1 |
| 2 | Allocation for 9 lakh: no overfill, accessibility met, identical rerun | **pass** | Pure function: 9 lakh in 1.2 s (unit test). End to end at 2 lakh with the worker SIGKILLed mid-run. Runner 2 asserts redelivery and an identical output hash. |
| 3 | Centre of 900 cancels three days before | cut (time) | not built |
| 4 | 9 lakh admit cards, worker killed halfway | **pass** | e2e test. Measured at 2 lakh: 206,031 cards, one worker crashed and one SIGKILLed, 0 missing, 0 duplicates. Runner 4. |
| 5 | Photo update after generation jumps the queue | **pass** | e2e test asserts the urgent card is ready while bulk chunks are still queued |
| 6 | Thousands poll card status during generation | **pass** | e2e test: 500 concurrent polls, all 200, each with a queue position |
| 7 | Hub upload breaks and resumes; another uploads twice | **pass** | property test (invariant 4, 60 random action sequences, a mutation check), e2e, runner 7 |
| 8 | 3,000 unreadable sheets go to review | **pass** (at the sizes run) | Review queue; normalisation refuses while reviews are open (runner 10 and 11) |
| 9 | 12,000 objections, upheld ones refunded once | **pass** (at 1,200) | ₹100 per objection through the same gateway flow; decided per question; refund unique per attempt. Property tests, e2e, runner 9 with gateway timeouts and duplicate callbacks: 1,200 charged once each, 360 upheld refunded once each, 840 rejected not refunded. |
| 10 | Revised key: 3 answers changed, 1 dropped; re-score, re-normalise, explain | **pass** | e2e, runner 10 (each candidate's trace lists the changed questions) |
| 11 | Scoring worker crashes while re-scoring 3 lakh sheets | **pass** | Measured: 3 lakh scored with a SIGKILL in 94 s, a revised key for 1 lakh re-scored and re-normalised in 53 s, DLQs empty. Runner 11 (crash switch and SIGKILL). |
| 12 | Results live at the minute; lookups survive scoring down | **pass** | Visibility from the settable clock; Redis read model with DB fallback. Runner 12: with scoring-api and scoring-worker stopped, 5,000/5,000 lookups at the minute (p50 83-90 ms, p95 192-611 ms on a laptop). e2e `results.test.ts`. |
| 13 | 9 lakh SMS at 100/s, 2% dropped | **pass** (at 1,500) | Runner 13: WhatsApp down, all 1,500 sent by SMS at 100/s, 33 silently dropped, found by missing receipts and reached on WhatsApp once it was back; 0 duplicates in either vendor ledger. Property test of the channel decision; e2e. |
| 14 | Corrected revision, a department down for a day | cut (time) | not built; intended design in events.md |
| 15 | Late, out-of-order attendance | cut (time) | not built |
| 16 | Corrupt sheet does not block, someone is told | **pass** | Decoded with a CRC; corrupt sheets become an alert row and never retry forever. Runner 10 and 11. |
| 17 | Event shape change, old and new side by side | partial | Envelopes carry a `version` and routing keys are `<type>.v<n>`; no second version exists yet |
| 18 | Merit list rebuilt from history | **pass** | Total merit order (property test); rebuild recomputes from scoring's immutable normalisation and compares hashes. Runner 12/18: 3,000 rows deleted, rebuilt, identical hash. |

### Invariants

| # | Holds? | How it is checked |
|---|---|---|
| 1 | yes (fees and objections) | property test; checker compares the gateway's ledger with payment's DB |
| 2 | yes | DB CHECK constraints, property test, checker (each run's capacity snapshot, ground and scribe limits) |
| 3 | yes | property test (shuffle invariance), output hash on every run, checker (everyone settled before a run is seated or listed unallocated) |
| 4 | yes | property test with a mutation check; checker cross-counts scan and scoring |
| 5 | yes | checker: every normalised mark links to a score, key version, normalisation and the sheet image scan holds |
| 6, 7 | yes | gate tests; e2e; checker: keys final before the request, no newer normalisation, every mark in the list, early lookups probed; revision sequence, reasons, merit hash unchanged (a planted silent change made it FAIL) |
| 8 | admit cards: yes | e2e plus checker (random sample of replaced cards through the public QR endpoint, with a positive control) |
| 9 | yes | unique (candidate, notification, channel); checker: settled campaigns fully reached, vendor ledgers show no repeat delivery per channel |
| 10 | **pass** | `packages/shared/src/auth.ts`: one deny-by-default gate in every service; candidates reach only their own records (`requireSelf`). Runner checker: logs in as a real applicant, asks for others' applications, seats, fees, admit cards, PDFs, results and marks (which exist for admin), all refused; e2e `auth.test.ts` |

## 7. Known bugs and limitations

- **Auth (A1):** candidates log in with application id + DOB (10 failed tries lock that id for 15 min); staff with seeded demo users `admin`, `finance`, `expert`, `department`, `hub` (password `demo-pass`, local demo only). A 1-hour HS256 JWT in an HttpOnly cookie (or `Authorization: Bearer` for the hub machine) is checked locally by every service. `/internal/*` is open inside the compose network only (production: mTLS or a private network). Objection-fee and payment-attempt ids are random UUIDs, not tied to the session yet. Production would use the state's SSO/IdP with MFA for staff and OTP for candidates.
- **Cut for time:** the web UI (the demo uses the API and runner), scenarios 3 (centre cancellation), 14 (departments and signed webhooks), 15 (late attendance) and 17 (two event versions side by side) are not built.
- **Centre cancellation (3), department notifications (14), late attendance (15) and event versioning side by side (17) are not built yet** (see section 6).
- Notification addresses are the candidate id (no real contact data); vendor receipts are not signed.
- **The gateway simulator keeps its ledger in memory.** A restart empties it, and the checker then says the gateway side is unchecked.
- **End-to-end throughput is ~500 applicants/s locally**, because each consumed message is one DB transaction. A full 9 lakh seed takes about 30 min on a laptop, so the end-to-end runs used 2 lakh; the pure allocator was measured at 9 lakh.
- **The admit card release counter (`generated`) undercounts after a crash.** The exact checks use `card_requests`.
- **APIs bind fixed host ports.** Running more than one copy of an API needs a load balancer; workers scale freely.
- **The runner mounts the Docker socket** (root-equivalent on the host). It exists only in the `tools` profile for local use.
- A seed repeats inputs and fault parameters, not the exact interleaving of a SIGKILL.
- The full list of deferred review findings is in `docs/STATUS.md` under "Known issues".

## 8. Where AI was used, and how its output was checked

- **Used for:** most code and docs were written with Claude Code (Anthropic) in pair-programming sessions, plus research for ADR 0005 (how Indian boards handle waivers, duplicates, centre changes and QR checks).
- **Checked by:**
  - **Tests written before the code**, and run to see them fail first.
  - **Mutation checks on the property tests:** a deliberate bug, such as a double charge, a lost sheet or a race in enumeration, was planted to prove each test catches it.
  - **A fresh AI reviewer on every block** before its merge. Its Critical and Important findings were fixed with a failing test first. Examples: re-running a seed collided on mobile numbers; checks that could not fail were replaced with ones that can; a stale chunk could overwrite a newer card.
  - **The invariant checker run against planted violations**, to show it fails when it should.
  - **Clean-state container suite runs** (`down -v`, `up --build`, `run tests`) before every merge.
  - **Manual fault runs at 2–3 lakh scale**, with real SIGKILLs and the numbers recorded.
  - **A re-read of the brief before each merge**, with a line in the PR for each requirement the block touches.
- **What AI got wrong and the checks caught:**
  - a test that polled two separate snapshots and was flaky;
  - property tests whose mutants survived until the actions were made concurrent;
  - a normalisation check that timed out at 3 lakh;
  - tests that wrote to the live service databases, found by the invariant checker itself.
