// Reproduction tests for issue #30: harden the daemon HTTP layer.
// Run: node --test test/hardening.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFreePort } from './helpers/free-port.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runtime-discovered port: a parallel CI shard or a local dev daemon must not
// break this test file (issue #37).
const PORT = await getFreePort();
const BASE = `http://127.0.0.1:${PORT}`;

const dbDir = mkdtempSync(join(tmpdir(), `jobpond-hardening-${process.pid}-`));
const child = spawn(process.execPath, ['src/daemon.mjs'], {
  cwd: ROOT,
  env: { ...process.env, JOB_POOL_DB: join(dbDir, 'pool.db'), POOL_PORT: String(PORT), RIVER_HOURS: '9999' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let banner = '';
child.stdout.on('data', (d) => (banner += d));
child.stderr.on('data', (d) => (banner += d));

let up = false;
for (let i = 0; i < 20 && !up; i++) {
  await sleep(500);
  try {
    const r = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(1500) });
    up = r.ok;
  } catch { /* not up yet */ }
}

test('server came up', () => assert.ok(up, 'daemon did not start: ' + banner));

test('bugs-4: /pool/fresh?days=abc -> 400 (was silent 200 {count:0})', async () => {
  const r = await fetch(`${BASE}/pool/fresh?days=abc`);
  const body = await r.json();
  console.error('[hardening] days=abc ->', r.status, JSON.stringify(body).slice(0, 200));
  assert.equal(r.status, 400, 'non-numeric days must be a 400, got ' + r.status);
});

test('bugs-4: /pool/fresh?limit=100000 is capped like /pool/search', async () => {
  const r = await fetch(`${BASE}/pool/fresh?limit=100000`);
  const body = await r.json();
  console.error('[hardening] limit=100000 -> count:', body.count, 'jobs:', body.jobs?.length);
  assert.ok((body.jobs?.length ?? 0) <= 200, 'uncapped limit dumped the pool');
  assert.equal(r.status, 200);
});

test('security-2: 500 body must not leak db path or SQL (trigger: NaN limit)', async () => {
  const r = await fetch(`${BASE}/pool/fresh?limit=abc`);
  const text = await r.text();
  console.error('[hardening] limit=abc 500 ->', r.status, text.slice(0, 300));
  assert.ok(!text.includes('pool.db'), '500 response leaks the db path: ' + text);
  assert.ok(!text.toLowerCase().includes('select'), '500 response leaks SQL text: ' + text);
  assert.deepEqual(JSON.parse(text), { error: 'internal error' });
});

test('security-2: an internal 500 must not echo raw error text (db path / SQL)', async () => {
  // Force a handler error: NaN limit reaches node:sqlite bind, which throws.
  // (Issue #38: absurd days values are now a 400 — this can no longer be the trigger.)
  const r = await fetch(`${BASE}/pool/fresh?limit=abc&days=7`);
  const text = await r.text();
  console.error('[hardening] huge days ->', r.status, text.slice(0, 300));
  assert.ok(!text.includes('pool.db'), '500 response leaks the db path: ' + text);
  assert.ok(!text.toLowerCase().includes('select'), '500 response leaks SQL text: ' + text);
  assert.deepEqual(JSON.parse(text), { error: 'internal error' });
});

test('bugs-6: oversized /pool/mark body gets a clean 413, not a connection reset', async () => {
  const big = 'x'.repeat(1100 * 1024);
  let outcome;
  try {
    const r = await fetch(`${BASE}/pool/mark`, {
      method: 'POST',
      body: '{"url":"' + big + '"}',
      signal: AbortSignal.timeout(10_000),
    });
    outcome = { status: r.status, body: await r.text() };
  } catch (e) {
    outcome = { error: String(e.cause?.code || e.cause || e) };
  }
  console.error('[hardening] oversized body ->', JSON.stringify(outcome).slice(0, 200));
  assert.equal(outcome.status, 413, 'expected a clean 413 response, got: ' + JSON.stringify(outcome));
  // test_gaps-3: the JSON error body is a stated contract — assert it exactly.
  assert.deepEqual(JSON.parse(outcome.body), { error: 'payload too large: body must be under 1 MB' });
});

test('test_gaps-3: body just under the 1 MB cap (~900KB) still processes normally', async () => {
  const big = 'x'.repeat(900 * 1024);
  const r = await fetch(`${BASE}/pool/mark`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://jobs.example/big', status: 'applied' }) + big,
    signal: AbortSignal.timeout(10_000),
  });
  const body = await r.json();
  console.error('[hardening] ~900KB body ->', r.status, JSON.stringify(body).slice(0, 200));
  // markJob validates {url,status} — extra padding makes it 400 (bad request), NOT 413.
  assert.equal(r.status, 400, 'sub-cap body must not hit the 413 path, got: ' + r.status);
  assert.ok(!String(body.error || '').includes('payload too large'), 'sub-cap body must not be called oversized');
});

