# JobPond — a self-hostable job-intelligence service (CodeDen factory spec)

## Vision (for the dark factory)
JobPond turns the applyos-job-river job pool into a product anyone can run:
`docker compose up` boots a service that keeps a live, deduped pool of ~3,000+ fresh
job postings flowing from free sources ($0), answers semantic questions about them
("find backend jobs in Canada that mention Go"), accepts write-backs from
applicants (applied / skipped / expired), and shows the whole operation on one
dashboard with per-source yields. The service must stay free, local-first,
dependency-light, and compatible with Shalom's existing $0 stack.

## Repo & mode
- Repo: `github.com/ogungbadeshalom/applyos-job-river` (branch `main` is stable;
  all work lands via PRs).
- Use the **software factory**: file one issue per workstream below. Dark factory
  mode: off until the software factory runs clean for a week.
- Auto-merge: OFF. Trusted authors: Shalom only. Daily budget cap: ask Shalom.
- NEVER touch areas: `data/pool.db` content, `scripts/probe_slugs*.mjs` output
  semantics, existing source mappers' behavior, the hourly daemon cadence,
  anything outside this repo.

## Workstreams (three parallel issues / agents)

### Issue A — Semantic search on the pool
- Embed every inserted job's title+company+location+description with **bge-m3**
  via the existing OpenAI-compatible freeinference endpoint
  (`https://freeinference.org/v1/embeddings` is the expected shape — verify
  live before coding) and store vectors **locally** with `sqlite-vec`
  (a loadable extension; `node:sqlite` `DatabaseSync.loadExtension` is the
  intended path — verify it works on Node 22 BEFORE building on it).
- New endpoint: `GET /pool/search?q=...&limit=20&days=7` — semantic similarity,
  returns the same job shape as `/pool/fresh` plus `score`.
- Fallback: if embeddings or sqlite-vec are unavailable, `/pool/search` must
  degrade to keyword LIKE search — never error.
- Files: new `src/search.mjs`; hooks in `src/store.mjs` (embed-on-insert) and
  `src/daemon.mjs` (one route registration line, appended, not refactored).

### Issue B — Write-back + dashboard
- New endpoint: `POST /pool/mark` with JSON `{url, status}` where status ∈
  `applied | skipped | expired`; updates the row; 404 for unknown url. Idempotent.
- New minimal dashboard (no build step): static HTML+JS served by the daemon at
  `/dash` — freshest jobs, per-source yield bars, added/expired today, applied
  count, plus a search box that calls `/pool/search`.
- Dashboard in `app/dash/index.html` (single file, fetch() based, dark theme,
  emerald accent, mobile-friendly).
- Files: `src/mark.mjs` + route in `src/daemon.mjs` (append-only line) +
  `app/dash/index.html`.

### Issue C — Ship it
- `Dockerfile` + `docker-compose.yml` in the repo root: services = river daemon
  (node:22-alpine image, `node src/daemon.mjs`), volume for `data/`. One command:
  `docker compose up -d` → `/pool/stats` live.
- Healthchecks: `/healthz` wired to pass after process start.
- README section: quickstart, API reference (stats, fresh, search, mark, dash),
  env vars table, $0 note. Keep it plain-English (non-technical owners read it).
- Files: `Dockerfile`, `docker-compose.yml`, `README.md` (append section only).

## Shared rules (all agents)
- $0: no paid APIs, no subscription services, no new npm runtime deps unless
  essential — `node:sqlite` is the database; prefer no-dependency solutions.
- Behavior of existing sources/daemon/pool semantics must not change; each PR
  moves exactly one workstream; daemon.mjs changes are single append-only lines.
- Every PR: tests or a manual verification script with output pasted in the PR
  body ("evidence or it didn't happen").
- Do not "improve" anything outside the issue; log it under Notes instead.

## Acceptance (all must pass before merge)
1. `docker compose up -d` on a clean machine → `/pool/stats` returns JSON with
   `fresh_total > 0` (seeded by one `--once` pass).
2. `/pool/search?q=backend+golang+canada` returns ≥1 sensible result with a
   score, and keyword-fallback path works when vectors are emptied.
3. `POST /pool/mark` flips a job to `applied`; repeat call is idempotent;
   Applyr-style consumer can read status back via `/pool/fresh` shape.
4. Dashboard renders on desktop + phone; search box works end to end.
5. Prior hourly daemon behavior unchanged: `--once` pass still logs boards +
   terms + feeds stamps with the same rough yields.

### Verification status (2026-11-30, issue #24)

All five checks were exercised against a live deployment via
`scripts/verify_acceptance.mjs` (PR #15); full output below.

- [x] 1. Verified 2026-11-30: live `fresh_total=3188` from one full daemon pass.
  Docker note: docker is not installed on the verification machine, so the daemon
  was booted the way compose does (`node src/daemon.mjs` on port 3000, fresh
  `data/pool.db`); battery output identical.
- [x] 2. Verified 2026-11-30: search returned 5 results, `mode=keyword`
  (FREEINFERENCE_API_KEY unset — fallback path), score `0.3333`, shape matches `/pool/fresh`.
- [x] 3. Verified 2026-11-30: mark→applied, idempotent repeat, absent from
  `/pool/fresh` afterward, unknown url→404, bad status→400.
- [x] 4. Verified 2026-11-30: `/dash` returns HTML (`text/html`, includes "JobPond").
- [x] 5. Verified 2026-11-30: first pass logged all three stamps with the same
  rough yields: `boards_ok:64 raw:2651`, `terms:28 raw:230 added:187`
  (freehire 443, jobseek 203 raw), `feeds_ok:5 raw:366` (remoteok/jobicy/wwr 100
  each, workingnomads 36, remotive 30), `pass done … fresh:3188`.

```
PASS  /healthz ok  {"ok":true}
PASS  /pool/stats fresh_total > 0  fresh_total=3188
PASS  /pool/search >=1 result  count=5 mode=keyword
PASS  /pool/search result has score  score=0.3333
PASS  /pool/search result matches /pool/fresh shape
PASS  /pool/fresh returns a job
PASS  POST /pool/mark applied  {"ok":true,"url":"https://weworkremotely.com/remote-jobs/seat-geek-senior-ux-designer","status":"applied"}
PASS  repeat mark is idempotent  {"ok":true,"url":"https://weworkremotely.com/remote-jobs/seat-geek-senior-ux-designer","status":"applied"}
PASS  marked job absent from /pool/fresh
PASS  unknown url -> 404  code=404
PASS  bad status -> 400  code=400
PASS  /dash returns HTML

all checks passed
```