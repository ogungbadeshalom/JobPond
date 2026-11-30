// Repro for issue #17: daemon ignores PORT, so Docker deployments (which set
// PORT=3000 and probe :3000) never become healthy.
//
// Runs the daemon exactly the way the Dockerfile/compose runs it — PORT=3000,
// POOL_PORT unset — then probes both ports:
//   :3000 must answer /healthz  (Docker healthcheck expectation) -> currently FAILS
//   :3115 answers /healthz      (daemon's hardcoded default)     -> passes
//
// Run: node scripts/probe_repro_issue17.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dbDir = mkdtempSync(join(tmpdir(), 'jobpond-repro17-'));
const child = spawn(process.execPath, ['src/daemon.mjs'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, PORT: '3000', JOB_POOL_DB: join(dbDir, 'pool.db'), RIVER_HOURS: '9999' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let banner = '';
child.stdout.on('data', (d) => { banner += d; });
child.stderr.on('data', (d) => { banner += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function probe(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
    return `HTTP ${r.status}`;
  } catch (e) {
    return `FAIL: ${e.cause?.code || e.name}`;
  }
}

// wait for the server to pick a port (up to 10s)
let up = null;
for (let i = 0; i < 20; i++) {
  await sleep(500);
  for (const p of [3000, 3115]) {
    if (await probe(p).then((s) => s.startsWith('HTTP'))) up = up || p;
  }
  if (up) break;
}

const p3000 = await probe(3000);
const p3115 = await probe(3115);
console.log(`[daemon banner] ${banner.trim().split('\n').pop() || ''}`);
console.log(`PORT=3000, POOL_PORT unset (as Dockerfile/compose set them):`);
console.log(`  :3000 /healthz -> ${p3000}   (docker healthcheck probes here)`);
console.log(`  :3115 /healthz -> ${p3115}`);

child.kill();
try { rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
catch { /* Windows may hold the sqlite file open briefly; temp dir gets cleaned by the OS */ }

const ok = p3000.startsWith('HTTP');
console.log(ok ? '[REPRO] PASS — daemon honors PORT' : '[REPRO] FAIL — daemon ignores PORT; compose deployment unhealthy');
process.exit(ok ? 0 : 1);
