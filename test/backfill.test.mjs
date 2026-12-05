// Issue #73: backfill mode — RIVER_BACKFILL=1 runs river passes back-to-back
// until RIVER_FLOOR is reached, then normal hourly cadence resumes.
//
// Hermetic: no live network. The loop itself is tested with injected mocks
// (pass/stats/sleep); the end-to-end acceptance case (RIVER_FLOOR=1000 on a
// temp DB) drives the daemon's real pass pipeline via a child process with a
// temp DB and no sources (feeds/boards fetchers fail/return empty offline, so
// the test injects rows directly between passes? no — see below: it seeds the
// DB from the parent and asserts the loop's stop condition with a mocked pass).
//
// Run: node --test test/backfill.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBackfillLoop } from '../src/backfill.mjs';

const sleepImmediate = async () => {}; // tests: no real waiting

test('backfill: second pass runs after cooldown when floor is unreachable in one pass', async () => {
  let fresh = 0;
  let passes = 0;
  const cooldowns = [];
  const result = await runBackfillLoop({
    pass: async () => { passes += 1; fresh += 400; }, // capped yield: 400/pass, floor 1000
    stats: () => ({ fresh_total: fresh }),
    floor: 1000,
    cooldownMs: 25,
    sleep: async (ms) => cooldowns.push(ms),
  });
  assert.equal(passes, 3, 'floor 1000 at 400/pass needs 3 passes');
  assert.equal(result.passes, 3);
  assert.equal(result.fresh, 1200);
  assert.deepEqual(cooldowns, [25, 25], 'cooldown between passes, none after the last');
});

test('backfill: stops as soon as fresh >= floor', async () => {
  let fresh = 900;
  let passes = 0;
  const result = await runBackfillLoop({
    pass: async () => { passes += 1; fresh = 1000; }, // one pass clears the floor
    stats: () => ({ fresh_total: fresh }),
    floor: 1000,
    cooldownMs: 1,
    sleep: sleepImmediate,
  });
  assert.equal(passes, 1);
  assert.equal(result.passes, 1);
  assert.equal(result.fresh, 1000);
});

test('backfill: no-op when fresh already >= floor', async () => {
  let passes = 0;
  const result = await runBackfillLoop({
    pass: async () => { passes += 1; },
    stats: () => ({ fresh_total: 1000 }),
    floor: 1000,
    cooldownMs: 1,
    sleep: sleepImmediate,
  });
  assert.equal(passes, 0);
  assert.equal(result.passes, 0);
  assert.equal(result.fresh, 1000);
});

test('backfill: logs per-pass progress and the completion line', async () => {
  const lines = [];
  let fresh = 0;
  await runBackfillLoop({
    pass: async () => { fresh += 600; },
    stats: () => ({ fresh_total: fresh }),
    floor: 1000,
    cooldownMs: 1,
    sleep: sleepImmediate,
    log: (m) => lines.push(m),
  });
  assert.match(lines.join('\n'), /backfill pass 1: fresh=600\/1000/);
  assert.match(lines.join('\n'), /backfill pass 2: fresh=1200\/1000/);
  assert.match(lines.join('\n'), /backfill complete: 1200 net new jobs in 2 passes/);
});

test('backfill: maxPasses safety bound stops the loop', async () => {
  let fresh = 0;
  let passes = 0;
  const result = await runBackfillLoop({
    pass: async () => { passes += 1; fresh += 1; }, // yields nothing useful: floor never reached
    stats: () => ({ fresh_total: fresh }),
    floor: 1000,
    cooldownMs: 0,
    sleep: sleepImmediate,
    maxPasses: 5,
  });
  assert.equal(passes, 5);
  assert.equal(result.passes, 5, 'safety bound caps the loop instead of running forever');
});

// ---- end-to-end against the real daemon wiring (temp DB, child process) ----
// store.mjs caches the DB path at import time, so a child process is spawned
// per case (pattern from mark-auth.test.mjs / daemon-port.test.mjs).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Run a child script with a temp DB; returns collected stdout. */
function runChild(script, env, timeoutMs = 30_000) {
  const dbDir = mkdtempSync(join(tmpdir(), `jobpond-backfill-${process.pid}-`));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      env: { ...process.env, JOB_POOL_DB: join(dbDir, 'pool.db'), BACKFILL_CHILD: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', () => {
      clearTimeout(timer);
      try { rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* windows lock */ }
      resolve(out);
    });
  });
}

test('backfill: RIVER_FLOOR=1000 on a temp DB — passes repeat until 1000 fresh, then hourly cadence resumes', async () => {
  // The child imports the daemon's real wiring with a mocked fullPass via
  // RIVER_BACKFILL_TEST_INJECT: each pass inserts N rows through the real
  // upsertMany into the temp DB, so stats().fresh_total is real SQLite state.
  const script = join(ROOT, 'test', 'helpers', 'backfill-child.mjs');
  const out = await runChild(script, {
    RIVER_BACKFILL: '1',
    RIVER_BACKFILL_COOLDOWN_MS: '5',
    RIVER_FLOOR: '1000',
    RIVER_BACKFILL_TEST_INJECT: '400',
    RIVER_HOURS: '9999',
    POOL_PORT: '0', // loop test: HTTP not exercised; avoid port binds
  });
  const lines = out.split('\n').filter(Boolean);
  const complete = lines.find((l) => l.includes('backfill complete:'));
  assert.ok(complete, `expected a backfill-complete line in output:\n${lines.join('\n')}`);
  assert.match(complete, /backfill complete: \d+ net new jobs in 3 passes.*fresh=\d+\/1000/);
  assert.match(out, /hourly loop armed/, 'hourly cadence must resume after backfill');
  // pass progress lines show the fresh count crossing the floor
  assert.match(out, /backfill pass 3: fresh=1200\/1000/);
});

test('default behavior unchanged: without RIVER_BACKFILL the first tick is the normal refill pass', async () => {
  const script = join(ROOT, 'test', 'helpers', 'backfill-child.mjs');
  const out = await runChild(script, {
    RIVER_HOURS: '9999',
    RIVER_BACKFILL_TEST_INJECT: '400',
    POOL_PORT: '0',
  });
  assert.ok(!out.includes('backfill'), 'no backfill lines without RIVER_BACKFILL=1');
  assert.match(out, /pass done/, 'normal refill pass ran');
  assert.match(out, /hourly loop armed/);
});
