// Regression tests for issue #17: the daemon must honor the deployment port.
// Dockerfile/compose set PORT=3000 and probe/publish :3000; before the fix the
// daemon bound POOL_PORT||3115 and ignored PORT, so containers never went healthy.
//
// Run: node --test test/daemon-port.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFreePort } from './helpers/free-port.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Spawns the daemon with the given env (plus a throwaway DB), polls /healthz on
// the expected port for up to 10s, kills the daemon and reports the outcome.
// Ports come from getFreePort() at runtime (issue #37): fixed ports collide
// with parallel CI shards, dev daemons, or concurrent runs.
async function spawnDaemon(extraEnv, port) {
  const dbDir = mkdtempSync(join(tmpdir(), `jobpond-port-test-${process.pid}-`));
  const child = spawn(process.execPath, ['src/daemon.mjs'], {
    cwd: ROOT,
    env: { ...process.env, JOB_POOL_DB: join(dbDir, 'pool.db'), RIVER_HOURS: '9999', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let banner = '';
  child.stdout.on('data', (d) => (banner += d));
  child.stderr.on('data', (d) => (banner += d));
  let ok = false;
  for (let i = 0; i < 20 && !ok; i++) {
    await sleep(500);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
      ok = r.ok;
    } catch { /* not up yet */ }
  }
  console.error(`[daemon-port] ${JSON.stringify(extraEnv)} ok=${ok} banner: ${String(banner).split('\n').filter(Boolean).join(' | ') || '(none)'}`);
  child.kill();
  try { rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* windows file lock */ }
  return { ok, banner: String(banner) };
}

test('docker deployment env: daemon listens on PORT (issue #17)', async () => {
  // Runtime port standing in for the container's published :3000 — the shape
  // under test (PORT env wins when no POOL_PORT) does not depend on the number.
  const port = await getFreePort();
  const { ok, banner } = await spawnDaemon({ PORT: String(port) }, port);
  assert.ok(ok, `daemon did not answer /healthz on PORT=${port} within 10s — docker healthcheck would fail`);
  assert.match(banner, new RegExp(`http=:${port}`), 'startup banner should report the PORT the daemon actually bound');
});

test('POOL_PORT still wins over PORT (explicit override)', async () => {
  // Two distinct runtime ports: POOL_PORT must answer, PORT (the loser) must not.
  const poolPort = await getFreePort();
  const otherPort = await getFreePort();
  const { ok, banner } = await spawnDaemon({ PORT: String(otherPort), POOL_PORT: String(poolPort) }, poolPort);
  assert.ok(ok, `daemon did not answer /healthz on POOL_PORT=${poolPort} when PORT=${otherPort}`);
  assert.match(banner, new RegExp(`http=:${poolPort}`), 'startup banner should report the POOL_PORT the daemon actually bound');
});

test('bare default is unchanged: no PORT, no POOL_PORT -> 3115', async () => {
  // Nothing to inject here — 3115 is the daemon's own default, so a dev daemon
  // on :3115 (the exact collision from issue #37) would block the bind. The
  // default *choice* is asserted via the startup banner; /healthz is asserted
  // only when :3115 was free for us to bind.
  const externallyOccupied = await new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(true));
    probe.listen(3115, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
  const { ok, banner } = await spawnDaemon({}, 3115);
  assert.match(banner, /http=:3115/, 'startup banner should report the default :3115');
  if (externallyOccupied) {
    console.error('[daemon-port] :3115 already in use by another process — asserting banner default only');
    return;
  }
  assert.ok(ok, 'daemon did not answer /healthz on default :3115');
});
