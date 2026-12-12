// SQLite persistence for the job pool (node:sqlite — Node 22+, zero deps).
// Dedupe on URL, plus company::title fallback for url-less rows. Re-postings
// update last_seen; jobs unseen 14 days go 'expired'.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const DB_PATH = process.env.JOB_POOL_DB || new URL('../data/pool.db', import.meta.url).pathname;

let _db = null;
export function poolDb() {
  if (_db) return _db;
  mkdirSync(dirname(DB_PATH), { recursive: true });
  // allowExtension: needed by search.mjs to load sqlite-vec (Issue A). Loading
  // only happens inside search.mjs's guarded vecReady(); harmless otherwise.
  _db = new DatabaseSync(DB_PATH, { allowExtension: true });
  // Slow-disk tuning: default SQLite cache is 2MB — on a 3.8GB DB every
  // fresh-query re-reads cold pages (measured 25-50s per request → 10ms).
  // 64MB page cache + 256MB mmap keep hot rows warm; WAL lets readers
  // proceed during the daemon's big inserts (was 'database is locked').
  try { _db.exec('PRAGMA journal_mode = WAL'); } catch { /* best-effort */ }
  try { _db.exec('PRAGMA synchronous = NORMAL'); } catch { /* best-effort */ }
  try { _db.exec('PRAGMA cache_size = -65536'); } catch { /* best-effort */ }
  try { _db.exec('PRAGMA mmap_size = 268435456'); } catch { /* best-effort */ }
  _db.exec(`
    CREATE TABLE IF NOT EXISTS candidates (
      url        TEXT PRIMARY KEY,
      dekey      TEXT NOT NULL,
      company    TEXT NOT NULL DEFAULT '',
      title      TEXT NOT NULL DEFAULT '',
      location   TEXT NOT NULL DEFAULT '',
      source     TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      first_seen INTEGER NOT NULL,
      last_seen  INTEGER NOT NULL,
      status     TEXT NOT NULL DEFAULT 'fresh'
    );
    CREATE INDEX IF NOT EXISTS idx_candidates_dekey ON candidates(dekey);
    CREATE INDEX IF NOT EXISTS idx_candidates_seen ON candidates(last_seen);
    CREATE INDEX IF NOT EXISTS idx_candidates_status ON candidates(status);
    CREATE INDEX IF NOT EXISTS idx_candidates_first ON candidates(first_seen);
  `);
  // Issue #31: track when a row transitioned to 'expired' so expired_today can
  // count auto-expirations. Migration is additive (ALTER TABLE ADD COLUMN);
  // existing DBs keep all data. Rows expired before this column existed get
  // NULL and are simply not counted in expired_today.
  const cols = _db.prepare(`SELECT name FROM pragma_table_info('candidates')`).all().map((c) => c.name);
  if (!cols.includes('expired_at')) _db.exec(`ALTER TABLE candidates ADD COLUMN expired_at INTEGER`);
  return _db;
}

export function dedupeKey(job) {
  const a = (job.job_url || '').trim().toLowerCase();
  if (a) return `url:${a}`;
  const b = `${job.company || ''}::${job.title || ''}`.toLowerCase().trim();
  return b ? `ct:${b}` : `hh:${(job.title || '') + Math.random()}`;
}

/** Insert or refresh a candidate. Returns 'fresh' | 'seen' | 'restored' | 'added'. */
export function upsertCandidate(job) {
  if (!job || (!job.job_url && !job.title && !job.company)) return 'skip';
  const db = poolDb();
  const now = Date.now();
  const dekey = dedupeKey(job);
  const row = db.prepare('SELECT url, first_seen, status FROM candidates WHERE url = ?').get(job.job_url || '') ||
    db.prepare('SELECT url, first_seen, status FROM candidates WHERE dekey = ? ORDER BY last_seen DESC LIMIT 1').get(dekey);
  if (row) {
    const wasExpired = row.status === 'expired';
    db.prepare('UPDATE candidates SET last_seen = ?, status = ? WHERE url = ?').run(now, wasExpired ? 'fresh' : row.status, row.url);
    return wasExpired ? 'restored' : 'seen';
  }
  db.prepare(`INSERT INTO candidates (url, dekey, company, title, location, source, description, first_seen, last_seen, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fresh')`).run(
    job.job_url || '', dekey, job.company || '', job.title || '', job.location || '',
    job.source || '', job.description || '', now, now
  );
  _notifyInserted({ url: job.job_url || '', title: job.title || '', company: job.company || '', location: job.location || '', source: job.source || '', description: job.description || '' });
  return 'added';
}

