# Learning notes 07: Scoring, answer keys, re-scoring, normalisation

## Requirements (brief)
- **Marking:** +1 correct, −0.25 wrong, 0 blank. A dropped question gives everyone +1. A question with two correct answers accepts either.
- **Normalisation:** `(raw − shift mean) ÷ shift sd × overall sd + overall mean`, rounded to 2 dp.
- **S8:** 3,000 unreadable sheets go to people; "the rest of scoring does not wait for them unless it must. Decide when it must."
- **S10:** a revised key (3 answers changed, 1 dropped) → re-score, re-normalise, and each candidate sees why their marks changed.
- **S11:** a worker crashes halfway through re-scoring 3 lakh sheets.
- **S16:** a corrupt image doesn't block anything, and someone is told.
- **I5:** every mark traces to its sheet image, key version and normalisation version.

## Design
- **Everything that changes marks is versioned data, never an update:**
  - answer keys: `(exam, shift, version)`;
  - sheets: `sheetVersion` from scan;
  - scores: `(sheet, sheetVersion, keyVersion)` primary key;
  - normalisations: `(exam, version)`, with the key versions used and a hash of the inputs;
  - normalised marks: `(exam, version, candidate)`, pointing to the sheet, its version and the key version.
- **Pipeline:**
  1. `sheet.received` → the worker reads the PNG from S3 →
     - **corrupt** (bad CRC, wrong sheet id, or the shift differs from the batch): set aside, alert row, error log; no retry loop, so nothing behind it waits;
     - **needs_review** (a `?` mark): to the review queue;
     - **read:** scored against the shift's current key.
  2. `POST /admin/keys` → new key version and `answer-key.published` → one enumeration → 1,000-sheet chunk jobs → workers score idempotently → the last chunk triggers normalisation.
  3. Normalisation runs only when nothing is pending. Re-running with unchanged inputs returns the same version.
- **Key publish vs a sheet arriving at the same moment:** per-(exam, shift) advisory lock, shared for scoring a sheet and exclusive for publishing a key. Either the sheet commits before the key (and the enumeration sees it) or it is scored against the new key.
  - Proof: `race.test.ts`. Without the shared lock it failed about 1 run in 3; it runs the race 3 times per run.

## Scenario 8 decision ("unless it must")
- Raw scoring never waits for people.
- **Normalisation must wait** for the review queue to empty. A shift's mean and sd depend on every sheet in it, so normalising early would change every candidate's mark later.
- Publishing results (R1) waits for a normalisation built on the final keys (invariant 6).
- Corrupt sheets don't block normalisation; they are counted in `excluded` and alerted. Results publication must refuse while any are unresolved: a rescan goes through scan's replacement endpoint → `sheetVersion` n+1 → scored normally.

## Why marks changed (S10)
- `GET /scoring/candidates/:id?exam=` returns:
  - `current` (sheet, sheet object key, key version, normalisation version, raw, normalised);
  - the full `history`;
  - `changes`: each question whose key differs between the previous and the current key version, with `dropped` or `answer changed`, what they marked, and the points before and after.

## Crash during re-score (S11)
- Fault switch: Redis `faults:scoring-worker:crashAfter=N` → `process.exit(1)` after N sheets. The e2e test asserts it fired and the chain still finished.
- Each chunk is a message. A crash means redelivery, and `on conflict do nothing` on the score key makes it harmless.
- Progress = scores for the key version ÷ the re-score total, an indexed count.

## Mistake found at scale (worth remembering)
- The first 3-lakh run checked "is everything scored?" across the whole exam after **every** chunk, under the normalisation lock.
  - Chunks queued on the lock until they hit the 120 s statement timeout, and throughput collapsed.
  - Fix: a cheap indexed gate (scores for this key version ≥ total) first; only the last chunks run the full check.
  - Lesson: a correctness check that is O(all data) must not sit on the per-item hot path.

## What review found (and the fixes)
- **Normalisation saw several snapshots.** A key published between "is anything pending?" and "read the rows" could silently drop a whole shift.
  - Fix: one REPEATABLE READ snapshot for every check and the rows, plus a try-lock.
  - If the lock is busy: a chunk message retries; an API caller waits briefly and retries.
- **The progress gate could stay shut for good** when an enumerated sheet turned unreadable before its chunk ran.
  - Fix: progress = finished chunks (`rescore_chunks`, so a redelivery counts once). The last chunk runs the full check, which copes with status changes.
- **Nobody normalised after the review queue emptied.** Fix: resolving the last open review triggers normalisation.
  - It first failed intermittently in tests: the live worker held the lock, so the API gave up on "busy". That is now the bounded retry described above.
- **"Why did my mark change" now gives `reasons`:** `answer key revised`, `sheet replaced`, or `shift or overall statistics changed`, plus per-question `changes` for a key revision.
- A revised key must keep the same number of questions.
- **Deferred to later blocks (decided here):**
  - **Completeness is checked at publication (R1), not here.** Results publish only if:
    1. scan reports every manifest received, with no conflicts;
    2. no sheet is corrupt or awaiting review;
    3. the normalisation's input hash equals a fresh recompute;
    4. every shift's key is marked final.
  - The C6 invariant checker compares scan's sheet count with scoring's (a `sheet.received` dead-lettered in scoring would otherwise be invisible) and alerts on non-empty DLQs.

## Interview questions
- *Why per-shift keys?* Each shift sits a different paper. The brief's story (a revised key applied to two shifts but not the third) is why normalisation records the exact key version per shift it used.
- *Two chunks finish at once: two normalisations?* No. Normalisation takes an advisory lock and compares an input hash. The second sees the same inputs and returns the existing version.
- *A sheet is rescanned after normalisation.* New `sheetVersion` → scored → a manual or next automatic normalisation creates version n+1. The history keeps both.

## Later fix: no normalisation of half-arrived sheets
- **Found by a clean-suite run:** a key published for a shift with no sheets yet triggered an automatic normalisation. When the other shifts' sheets were already scored and no review was open yet, this made a v1 from partial data.
- **Rule now:** key and re-score triggers only **refresh** an existing normalisation. The first version comes from the last resolved review or an explicit `POST /admin/normalisations`.
- **Test:** `review-findings.test.ts` ("automatic normalisation only refreshes an existing one").

## Later fix: a rescan lost to a race (found by the invariant checker)
- **Symptom:** after a full suite, the checker reported one sheet "lost": scan held v2 (a rescan), scoring held v1 (corrupt).
- **Cause:** v1 and v2 of a *new* sheet were consumed at the same time.
  1. Both read "no row" (`select … for update` locks nothing when there is no row).
  2. v2 inserted.
  3. v1's `on conflict do update` then overwrote it.
- **Fix:** the upsert only overwrites an older version (`setWhere sheet_version < excluded.sheet_version`). The loser returns no row and does nothing else.
- **Test:** 20 concurrent v1/v2 pairs. Before the fix, 16 of 20 were lost; after it, none.
- **Lesson:** "check, then write" needs a row to lock. For a row that may not exist yet, put the condition in the write itself.
