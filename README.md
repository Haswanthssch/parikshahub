# ParikshaHub

Exam platform from application to final selection: fees, centre allocation, admit cards, answer sheet scanning, scoring, objections, results and notifications. It is built to keep its invariants under duplicates, crashes and outages.

**No live URL, per Algohire's update (5 Dec 2026):** it runs locally with one command. There is a video walkthrough, and [docs/operations.md](docs/operations.md) explains how this scaled-down copy grows to full size, with measured load test numbers.

**Video (≤ 3 min):** _VIDEO_LINK_

## Run it (needs only Docker)
```bash
docker compose up -d --build --wait          # infrastructure, 7 services, workers, simulators — all healthy
docker compose run --rm tests                # full test suite (157 tests) inside the compose network
docker compose run --rm runner all --seed 21 # brief scenarios + the 10 invariants against the running system
docker compose run --rm runner check         # invariants only
docker compose --profile tools run --rm k6   # result lookup load test (see docs/operations.md)
docker compose up -d --scale scoring-worker=4 --no-deps scoring-worker   # scale a worker
```
Runner scenarios: `docker compose run --rm runner <1|2|4|7|9|10|11|12|13|16|18|all|check> --seed N [--size N]`.

## Demo logins
| Who | How |
|---|---|
| Candidate | `POST /auth/candidate` with `applicationId` + `dob` (10 failed tries lock that id for 15 min) |
| Staff | `POST /auth/staff` with username `admin`, `finance`, `expert`, `department` or `hub`, password `demo-pass` (local demo only) |

The session is an HttpOnly cookie (`ph_session`, 1 hour). Candidates only reach their own records. `/admin/*` is gated by role, and everything else is denied by default.

```bash
# apply (public), log in as that candidate, read your own application and fee
curl -s -X POST localhost:4001/applications -H 'content-type: application/json' -H 'idempotency-key: demo-1' \
  -d '{"fullName":"Asha","mobile":"9876543210","dob":"2001-04-09","districtPrefs":[4,9,17],"needsGroundFloor":false,"needsScribe":false,"feeWaiver":false}'
curl -s -c cand.txt -X POST localhost:4001/auth/candidate -H 'content-type: application/json' -d '{"applicationId":"<id>","dob":"2001-04-09"}'
curl -s -b cand.txt localhost:4001/applications/<id>
curl -s -b cand.txt localhost:4002/fees/<id>
curl -s -b cand.txt localhost:4001/admin/stats          # 403: candidates are not staff
# staff
curl -s -c admin.txt -X POST localhost:4001/auth/staff -H 'content-type: application/json' -d '{"username":"admin","password":"demo-pass"}'
curl -s -b admin.txt localhost:4001/admin/stats
```

| Component | URL |
|---|---|
| registration · payment · admitcard · scan · scoring · results · notification | http://localhost:4001 … 4007 |
| simulators: gateway · hub · SMS · WhatsApp | http://localhost:4100 … 4103 |
| RabbitMQ console | http://localhost:15672 (ph / ph) |
| Postgres | localhost:5433 (ph / ph) |

## Documents
- [docs/solution.md](docs/solution.md): what is built, scenario and invariant results, and what was cut
- [docs/operations.md](docs/operations.md): scaling, what breaks first, k6 numbers, monitoring, cost
- [docs/design.md](docs/design.md): derived requirements and decisions
- [docs/openapi.yaml](docs/openapi.yaml): every public, candidate and staff endpoint
- [docs/events.md](docs/events.md): event and queue catalogue, retry rules per queue
- [docs/adr/](docs/adr): architecture decision records
- [docs/learn/](docs/learn): concept notes (outbox, inbox, retries, tracing)
- [docs/STATUS.md](docs/STATUS.md): progress and known issues
