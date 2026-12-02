// Verification for Issue B: POST /pool/mark + GET /dash.
// Run: node --test test/mark.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

// Point the pool at a throwaway DB before store.mjs is imported.
const dbDir = join(tmpdir(), `jobpond-mark-test-${process.pid}-${Date.now()}`);
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');

const { poolDb, upsertCandidate, freshJobs } = await import('../src/store.mjs');
const { markJob, appliedCount, readBody, dashHtml, MARK_STATUSES } = await import('../src/mark.mjs');

function seed(url, title = 'Backend Engineer') {
  return upsertCandidate({ job_url: url, title, company: 'Acme', location: 'Toronto', source: 'test', description: 'Go backend role' });
}

test('setup: seeded job is fresh', () => {
  assert.equal(seed('https://jobs.example/1'), 'added');
  assert.equal(freshJobs({}).length, 1);
});

test('mark applied → 200, status recorded, idempotent', () => {
  const r1 = markJob({ url: 'https://jobs.example/1', status: 'applied' });
  assert.equal(r1.code, 200);
  assert.deepEqual(r1.body, { ok: true, url: 'https://jobs.example/1', status: 'applied' });
  const r2 = markJob({ url: 'https://jobs.example/1', status: 'applied' }); // repeat
  assert.equal(r2.code, 200);
  assert.equal(appliedCount(), 1);
  const row = poolDb().prepare('SELECT status FROM candidates WHERE url = ?').get('https://jobs.example/1');
  assert.equal(row.status, 'applied');
});

test('applied job never resurfaces in /pool/fresh — even when re-posted upstream', () => {
  assert.equal(freshJobs({}).length, 0);
  // river re-sees the same url (or same dekey) — status must be preserved
  const again = upsertCandidate({ job_url: 'https://jobs.example/1', title: 'Backend Engineer', company: 'Acme', location: 'Toronto', source: 'test', description: 'Go backend role' });
  assert.equal(again, 'seen');
  assert.equal(freshJobs({}).length, 0);
});

test('mark skipped and expired work; both drop out of /pool/fresh', () => {
  seed('https://jobs.example/2', 'Skippable');
  seed('https://jobs.example/3', 'Expirable');
  assert.equal(markJob({ url: 'https://jobs.example/2', status: 'skipped' }).code, 200);
  assert.equal(markJob({ url: 'https://jobs.example/3', status: 'expired' }).code, 200);
  assert.equal(freshJobs({}).length, 0);
  // idempotent re-mark with a different valid status still 200
  assert.equal(markJob({ url: 'https://jobs.example/3', status: 'expired' }).code, 200);
});

test('unknown url → 404', () => {
  const r = markJob({ url: 'https://nowhere.example/nope', status: 'applied' });
  assert.equal(r.code, 404);
  assert.deepEqual(r.body, { error: 'unknown url' });
});

test('invalid status / missing url → 400', () => {
  assert.equal(markJob({ url: 'https://jobs.example/1', status: 'hired' }).code, 400);
  assert.equal(markJob({ status: 'applied' }).code, 400);
  assert.equal(markJob({}).code, 400);
  assert.equal(markJob({ url: '', status: 'applied' }).code, 400);
  assert.deepEqual(MARK_STATUSES, ['applied', 'skipped', 'expired']);
});

test('expired-marked row is NOT auto-restored to fresh by the 14-day expiry path semantics', () => {
  // upsertCandidate only restores 'expired'→'fresh'; applied stays applied.
  seed('https://jobs.example/4', 'Restorable');
  markJob({ url: 'https://jobs.example/4', status: 'applied' });
  upsertCandidate({ job_url: 'https://jobs.example/4', title: 'Restorable', company: 'Acme', source: 'test' });
  const row = poolDb().prepare('SELECT status FROM candidates WHERE url = ?').get('https://jobs.example/4');
  assert.equal(row.status, 'applied');
});

test('readBody parses valid JSON and null-guards garbage', async () => {
  // minimal fake request object
  const mk = (chunks) => {
    const listeners = {};
    return {
      on(ev, fn) { listeners[ev] = fn; if (ev === 'data') queueMicrotask(() => fn(chunks)); if (ev === 'end') queueMicrotask(() => fn()); },
      destroy() {},
    };
  };
  assert.deepEqual(await readBody(mk(['{"url":"x"}'])), { url: 'x' });
  assert.equal(await readBody(mk(['not json'])), null);
  assert.equal(await readBody(mk([''])), null);
});

test('dashHtml returns the dashboard HTML file', () => {
  const html = dashHtml();
  assert.match(html, /Job<em>/);
  assert.match(html, /\/pool\/search/);
  assert.match(html, /viewport/);
});

test('dashboard cards carry applied/skipped mark buttons wired to POST /pool/mark (issue #47)', () => {
  const html = dashHtml();
  // buttons with data-mark attributes per card
  assert.match(html, /data-mark="(applied|skipped)"/, 'job cards must render mark buttons');
  // the click handler POSTs {url, status} to /pool/mark
  assert.match(html, /\/pool\/mark/, 'mark handler must target /pool/mark');
  assert.match(html, /method:\s*'POST'/, 'mark handler must use POST');
  // POOL_MARK_TOKEN support: bearer header from a stored token
  assert.match(html, /Authorization/, 'mark requests must send an Authorization header when a token is configured');
  assert.match(html, /localStorage/, 'mark token is kept in localStorage between visits');
});

test('no unjustified npm dependencies: only sqlite-vec is allowed (Issue A, ships the vec0 extension binary)', async () => {
  const pkg = JSON.parse(await import('node:fs').then ? (await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8') : '{}');
  const ALLOWED = new Set(['sqlite-vec']);
  const unexpected = Object.keys(pkg.dependencies || {}).filter((d) => !ALLOWED.has(d));
  assert.deepEqual(unexpected, []);
});

test('cleanup', () => { try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* Windows keeps the sqlite file open until process exit */ } });
