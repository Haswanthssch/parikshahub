# C2 Seat Allocation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Allocate every fee-settled applicant exactly one seat (centre, shift).
- No centre/shift is overfilled.
- Every accessibility need is met.
- Running again on the same data gives a byte-identical result.
- This covers scenario 2 and invariants 2–3.

**Architecture:**
- `allocate()` is a pure, deterministic function, unit- and property-tested at full scale (9 lakh) in memory.
- The registration service owns centres, allocation runs and allocations.
- An admin request creates a run plus an outbox event; the **allocation worker** (separate container) computes and writes the whole run in one transaction.
- Capacity is enforced a second time by the database: `seat_usage` rows with `CHECK (used <= capacity)`.

**Spec:** `docs/design.md` decisions 2 and 8. Brief: Controller quote, Allocation fact, invariants 2–3, scenario 2.

## Global Constraints
- 450 centres, 200–1200 seats each, 30 districts, 3 shifts. Capacity applies per (centre, shift).
- Order: accessibility candidates first (pass 1, ground-floor seats only). Then everyone else (pass 2).
  - Each pass goes by `(appliedAt, applicationId)` ascending.
  - Each candidate takes the first preference district with a free seat.
- Within a district, a seat is taken from the lowest `centreCode`, then lowest shift with space. Pass 2 uses general seats before ground-floor seats.
- `needsScribe` requires a ground-floor seat AND a free scribe slot at that centre/shift.
- No seat in any of the 3 preferences → the lowest-numbered district with space, flagged `outsidePreference`. No seat anywhere → `unallocated` (reported, never silently dropped).
- Only `feeSettled` applicants are allocated.
- Determinism: the result must not depend on input row order. `outputHash` = sha256 of the allocations sorted by applicationId.

## Review Focus
1. Input arrays in a different order → identical output (property: shuffle invariance).
2. Total capacity smaller than applicants → no overfill; the rest are `unallocated` (property).
3. An accessibility candidate whose preferred districts have no ground-floor seats → ground floor elsewhere (`outsidePreference`), never a general seat (unit test).
4. The allocation worker crashes mid-run → the redelivered message completes the run once; no half-written run (transaction + run status; e2e via run status + manual kill).
5. Two allocation requests at once → two runs, each complete and consistent; same output hash (e2e).

---

### Task 1: Pure `allocate()`
**Files:** create `services/registration/src/allocation/allocate.ts`; test `services/registration/test/allocate.test.ts`

**Interfaces (produces):**
```ts
type Centre = { code: string; district: number; seatsPerShift: number; groundSeatsPerShift: number; scribeSlotsPerShift: number };
type Applicant = { id: string; appliedAt: string; prefs: [number, number, number]; needsGroundFloor: boolean; needsScribe: boolean };
type Seat = { applicantId: string; centreCode: string; shift: 1 | 2 | 3; seatType: "ground" | "general"; outsidePreference: boolean };
type AllocationResult = { seats: Seat[]; unallocated: string[]; outputHash: string };
allocate(centres: Centre[], applicants: Applicant[], shifts?: number /*3*/): AllocationResult
```
- [ ] Tests:
  - table: preference order and application-time order; accessibility pass first; scribe needs a slot; fallback district flagged; unallocated when full; pass 2 uses general seats before ground
  - property (fast-check, random small worlds):
    - no (centre, shift) over seats or ground or scribe capacity
    - each applicant at most once
    - allocated + unallocated = all
    - ground/scribe needs always met when allocated
    - shuffle invariance
    - an unallocated applicant implies no seat suited to them was left free
  - scale: 900,000 applicants / 450 centres → runs, no overfill, under 15 s, same hash twice
- [ ] RED → implement (per-district cursors over (centre, shift) for general and ground pools; O(n)) → GREEN → commit `feat(allocation): deterministic pure allocation with property and scale tests`.

### Task 2: Schema, admin endpoints, allocation worker
**Files:**
- modify `services/registration/src/schema.ts` (+ migration)
- create:
  - `services/registration/src/allocation/{store.ts,worker.ts}`
  - `services/registration/src/admin.ts` (routes)
- modify `services/registration/src/main.ts`, `packages/shared/src/topology.ts`, `docker-compose.yml`
- test `tests/e2e/allocation.test.ts`

**Interfaces:**
- Tables:
  - `centres(code pk, district, seats_per_shift, ground_seats_per_shift, scribe_slots_per_shift, status 'active'|'cancelled')`
  - `allocation_runs(id uuid pk, status 'requested'|'running'|'completed'|'failed', input_hash, output_hash, allocated, unallocated, outside_preference, requested_at, completed_at, error)`
  - `allocations(run_id, applicant_id, centre_code, shift, seat_type, outside_preference, pk(run_id, applicant_id))`
  - `seat_usage(run_id, centre_code, shift, used, capacity, ground_used, ground_capacity, scribe_used, scribe_capacity, pk(run_id, centre_code, shift), CHECK used<=capacity, ground_used<=ground_capacity, scribe_used<=scribe_capacity)`
- Admin routes:
  - `PUT /admin/centres` (bulk upsert)
  - `POST /admin/applications/bulk` (demo seeding: inserts settled applicants; chunked)
  - `POST /admin/allocation/runs` → 202 `{runId}` (row + outbox `allocation.run-requested.v1`)
  - `GET /admin/allocation/runs/:id` → run row + capacity check from `seat_usage`
  - `GET /applications/:id/seat` → latest completed run's seat
- Worker `allocation-worker` consumes queue `registration.allocation-worker` (binding `allocation.run-requested.v1`, prefetch 1, handlerTimeoutMs 10 min):
  1. skip if the run is completed
  2. load inputs, compute
  3. one tx: insert allocations (chunks of 5000) + seat_usage + mark completed + outbox `allocation.completed.v1 {runId, outputHash, allocated, unallocated}`
  - on throw → retry tiers; the tx rolled back, so no partial run is visible
- [ ] e2e tests:
  - seed 30 centres + 3000 applicants (incl. accessibility), run → completed, no overfill, every ground-floor applicant on a ground seat
  - second run → same `outputHash`
  - two concurrent requests → both complete with the same hash
- [ ] RED → implement → GREEN (clean container run). Manual: kill `allocation-worker` mid-run on a 200k seed, start it → run completes once. Commit `feat(allocation): allocation runs via worker with DB-enforced capacity`.

### Task 3: Docs
- [ ] `docs/learn/03-allocation.md`; events.md (`allocation.run-requested.v1`, `allocation.completed.v1`); STATUS; design.md tie to scribe/ground decision. Commit.
