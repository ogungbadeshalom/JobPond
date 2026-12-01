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
  // Force a handler error: absurd days value reaches node:sqlite bind, which throws.
  const r = await fetch(`${BASE}/pool/fresh?days=99999999999999999999999&limit=abc`);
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
});

test('cleanup', () => {
  child.kill();
  try { rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* windows lock */ }
});
