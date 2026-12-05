# ParikshaHub

Exam platform from application to final selection: fees, centre allocation, admit cards, answer sheet scanning, scoring, objections, results and notifications. It is built to keep its invariants under duplicates, crashes and outages.

> Work in progress. See [docs/STATUS.md](docs/STATUS.md) for what works today.

## Quick start (needs only Docker)
```bash
docker compose up -d --build --wait     # infrastructure + services, healthy
docker compose run --rm tests           # full test suite inside the compose network
```

| Component | URL |
|---|---|
| registration API | http://localhost:4001 |
| payment API | http://localhost:4002 |
| RabbitMQ console | http://localhost:15672 (ph / ph) |
| Postgres | localhost:5433 (ph / ph) |

Try it:
```bash
curl -X POST localhost:4001/applications -H 'content-type: application/json' -H 'idempotency-key: demo-1' \
  -d '{"fullName":"Asha","dob":"2001-04-09","districtPrefs":[4,9,17],"needsGroundFloor":false,"needsScribe":false,"feeWaiver":false}'
curl localhost:4002/fees/<id from above>
```

## Documents
- [docs/design.md](docs/design.md): derived requirements and decisions
- [docs/events.md](docs/events.md): event and queue catalogue
- [docs/adr/](docs/adr): architecture decision records
- [docs/learn/](docs/learn): concept notes (outbox, inbox, retries, tracing)
- [docs/STATUS.md](docs/STATUS.md): progress, known issues
