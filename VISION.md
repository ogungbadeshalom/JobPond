# JobPond Vision

## Vision

JobPond turns the applyos-job-river job pool into a self-hostable, $0
job-intelligence service: it keeps a fresh pool of jobs flowing from free
sources, answers plain-English questions about them, records what applicants
did about them, and shows the whole operation on one dashboard. The factory
scores every piece of work against this file.

## Goals

- Get `docker compose up -d` to run the entire service (daemon + pool +
  dashboard) on a clean machine within the next month.
- Ship semantic search over the pool (`/pool/search`) so jobs can be found by
  meaning, not just keywords, with a guaranteed keyword fallback.
- Ship write-back (`POST /pool/mark`) so applied/skipped/expired statuses are
  recorded and applied jobs never resurface as fresh.
- Ship a no-build dashboard (`/dash`) showing live sourcing numbers and one
  search box, usable from a phone.
- Keep the whole thing at $0 total cost, forever.

## Target users

- The owner (Shalom): runs every tool out of one box and one budget ($0);
  needs to see sourcing numbers at a glance, ask the pool questions in plain
  language, and know that applications are being tracked without opening a
  database.
- The consumer agents (Applyr / Pitchr): fetch fresh jobs over HTTP, search
  semantically, and mark outcomes. They need a stable API and predictable
  shapes.
- A non-technical operator: must be able to start the service from the README
  and read the API docs without opening code.

## Principles

- **$0 forever.** No paid APIs, no subscriptions, no license, no hidden cost.
- **Small, well-tested changes.** Each change is one workstream on its own PR,
  evidenced with real command output.
- **Keep the public API stable.** `/pool/stats`, `/pool/fresh`, `/pool/search`,
  `/pool/mark` and `/dash` are contracts; consumers depend on their shapes.
- **Dependency-light.** The pool stays on Node's built-in `node:sqlite`; a new
  runtime dependency must justify itself in the issue.
- **Evidence over claims.** A feature without a passing check is an unfinished
  feature.

## Out of scope

- Paid or hosted enrichment, resume writing, or application submission itself —
  JobPond supplies and tracks; it never applies.
- Retargeting the river's existing source mappers, probe scripts, or the hourly
  daemon cadence.
- Moving the database off SQLite, or off this repo.
- Anything outside the applyos-job-river repository.

## Quality bar

- Every behaviour change comes with tests or a reproducible verification script
  whose output is pasted into the PR ("evidence or it didn't happen").
- Fixes are written failing-test-first; a fix that fails twice pauses the
  factory — no third attempt, no silent retries.
- CI is green before merge; auto-merge applies only to issues tagged jobpond.
- The five acceptance checks in [JobPond-SPEC.md](JobPond-SPEC.md) must pass
  before the project is declared done.

## Protected areas

Paths (globs in backticks) and topics that always need a human. The factory
never merges changes that touch them; they go to your inbox.

- `data/pool.db` (the live pool's data; contents and migrations)
- `scripts/probe_slugs*.mjs` (slug verification semantics)
- `data/verified_slugs.json` (verified board list)
- `src/daemon.mjs` (hourly cadence; new route lines are append-only and still
  need review)
- `src/sources/*.mjs` and the feeds/boards mappers (existing behaviour)
- credential or payment-adjacent config (API keys, `.env`, docker secrets)
- backlog size — the factory must never propose work beyond the three JobPond
  workstreams (search; mark+dash; ship)