// test_gaps-4: the two stats routes are stated contracts — pin their shapes.
test('test_gaps-4: /pool/stats body contains fresh_total, fresh_week, added_today, expired_today, ts, threshold', async () => {
  const r = await fetch(`${BASE}/pool/stats`);
  assert.equal(r.status, 200);
  const body = await r.json();
  for (const key of ['fresh_total', 'fresh_week', 'added_today', 'expired_today', 'ts', 'threshold']) {
    assert.ok(Object.hasOwn(body, key), `/pool/stats is missing "${key}": ${JSON.stringify(body)}`);
  }
  assert.equal(typeof body.ts, 'number');
  assert.equal(typeof body.threshold, 'number');
});

test('test_gaps-4: /dash/stats equals core stats() keys plus applied', async () => {
  const [statsRes, dashRes] = await Promise.all([
    fetch(`${BASE}/pool/stats`),
    fetch(`${BASE}/dash/stats`),
  ]);
  const stats = await statsRes.json();
  const dash = await dashRes.json();
  assert.equal(dashRes.status, 200);
  // dash/stats = stats() + applied; strip the route-added ts/threshold from /pool/stats.
  const { ts, threshold, ...core } = stats;
  assert.deepEqual({ ...dash, applied: dash.applied }, dash); // sanity: applied present
  assert.ok(Object.hasOwn(dash, 'applied'), '/dash/stats missing "applied"');
  assert.equal(dash.applied, core.applied ?? dash.applied);
  const dashKeys = Object.keys(dash).sort();
  const expectedKeys = [...Object.keys(core), 'applied'].sort();
  assert.deepEqual(dashKeys, expectedKeys, `/dash/stats shape drift: ${dashKeys} vs stats()+applied`);
});

// test_gaps-5: days-range validation — 0, negatives and absurd values are 400s; only sane positive days reach SQLite.
test('test_gaps-5: /pool/fresh?days=0 -> 400', async () => {
  const r = await fetch(`${BASE}/pool/fresh?days=0`);
  assert.equal(r.status, 400, 'days=0 must be rejected, got ' + r.status);
});
test('test_gaps-5: /pool/fresh?days=-5 -> 400', async () => {
  const r = await fetch(`${BASE}/pool/fresh?days=-5`);
  assert.equal(r.status, 400, 'days=-5 must be rejected, got ' + r.status);
});
test('test_gaps-5: /pool/fresh?days=1e21 -> 400 (was a 500 in SQLite)', async () => {
  const r = await fetch(`${BASE}/pool/fresh?days=1e21`);
  assert.equal(r.status, 400, 'days=1e21 must be rejected, got ' + r.status);
});
test('test_gaps-5: /pool/fresh?days=365 -> 200 (boundary stays valid)', async () => {
  const r = await fetch(`${BASE}/pool/fresh?days=365`);
  assert.equal(r.status, 200, 'days=365 must remain valid, got ' + r.status);
  const body = await r.json();
  assert.equal(body.days, 365);
});
test('test_gaps-5: /pool/fresh?days=366 -> 400 (just past boundary)', async () => {
  const r = await fetch(`${BASE}/pool/fresh?days=366`);
  assert.equal(r.status, 400, 'days=366 must be rejected, got ' + r.status);
});

test('cleanup', () => {
  child.kill();
  try { rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* windows lock */ }
});
