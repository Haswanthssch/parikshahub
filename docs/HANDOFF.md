# Handoff: ParikshaHub (Algohire take-home)

Read this first in a new chat, then `docs/STATUS.md`, `docs/solution.md`, `docs/superpowers/plans/2026-12-05-master-plan.md`, and the brief PDF.

## Hard facts
- **Deadline: Sun 6 Dec 2026, 23:59 IST.** Nothing may be pushed after it. The repo must be public at submission and contain no secrets or real personal data.
- **The brief:** `C:\Users\haswa.HASWANTH\Downloads\algohire\take-home_assessment_____software_engineer__full_stack_.pdf`.
- **No deployment** (Algohire update, 5 Dec): run locally, record a video of 3 minutes or less, build a scaled-down version, explain how it grows, and put the load-test numbers in the docs. The README must say "no live URL, per Algohire's update".
- **Algohire's answers (ADR 0005 #7–10):**
  - Shifts: day 1 has shifts 1 and 2; day 2 has shift 3.
  - Unseatable applicants go to the nearest district, else onto an `unallocated` list.
  - WhatsApp is allowed: a simulator rate, default 500/s.
  - Work started Sat 5 Dec, 10:00 IST.
- **Repo:** github.com/Haswanthssch/parikshahub. Branch `main` at `82fea2d` (PR #10 merged).

## How the user wants work done
- Act as senior staff engineer and mentor: teach briefly, and give a short summary after each item "to connect the dots".
- **TDD:** write a failing test, see it fail, then fix. Test at every step or every second step.
- **Never claim untested results.** Before every merge:
  - run the clean suite twice: `docker compose down -v && docker compose up -d --build --wait && docker compose run --rm tests`;
  - run `docker compose run --rm runner all --seed N`;
  - re-read the brief and put a tally table in the PR body (brief words → what we do).
- Merge via a PR (`gh pr create`, then `gh pr merge --merge`), with a branch per block. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Keep STATUS, solution.md, events.md and `docs/learn/NN-*.md` current.
- Ask the user only about credentials, accounts or business decisions. They gave full design freedom.
- Terse replies ("caveman" mode). Make the smallest complete change.

## State (all verified on a clean stack)
- **Services**, each owning a database (host ports): registration 4001, payment 4002, admitcard 4003, scan 4004, scoring 4005, results 4006, notification 4007.
- **Workers:** allocation, payment-reconciler, payment-refund, admitcard (4023), scoring (4025), results (4026), notification (4027).
- **Simulators:** gateway 4100, hub 4101, SMS 4102, WhatsApp 4103.
- **Infrastructure:** Postgres 127.0.0.1:5433 (user and password `ph`), Redis 6379 (`clock:offsetMs` = settable clock, `faults:*` switches), RabbitMQ (exchange `ph.events`, TOPOLOGY in `packages/shared/src/topology.ts`), SeaweedFS S3.
- **Suite:** 150/150 on a clean stack, twice.
- **`runner all --seed 21`:** scenarios 1, 2, 4, 7, 9, 10, 11, 12 (+18) and 13 PASS. Invariants 1–9 PASS; invariant 10 N/A.
- **Scenarios pass:** 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 16, 18. 17 is partial. **3, 14, 15 are missing.**
- **Runner:** `docker compose run --rm runner <1|2|4|7|9|10|11|12|13|16|18|all|check> --seed N [--size N]`. The invariant checker is in `tools/runner/invariants.ts`.

## Remaining, in order (estimates)
1. **A1 auth + roles + plain React UI (4 h).** Required: "the demo logins" and invariant 10. Design in ADR 0005 #3:
   - Candidates log in with application id + DOB (rate limited). Staff log in with a seeded username and password, with roles admin, finance, expert, department, hub.
   - A short-lived signed JWT in an HttpOnly cookie, checked by a shared `requireRole` middleware in `packages/shared`.
   - Deny by default. Candidate routes use the token's own id, never one from the URL (results lookup `/results/:exam/candidates/:id`, admit card status and PDF, application, objections).
   - Protect every `/admin/*` route. `/internal/*` stays network-internal; note it in operations.md.
   - Update the e2e tests and the runner to log in, through one helper in `tests/e2e/helpers.ts` and `tools/runner/env.ts`.
   - Add a checker for invariant 10: as candidate A, request B's result, card or sheet and expect 403/404.
   - Add a React + Vite app in `web/` (plain pages: login, candidate, admin, finance, expert, department, public QR check), served by a compose service.
2. **L1 k6 load test (2 h).**
   - Write `tools/load/results.js`. It must be runnable the same way as the suite (a compose `k6` service with profile tools, image `grafana/k6`). There is already a `pnpm load` script.
   - Ramp up result lookups to find where it struggles: p95 and error rate per step.
   - Write `docs/operations.md`: what scales, what breaks first, how queues drain, how marks and money stay correct, monitoring and alerts, a rough monthly cost, and how the local setup grows to full size, with the real k6 numbers.
   - Redis is capped at 256 MB in compose; at 9 lakh × 2 revisions it needs ~0.5 GB, so say so.
3. **Scenario 3: centre cancellation (2.5 h).**
   - Freeze the issued allocation run after an admit card release (ADR 0005 #4; it is not frozen yet).
   - Cancelling a centre moves only its candidates into spare seats (deterministic, never overfilling), as a new allocation version.
   - Reissue their admit cards and revoke the old ones (invariant 8), and notify each candidate once (reuse notification campaigns).
   - Add a runner scenario and tests.
4. **D2 (2.5 h).**
   - Write `docs/openapi.yaml` for every public and department endpoint.
   - Finish `events.md`, adding retry rules per queue and "how a department verifies a notification" (scenario 14 is not built, so say so).
   - Final README: one command from a fresh clone, tests, runner, load test, scaling a worker (`--scale scoring-worker=4`), demo logins, the video link and an index of the docs.
   - Final audit: every scenario and invariant line in the brief against the code and tests; update the solution.md tables.
5. **Likely cut:** 14 (departments, signed webhooks, a day-long outage), 15 (late attendance), 17 (two event versions side by side). If any is cut, say so in solution.md.
6. **For the user:** make the repo public and record the video (architecture, one candidate from application to result, then scenario 4 or 11 live with a worker killed).

## Gotchas learned the hard way
- **Memory:** 19 containers plus a test run once exhausted the laptop and the background run was killed. Run heavy jobs one at a time.
- **Agent isolation worktrees fail here** (path case `downloads` vs `Downloads`). For parallel agents, create the worktrees by hand: `git worktree add ../ph-wt/<name> -b <branch> main`, then `pnpm install` inside, and tell the agent to use absolute paths there and never touch Docker.
- **Tests never use the live service databases:** use `scratchDb("<svc>_test", migrationsFolder)`. If a migration is regenerated or merged, drop the stale scratch DB: `docker compose exec -T postgres psql -U ph -d ph -c "drop database if exists <svc>_test with (force)"`.
- **Settable clock:** anything that sets `clock:offsetMs` must delete it in `finally`. Services poll it every 1 s.
- **Fault switches** (`faults:<worker>:crashAfter`) must be cleared in `finally`.
- **Docker:** `docker compose up` for a single service can recreate postgres; use `--no-deps`. The runner image needs `docker compose build` after changes in `tools/`.
- **Drizzle migrations:** `pnpm --filter @ph/<svc> db:generate`. Two branches that both add migration 0002: delete both and regenerate one.
- **Normalisation:** automatic triggers only refresh an existing normalisation. v1 comes from the last review or `POST /admin/normalisations`.
- **Results:** publishing needs keys marked final (`POST /admin/keys/:exam/:shift/:version/final`) and a `publishAt` in the future (settable clock).
- **Known open items** (STATUS "Known issues"):
  - `ph.unrouted` collects events nobody consumes;
  - one `admitcard.release.dlq` message comes from a test;
  - the checker does not yet assert that DLQs are empty;
  - notification receipts are unsigned;
  - the notification sweeper reads a whole campaign per pass (fine at demo scale).
