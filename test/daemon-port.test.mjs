// Regression tests for issue #17: the daemon must honor the deployment port.
// Dockerfile/compose set PORT=3000 and probe/publish :3000; before the fix the
// daemon bound POOL_PORT||3115 and ignored PORT, so containers never went healthy.
//
// Run: node --test test/daemon-port.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Spawns the daemon with the given env (plus a throwaway DB), polls /healthz on
// the expected port for up to 10s, kills the daemon and reports the outcome.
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

test('docker deployment env: daemon listens on PORT=3000 (issue #17)', async () => {
  const { ok } = await spawnDaemon({ PORT: '3000' }, 3000);
  assert.ok(ok, 'daemon did not answer /healthz on :3000 within 10s — docker healthcheck would fail');
});

test('POOL_PORT still wins over PORT (explicit override)', async () => {
  const { ok } = await spawnDaemon({ PORT: '3000', POOL_PORT: '3999' }, 3999);
  assert.ok(ok, 'daemon did not answer /healthz on :3999 when POOL_PORT=3999');
});

test('bare default is unchanged: no PORT, no POOL_PORT -> 3115', async () => {
  const { ok, banner } = await spawnDaemon({}, 3115);
  assert.ok(ok, 'daemon did not answer /healthz on default :3115');
  assert.match(banner, /http=:3115/, 'startup banner should report :3115');
});
