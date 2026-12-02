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
{ "fresh_total": 312, "total": 2900, "expired_total": 41,
  "applied_total": 7, "per_source": { "board-x": 120, "feed-y": 90 } }
```

### `GET /pool/fresh` — fresh jobs, not yet touched

Returns jobs that are fresh (recently added, not expired, not already
applied/skipped). Consumers (Applyr / Pitchr) read this.

```
curl "http://localhost:3000/pool/fresh?limit=20&days=7"
```

```json
{ "jobs": [ { "url": "…", "title": "Backend Engineer", "company": "…",
              "location": "…", "source": "…", "added_at": "…" } ] }
```

Query params: `limit` (default 20), `days` (only jobs added in the last N days).

### `GET /pool/search` — search jobs by meaning

Ask in plain language; the pool answers with the closest matches, each with a
relevance `score`. If semantic search is unavailable it quietly falls back to
keyword search — it never errors.

```
curl "http://localhost:3000/pool/search?q=backend%20golang%20canada&limit=20&days=7"
```

```json
{ "mode": "semantic", "jobs": [ { "url": "…", "title": "Go Backend Dev", "company": "…",
               "location": "Toronto, Canada", "score": 0.83 } ] }
```

Query params: `q` (required), `limit`, `days`. The response includes
`mode: "semantic"` or `mode: "keyword"` so consumers can tell which search ran —
`keyword` means embeddings were unavailable (usually a missing
`FREEINFERENCE_API_KEY`, see the env table below).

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

## Environment variables

You normally don't need to set any of these — the defaults just work.

| Variable | Default    | What it does                                    |
|----------|------------|-------------------------------------------------|
| `PORT`   | `3000`     | Port the daemon listens on (host side via compose: `PORT=8080 docker compose up -d`) |
| `FREEINFERENCE_API_KEY` | _(unset)_ | Free embedding API key (bge-m3). Enables semantic search; **without it search runs keyword-only** and the log shows `[search] FREEINFERENCE_API_KEY missing — keyword fallback active`. Set it in your shell or a `.env` file next to `docker-compose.yml` — compose picks it up automatically. |
| `FREEINFERENCE_URL` | `https://freeinference.org/v1/embeddings` | Embeddings endpoint (OpenAI-compatible). Only change for self-hosted/proxied endpoints. |
| `FREEINFERENCE_MODEL` | `bge-m3` | Embedding model name. |
| `POOL_MARK_TOKEN` | _(unset)_ | Optional. When set, `POST /pool/mark` requires `Authorization: Bearer <token>` (e.g. `curl -X POST .../pool/mark -H "Authorization: Bearer s3cret" ...`); missing or wrong tokens get `401 {"error":"unauthorized"}`. When unset the endpoint is open, exactly as before — zero-config stays intact. Use it whenever the daemon is reachable from more than localhost. GET routes (`/pool/stats`, `/pool/fresh`, `/dash`) are unaffected. The dashboard's mark buttons pick this up too: paste the token into the "Mark token" box on `/dash` and it is sent automatically. |

---

## The $0 note

JobPond costs **$0, forever**. There are no paid APIs, no subscriptions, no
licenses, and no hidden costs. It runs on free job sources, on your own
machine (or a free-tier box), with the database on disk. The only thing it
ever spends is a little electricity.