export function upsertMany(jobs) {
  const db = poolDb();
  const counts = { added: 0, seen: 0, restored: 0, skip: 0 };
  db.exec('BEGIN');
  try {
    for (const j of jobs) {
      const c = upsertCandidate(j);
      counts[c] = (counts[c] || 0) + 1;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return counts;
}

/** Mark candidates unseen for EXPIRY_DAYS (default 14) as expired. Returns count.
  * days <= 0 disables expiry entirely (jobs stay fresh until marked via /pool/mark). */
export function expireOld({ days = 14 } = {}) {
  if (!(days > 0)) return 0;
  const db = poolDb();
  const now = Date.now();
  const cutoff = now - days * 86400_000;
  const r = db.prepare(`UPDATE candidates SET status = 'expired', expired_at = ?
                        WHERE status != 'applied' AND status != 'expired' AND last_seen < ?`).run(now, cutoff);
  return Number(r.changes);
}

/** Delete rows that have been expired for PRUNE_DAYS (default 30).
  * Expiry only marks rows (status + expired_at); this is what actually
  * reclaims space so pool.db stops growing without bound.
  * Returns count deleted. Freed pages are reused by later inserts. */
export function pruneOld({ days = 30 } = {}) {
  if (!(days > 0)) return 0;
  const db = poolDb();
  const cutoff = Date.now() - days * 86400_000;
  const r = db.prepare(`DELETE FROM candidates
                        WHERE status = 'expired' AND expired_at IS NOT NULL AND expired_at < ?`).run(cutoff);
  return Number(r.changes);
}

export function stats() {
  const db = poolDb();
  const day = Date.now() - 86400_000;
  const week = Date.now() - 7 * 86400_000;
  const one = (sql, ...args) => Number(db.prepare(sql).get(...args)?.n || 0);
  const bySource = db.prepare(`SELECT source, count(*) AS n FROM candidates WHERE status = 'fresh' AND last_seen >= ? GROUP BY source ORDER BY n DESC`).all(week);
  return {
    total: one('SELECT count(*) AS n FROM candidates'),
    fresh_total: one(`SELECT count(*) AS n FROM candidates WHERE status = 'fresh'`),
    fresh_week: one(`SELECT count(*) AS n FROM candidates WHERE status = 'fresh' AND first_seen >= ?`, week),
    added_today: one(`SELECT count(*) AS n FROM candidates WHERE first_seen >= ?`, day),
    seen_today: one(`SELECT count(*) AS n FROM candidates WHERE last_seen >= ?`, day),
    expired_today: one(`SELECT count(*) AS n FROM candidates WHERE expired_at >= ?`, day),
    by_source: bySource.map((r) => ({ source: r.source, n: Number(r.n) })),
    db: DB_PATH,
  };
}

/**
 * Serve fresh jobs; default first_seen within 7 days (config FRESH_DAYS).
 * status fresh, newest first; optional source filter; optional limit.
 */
export function freshJobs({ days = Number(process.env.FRESH_DAYS || 7), limit = 200, source = null } = {}) {
  const db = poolDb();
  const cutoff = Date.now() - days * 86400_000;
  let sql = `SELECT url, company, title, location, source, description, first_seen, status
             FROM candidates WHERE status = 'fresh' AND first_seen >= ?`;
  const args = [cutoff];
  if (source) { sql += ' AND source = ?'; args.push(source); }
  sql += ' ORDER BY first_seen DESC LIMIT ?';
  args.push(limit);
  return db.prepare(sql).all(...args);
}
// --- Issue A (semantic search) embed-on-insert hook registry. Additive only:
// existing exports/shapes unchanged. search.mjs registers its embedder here.
const _insertHooks = [];
export function onCandidateInserted(fn) { if (typeof fn === 'function') _insertHooks.push(fn); }
function _notifyInserted(job) {
  for (const fn of _insertHooks) {
    try { fn(job); } catch (e) { console.error('[pool] insert hook failed:', e.message); }
  }
}
