# 11 Results: publish at the minute, never silently change

**What:** a `results` service (API + worker) that turns a final normalisation into a merit list, shows it to everyone at the announced minute, keeps every correction as a numbered revision, and serves lookups from Redis.

## The publication gate (invariant 6)
A publication request is refused (409, with the reasons) unless:
- **scan** holds every declared sheet with no conflicts (`/internal/scan/exams/:exam/completeness`);
- **scoring** says the normalisation is the exam's latest, every key it used is **final** and still the latest for its shift, no sheet waits for review or a rescan, nothing awaits re-scoring, and a fresh recompute of its inputs gives the same hash (`/internal/scoring/.../publishable`). All of this runs in one REPEATABLE READ snapshot.
- Experts mark a key final with `POST /admin/keys/:exam/:shift/:version/final` (a status on the version; its answers never change).

## The announced minute
- `publishAt` is compared with the **settable clock** on every lookup, so "the minute" is the same for every API copy and testable without waiting.
- Before it, the lookup says `not-published`, and even staff get 403 on the merit list.
- The merit list is built and loaded into Redis *before* the minute, so at the minute nothing has to happen: it simply becomes visible.

## Revisions (invariant 7)
- Every publication is revision n+1 with a required reason; a correction must go live after the one it corrects. Nothing is edited.
- The candidate sees every published revision, its reason, and the change in marks and rank.
- The same request twice (double click) returns the same revision.

## Lookups keep working (scenario 12)
- Lookups read Redis only. Scoring, scan and registration are not on the path; their outage changes nothing.
- A lost Redis key falls back to the results database (250 ms Redis timeout), and `POST /admin/results/:exam/read-model/reload` reloads it all.
- Runner 12, local laptop: 5,000 lookups at the minute with scoring stopped: 5,000/5,000 served, p50 90 ms, p95 192 ms (200 in flight, client in the same Docker network).

## Rebuild (scenario 18)
- The merit list is derived from history that never changes: scoring's normalisation version (immutable) plus dates of birth.
- `DELETE …/merit` (the drill), then `POST …/rebuild`: the worker recomputes, compares with the published hash, and restores the list only if it matches.
- Merit order is total (normalised desc, wrong asc, DOB asc with unknown last, candidate id), so the same inputs always give the same list; a property test checks shuffle invariance.

## How we know
- `services/results/test/merit.test.ts` (property: any input order gives the same ranks and hash).
- `services/results/test/results.test.ts` (minute, gate, revisions with history, rebuild, read-model loss).
- `services/scoring/test/publication.test.ts` (gate: not final, not latest, reviews pending, newer normalisation).
- `tests/e2e/results.test.ts` (through the real services with the settable clock).
- Checker: I6 (keys were final before the request, no newer normalisation existed, every normalised mark is in the list, early lookups probed) and I7 (revision sequence, reasons, order, merit hash still matches). Planting a silent +1 on one mark made I7 FAIL.

## Limits
- The candidate id comes from the sheet. In the demo, hub-generated sheets carry random ids, so DOB is unknown for them (sorts last).
- Redis memory: about 150–250 bytes per candidate per revision, so 9 lakh × 2 revisions is roughly 0.5 GB. The local Redis limit is 256 MB; see operations.md.
- Departments are not notified of revisions yet (scenario 14).
