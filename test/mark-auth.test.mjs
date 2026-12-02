// Verification for issue #29: optional POOL_MARK_TOKEN auth on POST /pool/mark
// + no Access-Control-Allow-Origin: * on the mutating route.
//
// Run: node --test test/mark-auth.test.mjs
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

// Seed a throwaway DB in a short-lived child process (store.mjs caches its DB
// path at import time, so seeding must happen in a fresh process), then spawn
// the daemon with the given env on a runtime-discovered free port (issue #37:
// hardcoded 3731-3734 collide with parallel runs / dev daemons) and wait for
// /healthz.
async function startDaemon(extraEnv) {
  const dbDir = mkdtempSync(join(tmpdir(), `jobpond-mark-auth-${process.pid}-${Date.now()}-`));
  const dbPath = join(dbDir, 'pool.db');
  const url = `https://jobs.example/auth-${Date.now()}`;
  await new Promise((resolve, reject) => {
    const seed = spawn(process.execPath, ['-e', `
      const { poolDb, upsertCandidate } = await import('file://${ROOT.replaceAll(String.fromCharCode(92), '/')}src/store.mjs');
      poolDb();
      upsertCandidate({ job_url: '${url}', title: 'Auth Test', company: 'Acme', location: 'Remote', source: 'test', description: 'token test' });
      process.exit(0);
    `], { cwd: ROOT, env: { ...process.env, JOB_POOL_DB: dbPath } });
    seed.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`seed exited ${c}`))));
    seed.on('error', reject);
  });

  // Ephemeral ports can be snatched between getFreePort() and the daemon's
  // bind (TOCTOU); retry on a fresh port instead of failing spuriously (#37).
  let lastBanner = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await getFreePort();
    const child = spawn(process.execPath, ['src/daemon.mjs'], {
      cwd: ROOT,
      env: { ...process.env, JOB_POOL_DB: dbPath, RIVER_HOURS: '9999', POOL_PORT: String(port), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let banner = '';
    child.stdout.on('data', (d) => (banner += d));
    child.stderr.on('data', (d) => (banner += d));
    // Issue #44: require TWO consecutive ok /healthz responses. Under parallel
    // load a single ok can land while the accept loop is still warming (or the
    // process is about to die after a partial start), so the first real request
    // after startDaemon() returned could still hit ECONNREFUSED. A second
    // consecutive ok confirms the listener is stable, not just momentarily up.
    let ok = false;
    let consecutive = 0;
    for (let i = 0; i < 40 && !ok; i++) {
      await sleep(500);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) {
          consecutive += 1;
          if (consecutive >= 2) ok = true;
          continue; // confirmed once — poll again immediately to confirm stability
        }
      } catch { /* not up yet (ECONNREFUSED / timeout all absorbed) */ }
      consecutive = 0; // a failed/aborted probe resets the streak
    }
    lastBanner = banner;
    if (ok) return { child, dbDir, base: `http://127.0.0.1:${port}`, url };
    child.kill();
    await sleep(300);
  }
  throw new Error(`daemon never answered /healthz twice consecutively after 3 attempts; banner: ${lastBanner.slice(-400)}`);
}

async function stopDaemon(child, dbDir) {
  child.kill();
  await sleep(300);
  try { rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* windows file lock */ }
}

const post = (base, body, headers = {}) =>
  fetch(`${base}/pool/mark`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then(async (r) => ({ code: r.status, acao: r.headers.get('access-control-allow-origin'), body: await r.json().catch(() => null) }));

// Issue #44: the first real request after startDaemon() returns is the one that
// flaked (ECONNREFUSED surfacing past the readiness check under parallel load).
// Retry transient connection-level failures a few times before giving up —
// HTTP error statuses (401/400/404) are real responses and are returned as-is.
const TRANSIENT = /ECONNREFUSED|ECONNRESET|EADDRNOTAVAIL|EPIPE|UND_ERR|terminated|network/;
async function firstPost(base, body, headers = {}, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await post(base, body, headers);
    } catch (e) {
      if (i === attempts - 1 || !TRANSIENT.test(String(e?.cause?.code || e?.code || e?.message))) throw e;
      await sleep(250);
    }
  }
}

