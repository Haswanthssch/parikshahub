# ParikshaHub

> A government recruitment exam platform, from application to final result, built to stay correct when messages repeat, workers crash and vendors go down.

![TypeScript](https://img.shields.io/badge/TypeScript-Node%2024-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![RabbitMQ](https://img.shields.io/badge/RabbitMQ-4-FF6600?logo=rabbitmq&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)
![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
![Tests](https://img.shields.io/badge/tests-157%20passing-brightgreen)

ParikshaHub covers the whole exam cycle for about 9 lakh candidates: applications and fees, exam centre allocation, admit cards with QR verification, answer sheet scanning, scoring and normalisation, answer key objections with refunds, timed result publication, and SMS/WhatsApp notifications.

It was built as the Algohire full-stack take-home assignment.

> **No live URL, per Algohire's update (5 Dec 2026).** The system runs locally with one command. A scaled-down setup is load tested, and [docs/operations.md](docs/operations.md) explains how it grows to full size.
>
> 🎥 **Video walkthrough (2:32):** [docs/demo/parikshahub-demo.mp4](docs/demo/parikshahub-demo.mp4) (narrated with an AI voice, Microsoft neural TTS; every output shown is from a real run)

---

## Table of contents
- [Features](#features)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Usage](#usage)
- [Testing](#testing)
- [Scenarios and invariants](#scenarios-and-invariants)
- [Performance](#performance)
- [Project structure](#project-structure)
- [Documentation](#documentation)
- [Limitations](#limitations)

---

## Features
- **Applications:** idempotent submission (an `Idempotency-Key` makes retries safe), one application per mobile number, photo upload.
- **Fees:** payment gateway integration that charges a candidate at most once, even with timeouts, duplicate callbacks and late callbacks. A reconciler and an exactly-once refund worker back it up.
- **Centre allocation:** deterministic allocation across 30 districts and 3 shifts. It never overfills, meets ground-floor and scribe needs, and a rerun gives identical seats.
- **Admit cards:** PDF generation with priority queues (a photo update jumps the queue) and HMAC-signed QR codes. Replaced cards become invalid everywhere.
- **Scanning:** resumable hub uploads checked against SHA-256 manifests. Corrupt sheets raise an alert and never block the rest.
- **Scoring:** answer key versions, re-scoring, normalisation across shifts, a manual review queue, and full traceability from every mark to its sheet image.
- **Objections:** paid objections, expert decisions per question, and an exactly-once refund for every upheld objection.
- **Results:** published at an announced minute (never early), numbered revisions with reasons, and a Redis read model that keeps serving when scoring is down.
- **Notifications:** rate-limited SMS and WhatsApp. Undelivered messages are found from missing receipts and retried on the other channel, with no duplicates.
- **Auth:** HttpOnly JWT sessions and role-based access, denied by default. A candidate can only ever see their own data.

## Architecture

```mermaid
flowchart LR
  C[Candidate / Staff] -->|HTTPS + session cookie| REG & PAY & ADM & SCO & RES
  HUB[Scan hubs] -->|uploads + SHA-256 manifest| SCAN

  subgraph Services["Services (each owns its Postgres DB)"]
    REG[registration :4001]
    PAY[payment :4002]
    ADM[admitcard :4003]
    SCAN[scan :4004]
    SCO[scoring :4005]
    RES[results :4006]
    NOT[notification :4007]
  end

  Services <-->|outbox → events → inbox| MQ[(RabbitMQ<br/>ph.events)]
  PAY <--> GW[Payment gateway]
  NOT --> SMS[SMS / WhatsApp vendors]
  ADM & SCAN --> S3[(S3 object store)]
  RES --> R[(Redis read model)]
```

- **Each service owns its own database.** Services talk only through events and read-only `/internal` APIs.
- **Transactional outbox and inbox.** A service writes its event in the same transaction as its data. Consumers dedup by event id. A message may arrive twice or late, but it never takes effect twice.
- **Retries and dead-letter queues per queue.** Failed messages retry with backoff, then go to a dead-letter queue (DLQ) that can be redriven.
- **Workers run separately from the APIs.** You can scale them on their own, e.g. `--scale scoring-worker=4`.
- **Settable clock.** A clock offset kept in Redis lets the publish minute and deadlines be tested without waiting.
- **Simulators.** The payment gateway, scan hubs and SMS/WhatsApp vendors are simulated, with fault switches: timeouts, drops, outages.

Design decisions are recorded in [docs/adr/](docs/adr).

## Tech stack
| Layer | Technology |
|---|---|
| Language / runtime | TypeScript on Node.js 24 |
| HTTP | Express 5, Zod validation |
| Database | PostgreSQL 17 with Drizzle ORM (one database per service) |
| Messaging | RabbitMQ 4 (topic exchange, retry tiers, DLQs, priority queues) |
| Cache / read model | Redis 7 |
| Object storage | SeaweedFS (S3 API) |
| Documents | PDFKit, QRCode |
| Logging | pino (JSON, trace ids across HTTP and events) |
| Testing | Vitest, fast-check (property tests), k6 (load) |
| Packaging | pnpm workspaces, Docker Compose |

## Getting started

### Prerequisites
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) with Compose v2
- About 8 GB of free memory for the full stack
- Node.js 24 and pnpm 10 only if you want to run tools outside Docker

### Run it
```bash
git clone https://github.com/Haswanthssch/parikshahub.git
cd parikshahub
docker compose up -d --build --wait
```
This starts Postgres, Redis, RabbitMQ, the object store, 7 services, 7 workers and the simulators, and waits until all are healthy.

| Component | URL |
|---|---|
| Services: registration · payment · admitcard · scan · scoring · results · notification | `http://localhost:4001` … `4007` |
| Simulators: gateway · hub · SMS · WhatsApp | `http://localhost:4100` … `4103` |
| RabbitMQ console | http://localhost:15672 (`ph` / `ph`) |
| Postgres | `localhost:5433` (`ph` / `ph`) |

### Stop it
```bash
docker compose down       # stop, keep data
docker compose down -v    # stop and wipe all data
```

## Usage

### Demo logins
| Role | How to log in |
|---|---|
| Candidate | `POST /auth/candidate` with `applicationId` + `dob` (10 failed tries lock that id for 15 minutes) |
| Staff | `POST /auth/staff` with username `admin`, `finance`, `expert`, `department` or `hub`, and password `demo-pass` |

> Demo credentials and secrets in `docker-compose.yml` are for local use only.

### Try it: PowerShell (Windows)
```powershell
# Apply (public). Use a new mobile number each time.
$body = @{ fullName="Asha"; mobile="9876500002"; dob="2001-04-09"; districtPrefs=@(4,9,17); needsGroundFloor=$false; needsScribe=$false; feeWaiver=$false } | ConvertTo-Json
$app  = Invoke-RestMethod -Method Post http://localhost:4001/applications -ContentType "application/json" -Headers @{ "idempotency-key"="try-1" } -Body $body
$ID   = $app.id

# Log in as that candidate and read your own data
Invoke-RestMethod -Method Post http://localhost:4001/auth/candidate -ContentType "application/json" -Body (@{ applicationId=$ID; dob="2001-04-09" } | ConvertTo-Json) -SessionVariable cand
Invoke-RestMethod http://localhost:4001/applications/$ID -WebSession $cand
Invoke-RestMethod http://localhost:4002/fees/$ID -WebSession $cand
Invoke-RestMethod http://localhost:4001/admin/stats -WebSession $cand        # 403: candidates are not staff

# Log in as admin
Invoke-RestMethod -Method Post http://localhost:4001/auth/staff -ContentType "application/json" -Body (@{ username="admin"; password="demo-pass" } | ConvertTo-Json) -SessionVariable adm
Invoke-RestMethod http://localhost:4001/admin/stats -WebSession $adm
```

### Try it: bash (macOS / Linux / Git Bash)
```bash
curl -s -X POST localhost:4001/applications -H 'content-type: application/json' -H 'idempotency-key: try-1' \
  -d '{"fullName":"Asha","mobile":"9876500002","dob":"2001-04-09","districtPrefs":[4,9,17],"needsGroundFloor":false,"needsScribe":false,"feeWaiver":false}'
ID=<id from the response>
curl -s -c cand.txt -X POST localhost:4001/auth/candidate -H 'content-type: application/json' -d "{\"applicationId\":\"$ID\",\"dob\":\"2001-04-09\"}"
curl -s -b cand.txt localhost:4001/applications/$ID
curl -s -b cand.txt localhost:4002/fees/$ID
```

The full API is in [docs/openapi.yaml](docs/openapi.yaml).

## Testing
```bash
docker compose run --rm tests                 # 157 unit, property and end-to-end tests inside the compose network
docker compose run --rm runner all --seed 21  # brief scenarios + invariant checker against the running system
docker compose run --rm runner check          # invariant checker only
```
Run one scenario: `docker compose run --rm runner <1|2|4|7|9|10|11|12|13|16|18> --seed N [--size N]`.

The runner is seeded, so a run can be repeated exactly. It injects real faults: killing workers, stopping services, vendor drops and gateway timeouts.

> Run the tests and the runner one after the other, not at the same time: the full stack plus both can exhaust a laptop's memory.

## Scenarios and invariants

**Invariant checker:** all 10 PASS.

| # | Invariant |
|---|---|
| 1 | A fee is charged at most once; an upheld objection is refunded exactly once |
| 2 | No centre or shift is ever over capacity |
| 3 | One seat per candidate; a rerun gives identical output |
| 4 | No answer sheet is lost or scored twice |
| 5 | Every mark traces to its sheet image, key version and normalisation |
| 6 | Results are published only when everything is scored, and nobody sees them early |
| 7 | Corrections are numbered revisions with reasons |
| 8 | A replaced admit card is invalid everywhere |
| 9 | Each candidate is notified once per channel |
| 10 | Nobody can see another candidate's data |

**Scenarios:** 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 16 and 18 pass; 17 is partial. Each one, with its evidence, is listed in [docs/solution.md](docs/solution.md).

## Performance
Result lookups load-tested with k6 (`docker compose --profile tools run --rm k6`), one `results-api` container on a laptop:

| Offered load | p95 latency | Errors |
|---|---|---|
| 250 req/s | 6.5 ms | 0% |
| 1,000 req/s | 17 ms | 0% |
| 2,000 req/s | 205 ms | 0% |
| 4,000 req/s | 364 ms p95, 12 s p99 (saturated at ~2,400 req/s) | 0% |

Other measured runs:
- 3 lakh sheets scored in 94 s, with a worker killed mid-run.
- 2 lakh admit cards generated through a worker crash.
- 9 lakh candidates allocated in 1.2 s (the pure allocation function).

How each part scales to full size, what to monitor and a rough monthly cost are in [docs/operations.md](docs/operations.md).

## Project structure
```
.
├── packages/shared/     # outbox, inbox, broker, retries, auth, clock, logging, HTTP helpers
├── services/
│   ├── registration/    # applications, centres, allocation worker, login
│   ├── payment/         # fees, gateway client, reconciler, refund worker
│   ├── admitcard/       # PDF + QR generation, verification
│   ├── scan/            # hub manifests and sheet uploads
│   ├── scoring/         # answer keys, scoring, normalisation, objections
│   ├── results/         # publication, revisions, Redis read model
│   └── notification/    # campaigns, SMS / WhatsApp delivery
├── simulators/          # payment gateway, scan hubs, SMS and WhatsApp vendors
├── tests/e2e/           # end-to-end tests against the running stack
├── tools/
│   ├── runner/          # seeded scenario runner and invariant checker
│   ├── load/            # k6 load test
│   ├── seed.ts          # deterministic demo data
│   └── redrive.ts       # move DLQ messages back to their queue
├── docs/                # design, ADRs, events, OpenAPI, operations, learning notes
└── docker-compose.yml
```

## Documentation
| Document | What's in it |
|---|---|
| [docs/solution.md](docs/solution.md) | What is built, scenario and invariant results, what was cut |
| [docs/operations.md](docs/operations.md) | Scaling, what breaks first, load test numbers, monitoring, cost |
| [docs/design.md](docs/design.md) | Derived requirements and key decisions |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public, candidate, staff and webhook endpoint |
| [docs/events.md](docs/events.md) | Events, queues, retry rules, webhooks |
| [docs/adr/](docs/adr) | Architecture decision records |
| [docs/learn/](docs/learn) | Concept notes: outbox, inbox, retries, tracing and more |
| [docs/STATUS.md](docs/STATUS.md) | Progress and known issues |

## Limitations
These were cut for time and are stated in [docs/solution.md](docs/solution.md):
- No web UI. The demo uses the API and the scenario runner.
- Scenarios not built:
  - 3: a centre cancellation that reallocates its candidates;
  - 14: departments receiving signed webhooks;
  - 15: late attendance.
- Scenario 17 is partial: events are versioned, but no second version runs side by side.
- Demo staff share one password. Production would use SSO with MFA for staff and OTP for candidates.

---

Built by **Haswanth Sai Sarath Chandu** for the Algohire Software Engineer (Full Stack) assessment.
