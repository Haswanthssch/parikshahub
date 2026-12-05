# Learning notes 03: Allocating 9 lakh seats fairly and repeatably

## The requirement in plain words
- **No centre/shift gets more candidates than it has seats** (invariant 2).
- **Every candidate holds exactly one seat, and running again gives exactly the same result** (invariant 3).
- **Accessibility needs must be met**: ground-floor seats, and scribes where needed.
- **Order:** district preference, then application time.

## 1. Pure function first
- **What.** `allocate(centres, applicants)` is a plain function: no database, no clock, no randomness. Same inputs give the same outputs.
- **Why.** Determinism is a requirement, and a pure function is the easiest thing in the world to make deterministic and to test. It also runs 9 lakh applicants in about **1.2 s** in memory.
- **How it stays deterministic:**
  - Candidates are sorted by `(appliedAt, applicationId)`, a *total order*: two different candidates can never tie. Input row order therefore cannot matter.
  - Centres are sorted by code; shifts are filled 1 → 3.
  - The property test shuffles the input and demands an identical result.

## 2. The rule, as a fair "queue"
1. **Pass 1:** accessibility candidates, earliest application first, each takes a ground-floor seat (plus a scribe slot if needed) in their first preference district that has one.
2. **Pass 2:** everyone else, earliest first, first preference district with any seat. General seats are used before ground-floor seats, so ground seats last longest.
3. **No seat in any preference:** the lowest-numbered district with space, flagged `outsidePreference`. **No seat anywhere:** reported as `unallocated`, never dropped silently.

**Conflict we resolved:** strict "preference then time" order could let early general applicants use up ground-floor seats before a disabled candidate's turn. Accessibility is a hard requirement, so those candidates go first (design.md decision 2).

## 3. O(n) with cursors
Seats only ever get used, never freed during a run. So "the first slot in this district with a free ground seat" can only move forward. We keep one cursor per (district, kind of seat) and never rescan from the start. That is why 9 lakh takes about 1 s, not hours.

## 4. The database checks it again
- The worker writes every seat **plus** a `seat_usage` row per (centre, shift) with `CHECK (used <= capacity)` (and the same for ground seats and scribes). A bug that overfilled a centre could not even be committed: the CHECK would reject the whole transaction.
- `GET /admin/allocation/runs/:id` re-counts from the seats themselves (`overfilledByRecount`), so even the usage rows cannot hide a problem.

## 5. Worker and crash safety
- `POST /admin/allocation/runs` writes a run row and an `allocation.run-requested` event (outbox) and returns 202.
- The allocation worker computes the run and commits **everything in one transaction**: all seats, usage rows, the "completed" status and the `allocation.completed` event.
- **Measured (203,012 applicants, 450 centres):**
  - Worker killed 3 s into a run → **0 rows** for that run in the database (nothing half-written).
  - After restart, the redelivered message completed the run: 203,012 seats, 0 overfilled, 0 accessibility violations, 0 duplicates.
  - Compute 3.8 s, total 13.5 s.
  - A second run gave the identical `outputHash`.

## 6. What review found (and why it matters)
- **"The database checks it again" was only half true.** `seat_usage.capacity` was copied from the same centre rows the algorithm used, so the CHECK compared the run with itself. If an admin lowered a centre's seats *after* a run (or while it was computing), the current allocation would silently overfill it.
- **Fixes:**
  1. Inside the write transaction the worker re-reads the centres with `FOR SHARE`. If they changed while it was computing, it throws and recomputes. The share lock also makes a concurrent centre update wait.
  2. `PUT /admin/centres` refuses (409) any change that would undercut the current allocation: fewer seats, ground seats or scribe slots than already used, or moving a centre with seated candidates to another district.
- **"Latest run" by clock time was wrong.** Our clock is settable for testing, so a run completed while the clock was set into the future stayed "latest" forever. Runs are now ordered by a database sequence (`completion_seq`), which only ever increases.
- **Runs that keep failing** used to stay `requested` forever, and an out-of-memory crash would retry endlessly (a crash never increments the retry header). Each delivery now counts an attempt in the database *before* any work. After 3 attempts the run is marked `failed`, with the last error.

## How we test it
| Test | Proves |
|---|---|
| rule tests (allocate.test.ts) | preference, time order, accessibility first, scribe slots, fallback, unallocated |
| property: never overfills… (1500 random worlds) | invariants 2 and 3, accessibility met, everyone accounted for |
| property: unallocated ⇒ no suitable seat left free | nobody is left out while a seat they could use is empty |
| property: shuffle invariance | determinism does not depend on input order |
| scale: 9 lakh | it runs at real size (1.2 s) with no overfill and the same hash twice |
| e2e allocation.test.ts | through the API + worker + DB, rerun gives the same hash, concurrent runs agree |

Mutation check: making a ground seat decrement the general counter made the property test fail with a 2-applicant, 1-seat counterexample.

## Interview questions
- *How do you guarantee the same result on a re-run?* A pure function with a total order on candidates and centres, no randomness, no clock. We prove it with a hash of the canonical output and a shuffle property test.
- *What if the worker dies mid-run?* One transaction: a crash means nothing was written. RabbitMQ redelivers the unacked request, and the run is recomputed from the same inputs, giving the same result.
- *What stops an overfill if the algorithm has a bug?* The database CHECK constraints on `seat_usage`, plus an independent recount in the run report.
- *Is this fair?* It is the classic "serial dictatorship": each candidate, in application-time order, gets their best available choice. Accessibility candidates go first because their need is a hard constraint.
