# Learning notes 06: Answer sheets from 30 hubs over poor networks

## Requirement
- 2 lakh sheet images a night. Uploads break halfway, and a hub sometimes uploads the same batch twice.
- **Invariant 4:** no sheet is lost, or scored twice, however many times it is uploaded.

## Protocol (resumable at sheet level)
1. `PUT /hub/batches/:batchId {hubId, shift, sheets:[{sheetId, sha256}]}` declares the manifest: what the hub *will* send. Declaring it again is a no-op; a different manifest under the same id is a 409.
2. `PUT /hub/batches/:batchId/sheets/:sheetId` sends the image bytes, with header `x-content-sha256`.
3. `GET /hub/batches/:batchId` returns `missing`. After a broken connection, the hub sends only those.

**Why sheet-level resume, not byte-range resume (like tus)?** A sheet is about 50–100 KB. Re-sending one half-sent sheet costs less than the complexity of resumable byte ranges, and per-sheet hashes still catch every corrupted transfer.

## Why nothing is lost or counted twice
- **The sheet id is the primary key.** It is assigned by the hub and printed on the sheet.
  - A second upload with the same bytes is a no-op (`duplicate: true`).
  - Different bytes for a sheet we already hold get a 409 and are never overwritten.
- **Hashes are checked twice:**
  - the bytes against the hash the hub sent (a corrupted transfer → 422, resend);
  - the bytes against the hash in the manifest.
- **Order of writes:** the image goes to S3 first (same key, so a retry is harmless). Then the sheet row and `sheet.received` commit in one transaction. A crash in between leaves no row, so the hub's retry completes it.
- **Proof:** a fast-check property test runs 60 random sequences of uploads, parallel duplicates, tampered bytes and crashes after the S3 put. Every held sheet is exactly the set of successfully uploaded ones, never overwritten, and announced exactly once.
- **Mutation check:** making the insert an upsert fails the property with the smallest counterexample, "two parallel uploads of one sheet".

## Hub simulator (`simulators`, port 4101)
- `POST /hub/upload {hubId, batchId, shift, sheets, seed, breakAfter?, force?, unreadableEvery?, corruptEvery?}`
- The sheets are deterministic from the seed. The "image" is a real 1×1 PNG whose `tEXt` chunk carries the OMR marks. `?` means a smudged mark a machine can't read, which goes to a person (scenario 8). A flipped byte breaks the PNG CRC, which makes a corrupt sheet (scenario 16).

## Measured
- One hub with 8 parallel connections: about 210 sheets/s (10,000 sheets in 47 s on a laptop).
- So 2 lakh sheets ≈ 16 min, and 30 hubs share the load.
- A batch holds up to 5,000 sheets, which keeps the manifest under the 1 MB JSON limit.

## Interview questions
- *A hub re-uploads yesterday's batch under a new batch id. What happens?* The sheet ids are the same, so every upload is a duplicate no-op. No new events.
- *The network flips a bit mid-upload.* The sha256 doesn't match, so it's a 422 and the hub resends. A sheet can't be stored with wrong bytes.
- *Why not dedupe by image hash alone?* Two genuinely different sheets can't share a hash, but the same sheet rescanned produces different bytes. The sheet id is the identity; the hash is the integrity check.