test('without POOL_MARK_TOKEN: POST /pool/mark works with no auth header and no CORS wildcard on the response (issue #29)', async () => {
  const d = await startDaemon({});
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' });
    assert.equal(r.code, 200, `expected 200, got ${r.code}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body, { ok: true, url: d.url, status: 'applied' });
    assert.equal(r.acao, null, 'POST /pool/mark must not set Access-Control-Allow-Origin');
    // GET routes keep the wildcard so the dashboard / consumer agents still work
    const g = await fetch(`${d.base}/pool/stats`);
    assert.equal(g.headers.get('access-control-allow-origin'), '*');
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('with POOL_MARK_TOKEN: missing header -> 401 unauthorized', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 's3cret' });
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' });
    assert.equal(r.code, 401);
    assert.deepEqual(r.body, { error: 'unauthorized' });
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('with POOL_MARK_TOKEN: wrong token -> 401 unauthorized', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 's3cret' });
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' }, { authorization: 'Bearer wrong' });
    assert.equal(r.code, 401);
    assert.deepEqual(r.body, { error: 'unauthorized' });
    // and the mark was NOT recorded
    const fresh = await fetch(`${d.base}/pool/fresh?days=7`).then((r) => r.json());
    assert.ok(fresh.jobs.some((j) => j.url === d.url), 'job should still be fresh after a rejected mark');
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('issue #47: served /dash HTML carries mark buttons; POST with the dashboard bearer flow succeeds end-to-end', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 'dash-token' });
  try {
    // the dashboard the browser receives has the mark wiring
    const html = await fetch(`${d.base}/dash`).then((r) => r.text());
    assert.match(html, /data-mark="applied"/);
    assert.match(html, /data-mark="skipped"/);
    assert.match(html, /\/pool\/mark/);
    // as the UI does: no token -> 401 with a JSON error the card can show
    const noTok = await firstPost(d.base, { url: d.url, status: 'applied' });
    assert.equal(noTok.code, 401);
    // with the token from the localStorage input -> 200, job leaves /pool/fresh
    const ok = await firstPost(d.base, { url: d.url, status: 'skipped' }, { Authorization: 'Bearer dash-token' });
    assert.equal(ok.code, 200, `expected 200, got ${ok.code}: ${JSON.stringify(ok.body)}`);
    assert.deepEqual(ok.body, { ok: true, url: d.url, status: 'skipped' });
    const fresh = await fetch(`${d.base}/pool/fresh?days=7`).then((r) => r.json());
    assert.ok(!fresh.jobs.some((j) => j.url === d.url), 'marked job must leave /pool/fresh');
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('test_gaps-2: wrong-scheme Authorization (Basic) -> 401, not accepted', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 's3cret' }, 3735);
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' }, { authorization: 'Basic xyz' });
    assert.equal(r.code, 401, `Basic scheme must be rejected, got ${r.code}`);
    assert.deepEqual(r.body, { error: 'unauthorized' });
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('test_gaps-2: lowercase "bearer" scheme -> 401 (scheme is case-sensitive)', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 's3cret' }, 3736);
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' }, { authorization: 'bearer s3cret' });
    assert.equal(r.code, 401, `lowercase bearer must be rejected, got ${r.code}`);
    assert.deepEqual(r.body, { error: 'unauthorized' });
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('test_gaps-2: different-length token -> 401 via a live request (constant-time check is real, not source-only)', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 's3cret' }, 3737);
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' }, { authorization: 'Bearer s3crett' });
    assert.equal(r.code, 401, `mismatched-length token must be rejected, got ${r.code}`);
    assert.deepEqual(r.body, { error: 'unauthorized' });
    const fresh = await fetch(`${d.base}/pool/fresh?days=7`).then((r) => r.json());
    assert.ok(fresh.jobs.some((j) => j.url === d.url), 'job must stay fresh after rejected mark');
  } finally { await stopDaemon(d.child, d.dbDir); }
});

test('with POOL_MARK_TOKEN: correct Bearer token -> 200 and mark recorded', async () => {
  const d = await startDaemon({ POOL_MARK_TOKEN: 's3cret' });
  try {
    const r = await firstPost(d.base, { url: d.url, status: 'applied' }, { authorization: 'Bearer s3cret' });
    assert.equal(r.code, 200, `expected 200, got ${r.code}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body, { ok: true, url: d.url, status: 'applied' });
    const fresh = await fetch(`${d.base}/pool/fresh?days=7`).then((r) => r.json());
    assert.ok(!fresh.jobs.some((j) => j.url === d.url), 'marked job must leave /pool/fresh');
  } finally { await stopDaemon(d.child, d.dbDir); }
});
