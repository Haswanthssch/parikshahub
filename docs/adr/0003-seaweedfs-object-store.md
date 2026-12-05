# ADR 0003 — SeaweedFS as the S3-compatible object store

**Status:** accepted (2026-12-05)

**Context.** The brief asks for "any S3-compatible store that runs locally". MinIO no longer publishes public Docker images (pull is denied), so a fresh clone could not start.

**Decision.** SeaweedFS single-container server with its S3 gateway on port 8333. Services use the standard AWS S3 SDK, so swapping to MinIO, R2 or AWS S3 is a config change.

**Consequence.** Locally the S3 gateway runs without identities (anonymous). The deployed instance must configure S3 identities; tracked in docs/STATUS.md.
