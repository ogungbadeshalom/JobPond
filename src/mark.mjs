// Write-back for the job pool: POST /pool/mark {url, status}.
// status ∈ applied | skipped | expired. Idempotent; 404 for unknown url.
// Applied/skipped/expired rows never resurface in /pool/fresh: freshJobs()
// filters status = 'fresh', and store.upsertCandidate() preserves a row's
// status on re-seeing (only 'expired' rows are restored to 'fresh').
import { poolDb, stats } from './store.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MARK_STATUSES = ['applied', 'skipped', 'expired'];

/** Read and JSON-parse a request body. Returns null on any parse failure or oversized body. */
export function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) { // 1 MB cap: settle and pause so the route can answer 413 before the socket drops
        req.readBodyOversized = true;
        req.pause();
        finish(null);
      }
    });
    req.on('end', () => {
      try { finish(JSON.parse(data || 'null')); } catch { finish(null); }
    });
    req.on('error', () => finish(null));
    req.on('close', () => { if (!req.complete) finish(null); }); // aborted mid-body
  });
}

/**
 * Mark a job by url. Returns { code, body } for the HTTP layer.
 *   400 invalid input · 404 unknown url · 200 { ok, url, status } (idempotent)
 */
export function markJob({ url, status } = {}) {
  if (!url || typeof url !== 'string' || !MARK_STATUSES.includes(status)) {
    return { code: 400, body: { error: `bad request: need {url, status} with status in ${MARK_STATUSES.join('|')}` } };
  }
  const db = poolDb();
  const row = db.prepare('SELECT url FROM candidates WHERE url = ?').get(url);
  if (!row) return { code: 404, body: { error: 'unknown url' } };
  // Same UPDATE whether or not the status already matches — idempotent by construction.
  // Manual expiry stamps expired_at too (Issue #31) so expired_today counts it.
  if (status === 'expired') {
    db.prepare('UPDATE candidates SET status = ?, expired_at = ? WHERE url = ?').run(status, Date.now(), url);
  } else {
    db.prepare('UPDATE candidates SET status = ? WHERE url = ?').run(status, url);
  }
  return { code: 200, body: { ok: true, url, status } };
}

/** Count of applied rows (for the dashboard). */
export function appliedCount() {
  const db = poolDb();
  return Number(db.prepare(`SELECT count(*) AS n FROM candidates WHERE status = 'applied'`).get()?.n || 0);
}

/** Dashboard stats: core pool stats plus the applied count. */
export function dashStats() {
  return { ...stats(), applied: appliedCount() };
}

let _dash = null;
/** The dashboard HTML, read once from app/dash/index.html. */
export function dashHtml() {
  if (_dash === null) {
    try { _dash = readFileSync(fileURLToPath(new URL('../app/dash/index.html', import.meta.url)), 'utf8'); }
    catch (e) {
      // Never embed e.message in served HTML: it can carry absolute filesystem
      // paths (ENOENT). Log server-side; show a friendly placeholder.
      console.error('[dash] dashboard file missing:', e.message);
      _dash = `<!doctype html><meta charset="utf-8"><title>JobPond</title><p style="font-family:sans-serif">dashboard file missing — check the server log for details.</p>`;
    }
  }
  return _dash;
}
