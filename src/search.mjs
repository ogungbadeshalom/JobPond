// Semantic search over the job pool (Issue A).
//
// Embeds title+company+location+description with bge-m3 via the OpenAI-compatible
// freeinference endpoint (FREEINFERENCE_API_KEY) and stores vectors locally with
// sqlite-vec loaded into node:sqlite. If embeddings or the vec extension are
// unavailable, /pool/search degrades to keyword LIKE search — never errors.
import { getLoadablePath } from 'sqlite-vec';
import { poolDb, onCandidateInserted } from './store.mjs';

const EMBED_URL = process.env.FREEINFERENCE_URL || 'https://freeinference.org/v1/embeddings';
const EMBED_MODEL = process.env.FREEINFERENCE_MODEL || 'bge-m3';
const EMBED_DIM = 1024; // bge-m3
const EMBED_TIMEOUT_MS = Number(process.env.FREEINFERENCE_TIMEOUT_MS || 20000);
const FLUSH_MS = Number(process.env.EMBED_FLUSH_MS || 5000);
const FLUSH_BATCH = Number(process.env.EMBED_BATCH || 32);

let vecState = 'untried'; // 'untried' | 'ok' | 'unavailable'
let flushTimer = null;
const queue = new Map(); // url -> text (deduped; last text wins)

function log(...a) { console.error('[search]', ...a); }

export function hasEmbedKey() { return Boolean(process.env.FREEINFERENCE_API_KEY); }

/** Load sqlite-vec into the pool db once. Returns true when usable. */
function vecReady() {
  if (vecState === 'ok') return true;
  if (vecState === 'unavailable') return false;
  try {
    const db = poolDb();
    db.loadExtension(getLoadablePath());
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS job_vecs USING vec0(
      embedding float[${EMBED_DIM}]
    )`);
    vecState = 'ok';
    return true;
  } catch (e) {
    vecState = 'unavailable';
    log(`sqlite-vec unavailable — semantic search disabled, keyword fallback active (${e.message})`);
    return false;
  }
}

/** POST /v1/embeddings. Resolves [{url, vec: Float32Array}] in input order. Throws on any failure. */
export async function embedTexts(texts) {
  if (!hasEmbedKey()) throw new Error('FREEINFERENCE_API_KEY not set');
  if (!texts.length) return [];
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), EMBED_TIMEOUT_MS);
  try {
    const res = await fetch(EMBED_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.FREEINFERENCE_API_KEY}`,
      },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const data = await res.json();
    if (!Array.isArray(data?.data) || data.data.length !== texts.length) throw new Error('embeddings: bad response shape');
    return data.data.map((d) => new Float32Array(d.embedding));
  } finally {
    clearTimeout(t);
  }
}

function embedInput(job) {
  return [job.title || '', job.company || '', job.location || '', job.description || ''].join('\n').slice(0, 8000);
}

/** Fire-and-forget embed of one inserted candidate. Never throws into the insert path. */
export function queueEmbed(job) {
  if (!hasEmbedKey()) return;
  queue.set(job.url || `ct:${(job.company || '')}::${(job.title || '')}`.toLowerCase(), embedInput(job));
  if (!flushTimer) {
    flushTimer = setTimeout(() => { flushEmbedQueue().catch(() => {}); }, FLUSH_MS);
    if (flushTimer.unref) flushTimer.unref();
  }
}

