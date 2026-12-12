# JobPond — a self-hostable job-intelligence service

One free source of truth for your job hunt: a pool of fresh jobs that keeps
itself topped up, a plain-English search over it, a way to record what you did
about each job, and one dashboard to see it all.

Everything below is the shipping guide (Docker quickstart, API reference, env
vars, and the $0 note). It lives at the end of this file and is append-only.

The project's direction lives in [VISION.md](VISION.md); the acceptance
checks live in [JobPond-SPEC.md](JobPond-SPEC.md).

---

## JobPond quickstart (Docker)

### Start it

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/)
(free) installed. Then, from the top of this folder:

```
docker compose up -d
```

That single command starts the "river daemon" — the little program that keeps
the job pool fresh. Give it about 20 seconds, then check it is alive:

```
curl http://localhost:3000/healthz
curl http://localhost:3000/pool/stats
```

- `/healthz` saying `ok` means the service is up.
- `/pool/stats` returns numbers about the pool (fresh jobs, per-source yields).
- The dashboard is at **http://localhost:3000/dash** — open it in a browser,
  on your phone too.

### Your data

The job pool database lives in the `data/` folder. It is kept in a Docker
volume, so stopping and starting the service does **not** lose anything:

```
docker compose down     # stops the service, data is kept
docker compose up -d    # starts it again, data is still there
```

### Stop everything

```
docker compose down
```

To also reset the pool back to empty (deletes the database volume — this is
the only destructive step here):

```
docker compose down -v
```

---

## API reference

Base URL is `http://localhost:3000`. Every endpoint below speaks JSON.

### `GET /pool/stats` — how the pool is doing

Counts and per-source yields. Safe to call as often as you like.

```
curl http://localhost:3000/pool/stats
```

```json
{
  "total": 3,
  "fresh_total": 3,
  "fresh_week": 3,
  "added_today": 3,
  "seen_today": 3,
  "expired_today": 0,
  "by_source": [
    { "source": "board-x", "n": 2 },
    { "source": "feed-y", "n": 1 }
  ],
  "db": "/path/to/pool.db",
  "ts": 1796201210644,
  "threshold": 0.12
}
```

(The live response also repeats `total`, `fresh_total` and the day counters
shown above; how many you've **applied** to is on `GET /dash/stats` — see
below.)

### `GET /pool/fresh` — fresh jobs, not yet touched

Returns jobs that are fresh (recently added, not expired, not already
applied/skipped). Consumers (Applyr / Pitchr) read this.

```
curl "http://localhost:3000/pool/fresh?limit=20&days=7"
```

```json
{
  "days": 7,
  "count": 3,
  "jobs": [
    { "url": "https://example.com/job/2", "company": "Kanban Toys",
      "title": "Frontend Developer", "location": "Toronto, Canada",
      "source": "feed-y", "description": "React and TypeScript dashboards.",
      "first_seen": 1796201205718, "status": "fresh" },
    { "url": "https://example.com/job/3", "company": "Cohere",
      "title": "ML Engineer", "location": "Toronto, Canada",
      "source": "board-x", "description": "Train embedding models, vector search, Python.",
      "first_seen": 1796201205718, "status": "fresh" },
    { "url": "https://example.com/job/1", "company": "Shopify",
      "title": "Senior Backend Engineer (Golang)", "location": "Remote, Canada",
      "source": "board-x", "description": "Build Go services for checkout. Postgres, gRPC, Kubernetes.",
      "first_seen": 1796201205716, "status": "fresh" }
  ]
}
```

Query params:

- `days` — only jobs added in the last N days (default 7, configurable via
  `FRESH_DAYS`). Must be a number between 1 and 365; anything else is a `400`.
- `limit` — max jobs returned (default **100**, clamped to 1–200). Must be a
  positive integer; anything else is a `400`.
- `source` — optional exact-match source filter, e.g.
  `curl "http://localhost:3000/pool/fresh?limit=2&days=7&source=board-x"`.

