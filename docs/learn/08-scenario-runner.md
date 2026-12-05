# Learning notes 08: The scenario runner and the invariant checker

## Requirement (brief)
"A scenario runner: one command that runs any scenario end to end against the running system, injects the faults, and then checks every invariant. It must be repeatable from a seed."

## Usage
```
docker compose run --rm runner help
docker compose run --rm runner 4 --seed 7           # one scenario, then every invariant
docker compose run --rm runner all --seed 7         # 1, 2, 4, 7, 10, 11
docker compose run --rm runner check                # only the invariants (any time)
docker compose run --rm runner 2 --seed 1 --size 200000   # scale up (scenarios 2 and 4)
```
Exit code 0 means every scenario passed and no invariant failed. Anything else is 1.

## How faults are injected
| Fault | How |
|---|---|
| Gateway timeout, duplicate and late callbacks | gateway simulator `POST /sim/faults` |
| Hub upload breaks halfway; same batch twice | hub simulator `breakAfter`, `force` |
| Unreadable and corrupt sheets | hub simulator `unreadableEvery`, `corruptEvery` |
| Worker crash at a precise point | Redis `faults:<worker>:crashAfter` (admit card: after upload, before commit; scoring: after N sheets) |
| Worker killed from outside | **SIGKILL through the Docker Engine API** on the mounted socket, then start (no docker CLI in the image) |

## Repeatable from a seed
- The seed drives every input and every fault point. Examples: the upload break position, the crash-after count, which 3 questions change and which one is dropped, and the moment of the kill.
- Each run gets a namespace `s<scenario>-seed<seed>-run<n>` (a Redis counter), so the same seed can run again on the same system. Example: scenario 7 with seed 7 broke at 235/400 on both runs.
- Allocation and seeding use the seed directly; they are idempotent and global.

## The invariant checker (`tools/runner/invariants.ts`)
- It audits the **whole system**, not just the scenario's data. It reads each service's database read-only, plus the simulators' ledgers:
  - **I1:** the money that actually moved at the gateway (net charges per applicant ≤ 1), and no double-kept success in payment.
  - **I2:** seats used ≤ capacity and ground-floor capacity per centre and shift, in every run; accessibility needs met.
  - **I3:** one seat per applicant per run; every completed run with the same input hash has the same output hash.
  - **I4:** every sheet (and version) scan holds is in scoring; exactly one `sheet.received` per sheet version; nothing scored twice; nothing stuck unpublished. This **cross-service count** catches an event that was dead-lettered.
  - **I5:** every normalised mark links to an existing sheet, key version, normalisation and score, and its image is the one scan holds.
  - **I8:** at most one valid card per candidate; every ready request of the latest release has a valid card; a sample of replaced or revoked cards verifies as invalid **through the public QR endpoint**.
  - **I6, I7, I9, I10:** reported as N/A until their blocks exist.
- **The checker was tested by planting violations:**
  - shrinking a busy centre's capacity → I2 FAIL (18 over-full centre-shifts);
  - a sheet in scan that scoring never saw → I4 FAIL;
  - restoring both → PASS.
  - The DB refused the first capacity plant (`centre_ground_within_seats` check), which is defence in depth working.

## What the checker found on its first run
- I4 and I5 failed on a stack that had just run the test suite. Four test files called service code directly against the **live** service databases.
  - Their outbox events reached the real workers: scoring could not find the property test's in-memory images, and the reconciler chased fake attempts.
  - Fix: `scratchDb()` gives those tests their own migrated databases (`*_test`). After the full suite, every invariant passes.
  - Lesson: a test that writes to a live service's DB is a fault injected into production.

## Limits (honest)
- At the default `--size 3000`, allocation finishes in about 1 s, so the SIGKILL in scenario 2 may land after the run. Use `--size 200000` for a meaningful kill.
  - The 2-lakh manual run in STATUS killed the worker 3 s in, and the run completed on attempt 2 with the same hash.
- The checker reads databases directly. It is an auditor, not a service, and it never writes.