/** Drain the embed queue in batches. Used by the timer and by verify scripts. */
export async function flushEmbedQueue() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!queue.size || !vecReady()) { queue.clear(); return { embedded: 0 }; }
  const db = poolDb();
  let embedded = 0;
  const items = [...queue.entries()];
  queue.clear();
  for (let i = 0; i < items.length; i += FLUSH_BATCH) {
    const batch = items.slice(i, i + FLUSH_BATCH);
    try {
      const vecs = await embedTexts(batch.map(([, text]) => text));
      const ins = db.prepare('INSERT INTO job_vecs(rowid, embedding) VALUES (?, ?)');
      db.exec('BEGIN');
      try {
        for (let k = 0; k < batch.length; k++) {
          const row = db.prepare('SELECT rowid AS rid FROM candidates WHERE url = ?').get(batch[k][0]);
          if (!row) continue;
          db.prepare('DELETE FROM job_vecs WHERE rowid = ?').run(row.rid);
          // node:sqlite binds vec0's integer rowid only as BigInt
          ins.run(BigInt(row.rid), Buffer.from(vecs[k].buffer, vecs[k].byteOffset, vecs[k].byteLength));
          embedded++;
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    } catch (e) {
      log(`embed batch failed (${e.message}); those jobs will fall back to keyword`);
    }
  }
  return { embedded };
}

/**
 * Build the token-match WHERE fragment for keywordSearch (issue #62).
 * Projection-first: all title/company/location LIKEs OR all description LIKEs,
 * so SQLite's per-row short-circuit skips description TEXT scans for rows that
 * already match the cheap projection. Matched row set is identical to the old
 * per-token grouping (same OR of the same terms).
 * Returns { clause: ' AND (...)', args: [...] } — clause is '' when no tokens.
 */
export function keywordTokenClause(tokens) {
  if (!tokens.length) return { clause: '', args: [] };
  const projection = tokens.map((t) => `(title LIKE ? OR company LIKE ? OR location LIKE ?)`).join(' OR ');
  const desc = tokens.map(() => `(description LIKE ?)`).join(' OR ');
  const args = [];
  for (const t of tokens) for (let i = 0; i < 3; i++) args.push(`%${t}%`);
  for (const t of tokens) args.push(`%${t}%`);
  return { clause: ` AND ((${projection}) OR (${desc}))`, args };
}

/** Keyword LIKE search — the guaranteed fallback. Same shape as semantic results. */
export function keywordSearch({ q, days = 7, limit = 20, source = null }) {
  const db = poolDb();
  const cutoff = Date.now() - days * 86400_000;
  const tokens = String(q || '').toLowerCase().split(/[^a-z0-9+#.]+/).filter((t) => t.length > 1).slice(0, 8);
  let sql = `SELECT url, company, title, location, source, description, first_seen, status FROM candidates
             WHERE status = 'fresh' AND first_seen >= ?`;
  const args = [cutoff];
  if (source) { sql += ' AND source = ?'; args.push(source); }
  const { clause, args: tokenArgs } = keywordTokenClause(tokens);
  sql += clause;
  args.push(...tokenArgs);
  sql += ' ORDER BY last_seen DESC LIMIT ?';
  args.push(limit);
  const rows = db.prepare(sql).all(...args);
  return rows.map((r) => {
    const hay = `${r.title} ${r.company} ${r.location} ${r.description}`.toLowerCase();
    let hits = 0;
    for (const t of tokens) if (hay.includes(t)) hits++;
    const score = tokens.length ? hits / tokens.length : 0;
    return { ...r, score: Number(score.toFixed(4)) };
  });
}

/** Semantic KNN search with guaranteed keyword fallback. Never throws. */
export async function searchPool({ q, days = 7, limit = 20, source = null } = {}) {
  try {
    if (q && String(q).trim() && hasEmbedKey() && vecReady()) {
      await flushEmbedQueue();
      const db = poolDb();
      const [qv] = await embedTexts([String(q).slice(0, 2000)]);
      const cutoff = Date.now() - days * 86400_000;
      const fresh = db.prepare(
        `SELECT rowid AS rid, url, company, title, location, source, description, first_seen, status
         FROM candidates WHERE status = 'fresh' AND first_seen >= ?${source ? ' AND source = ?' : ''}`
      ).all(...(source ? [cutoff, source] : [cutoff]));
      if (fresh.length) {
        const rids = new Set(fresh.map((r) => r.rid));
        const knn = db.prepare(
          `SELECT rowid, distance FROM job_vecs WHERE embedding MATCH ? ORDER BY distance LIMIT ?`
        ).all(Buffer.from(qv.buffer, qv.byteOffset, qv.byteLength), Math.min(fresh.length, Math.max(limit * 5, 200)));
        const byRid = new Map(fresh.map((r) => [r.rid, r]));
        const jobs = [];
        for (const hit of knn) {
          if (!rids.has(hit.rowid)) continue;
          const r = byRid.get(hit.rowid);
          if (!r) continue;
          const { rid, ...job } = r;
          jobs.push({ ...job, score: Number(Math.max(0, 1 - hit.distance / 2).toFixed(4)) });
          if (jobs.length >= limit) break;
        }
        if (jobs.length) return { q, mode: 'semantic', days, count: jobs.length, jobs };
      }
    }
  } catch (e) {
    log(`semantic search failed — keyword fallback (${e.message})`);
  }
  const jobs = keywordSearch({ q, days, limit, source });
  return { q, mode: 'keyword', days, count: jobs.length, jobs };
}

/** Register GET /pool/search on the daemon's URL-routing middleware. Returns null when not ours. */
export function handleSearchRoute(url) {
  if (url.pathname !== '/pool/search') return null;
  const params = url.searchParams;
  // Issue #48: non-numeric days/limit used to become NaN — days=NaN made the
  // cutoff NaN so every job compared false (200 with 0 results), and limit=NaN
  // reached node:sqlite as a datatype mismatch (500). 400 instead, like /pool/fresh.
  const daysParam = params.get('days') || 7;
  const days = Number(daysParam);
  if (!Number.isFinite(days) || days < 0 || days > 365) return { code: 400, body: { error: `bad request: days must be a number between 0 and 365 (got "${params.get('days')}")` } };
  const limitParam = params.get('limit') || 20;
  const limitN = Number(limitParam);
  if (!Number.isInteger(limitN) || limitN < 1) return { code: 400, body: { error: `bad request: limit must be a positive integer (got "${params.get('limit')}")` } };
  const limit = Math.min(200, limitN);
  const q = params.get('q') || '';
  const source = params.get('source');
  return searchPool({ q, days, limit, source }).then((result) => ({ code: 200, body: result }));
}

// Wire embed-on-insert: store.mjs calls every registered hook after an 'added' insert.
onCandidateInserted(queueEmbed);

// Loud one-time notice so operators know embeddings are off (issue #9).
if (!hasEmbedKey()) log('FREEINFERENCE_API_KEY missing — keyword fallback active (semantic search disabled)');