**Ordering:** by default jobs come back newest-first (`first_seen` descending).
If a profile is configured for the daemon, they are instead re-sorted by
`fit_score` descending, and each job gains an optional `fit_score` field (a
0–1 number; `null` when a job wasn't scored). If you depend on "newest first",
check whether a profile is set.

### `GET /pool/search` — search jobs by meaning

Ask in plain language; the pool answers with the closest matches, each with a
relevance `score`. If semantic search is unavailable it quietly falls back to
keyword search — it never errors.

```
curl "http://localhost:3000/pool/search?q=backend%20golang%20canada&limit=20&days=7"
```

```json
{
  "q": "backend golang canada",
  "mode": "keyword",
  "days": 7,
  "count": 3,
  "jobs": [
    { "url": "https://example.com/job/1", "company": "Shopify",
      "title": "Senior Backend Engineer (Golang)", "location": "Remote, Canada",
      "source": "board-x", "description": "Build Go services for checkout. Postgres, gRPC, Kubernetes.",
      "first_seen": 1796201205716, "status": "fresh", "score": 1 },
    { "url": "https://example.com/job/2", "company": "Kanban Toys",
      "title": "Frontend Developer", "location": "Toronto, Canada",
      "source": "feed-y", "description": "React and TypeScript dashboards.",
      "first_seen": 1796201205718, "status": "fresh", "score": 0.3333 },
    { "url": "https://example.com/job/3", "company": "Cohere",
      "title": "ML Engineer", "location": "Toronto, Canada",
      "source": "board-x", "description": "Train embedding models, vector search, Python.",
      "first_seen": 1796201205718, "status": "fresh", "score": 0.3333 }
  ]
}
```

Query params: `q` (required), `limit` (default 20, clamped to 1–200; must be a
positive integer — anything else is a `400`), `days` (default 7, 0–365; must
be a number — anything else is a `400`). The response includes
`mode: "semantic"` or `mode: "keyword"` so consumers can tell which search ran —
`keyword` means embeddings were unavailable (usually a missing
`FREEINFERENCE_API_KEY`, see the env table below). Each job also carries every
stored field (`url`, `company`, `title`, `location`, `source`, `description`,
`first_seen`, `status`) plus the relevance `score`.

### `POST /pool/mark` — record what you did with a job

Tell the pool the outcome for a job, by its URL. Status must be one of
`applied`, `skipped`, or `expired`. Marked jobs stop appearing as fresh
(applied jobs never resurface). Calling it again with the same values changes
nothing (idempotent).

```
curl -X POST http://localhost:3000/pool/mark ^
  -H "Content-Type: application/json" ^
  -d "{\"url\":\"https://example.com/job/1\",\"status\":\"applied\"}"
```

Responses: `200` when updated, `404` when the URL is unknown, `400` when the
status is not one of the three above.

### `GET /dash/stats` — dashboard numbers, JSON

Same pool counters as `/pool/stats` plus `applied` — the applied count lives
here, not on `/pool/stats`.

```
curl http://localhost:3000/dash/stats
```

```json
{
  "total": 3,
  "fresh_total": 3,
  "fresh_week": 3,
  "added_today": 3,
  "seen_today": 3,
  "expired_today": 0,
  "by_source": [
    { "source": "board-x", "n": 2 },
    { "source": "feed-y", "n": 1 }
  ],
  "db": "/path/to/pool.db",
  "applied": 0
}
```

### `GET /healthz` — is it up?

Returns `200 {"ok":true}` when the daemon is listening. Use it for
healthchecks (compose does).

```
curl http://localhost:3000/healthz
```

### `GET /dash` — the dashboard, no login, no build

Open **http://localhost:3000/dash** in any browser. It shows freshest jobs,
per-source yield bars, added/expired counts, how many you've applied to, and
one search box that uses `/pool/search`.

Each job card has **Applied** and **Skipped** buttons: click one to record the
outcome via `POST /pool/mark` — no curl needed. The Applied count updates
right away, and marked jobs stop appearing as fresh. If `POOL_MARK_TOKEN` is
set on the daemon, paste the token into the "Mark token" box on the dashboard
(it is remembered in your browser and sent as the bearer token); without it,
marks return `401` with a hint to set the token.

---

## Fit ranking (profile)

Drop a `profile.json` next to the daemon (or point `RIVER_PROFILE` at it) to
rank every fresh job against your skills for free, offline, per query:

```json
{
  "name": "Your name — headline",
  "skills": ["TypeScript", "React", "Node.js", "Python", "SQL"],
  "identity": { "headline": "Full-stack engineer" },
  "keywords": "full stack, backend, api, remote",
  "summary": "One line about you.",
  "experiences": [{ "title": "Software Engineer", "role": "Full-stack" }]
}
```

Only `skills` can *include* a job (exact whole-token match, or all tokens of a
multi-word skill as a phrase); everything else only *ranks* it, so free-text
noise ("developer", "engineer", "full stack") never floods results. When the
profile is present, `/pool/fresh` returns `fit_score` (0–1, null if unscored)
and orders by it descending. No profile = jobs stay newest-first.

## Environment variables

You normally don't need to set any of these — the defaults just work.

| Variable | Default    | What it does                                    |
|----------|------------|-------------------------------------------------|
| `PORT`   | `3000`     | Port the daemon listens on (host side via compose: `PORT=8080 docker compose up -d`) |
| `FREEINFERENCE_API_KEY` | _(unset)_ | Free embedding API key (bge-m3). Enables semantic search; **without it search runs keyword-only** and the log shows `[search] FREEINFERENCE_API_KEY missing — keyword fallback active`. Set it in your shell or a `.env` file next to `docker-compose.yml` — compose picks it up automatically. |
| `FREEINFERENCE_URL` | `https://freeinference.org/v1/embeddings` | Embeddings endpoint (OpenAI-compatible). Only change for self-hosted/proxied endpoints. |
| `FREEINFERENCE_MODEL` | `bge-m3` | Embedding model name. |
| `POOL_MARK_TOKEN` | _(unset)_ | Optional. When set, `POST /pool/mark` requires `Authorization: Bearer <token>` (e.g. `curl -X POST .../pool/mark -H "Authorization: Bearer s3cret" ...`); missing or wrong tokens get `401 {"error":"unauthorized"}`. When unset the endpoint is open, exactly as before — zero-config stays intact. Use it whenever the daemon is reachable from more than localhost. GET routes (`/pool/stats`, `/pool/fresh`, `/dash`) are unaffected. The dashboard's mark buttons pick this up too: paste the token into the "Mark token" box on `/dash` and it is sent automatically. |
| `RIVER_FLOOR` | `500` | Fresh-job floor for the refill pass. When the pool has fewer fresh jobs than this, the daemon runs extra passes. Raise it for a large pool, e.g. `RIVER_FLOOR=100000`. |
| `RIVER_BACKFILL` | _(unset)_ | Backfill mode (issue #73). When set to `1`, instead of waiting an hour between passes, the daemon runs river passes **back-to-back** (same pipeline, same dedupe) until `fresh >= RIVER_FLOOR`, then drops back to the normal hourly cadence. Intended for cold starts on a big pool: `RIVER_FLOOR=100000 RIVER_BACKFILL=1 docker compose up -d`. Safe to interrupt — each pass is transactional and normal cadence resumes on the next boot. |
| `RIVER_BACKFILL_COOLDOWN_MS` | `30000` | Pause between backfill passes (only used when `RIVER_BACKFILL=1`). Lower it to fill faster; raise it to be gentler on the upstream sources. |
| `RIVER_EXPIRY_DAYS` | `14` | Days a job can go unseen before it expires (leaves the fresh pool). Set `RIVER_EXPIRY_DAYS=0` (or any negative value) to **disable expiry entirely** — jobs stay fresh until you mark them `expired` via `POST /pool/mark`. Useful at large-pool scale, where a 14-day window churns thousands of jobs per day. |
| `RIVER_PRUNE_DAYS` | `30` | Days a job can sit *expired* before it is **deleted** from the pool. Expiry only changes status; this actually reclaims disk so `pool.db` stops growing forever (566k jobs ≈ 3.8GB, ~3GB of it descriptions). Set `RIVER_PRUNE_DAYS=0` to disable deletion. |
| `RIVER_PROFILE` | `./profile.json` | Path to the fit-ranking profile (see "Fit ranking" above). Unset or missing file = pool runs unranked. |
| `RIVER_TERM` | `software engineer` | Base search term for the board/term passes. |

---

## The $0 note

JobPond costs **$0, forever**. There are no paid APIs, no subscriptions, no
licenses, and no hidden costs. It runs on free job sources, on your own
machine (or a free-tier box), with the database on disk. The only thing it
ever spends is a little electricity.
