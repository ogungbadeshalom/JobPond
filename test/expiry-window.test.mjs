// Issue #72: RIVER_EXPIRY_DAYS env — configurable expiry window.
// unset ⇒ 14-day default; 0/negative ⇒ expiry disabled; 1 ⇒ expires after 1 day.
// store.mjs caches the DB path at import time, so each scenario runs in its own
// child process with its own temp DB (pattern from mark-auth.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
const DAY = 86400_000;
const STORE_URL = import.meta.resolve('../src/store.mjs');

function runScenario(envDays, rows) {
  const dbDir = join(tmpdir(), `jobpond-72-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const script = `
    const { poolDb, upsertCandidate, expireOld, stats } = await import(${JSON.stringify(STORE_URL)});
    const now = Date.now();
    for (const [url, ageDays] of ${JSON.stringify(rows)}) {
      upsertCandidate({ job_url: url, title: 'T', company: 'C', source: 'test', description: 'x' });
      poolDb().prepare('UPDATE candidates SET last_seen = ? WHERE url = ?').run(now - ageDays * ${DAY}, url);
    }
    const n = expireOld({ days: ${envDays === undefined ? 'undefined' : envDays} });
    const fresh = poolDb().prepare("SELECT url FROM candidates WHERE status = 'fresh' ORDER BY url").all().map(r => r.url);
    console.log(JSON.stringify({ expired: n, fresh, expired_today: stats().expired_today }));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, JOB_POOL_DB: join(dbDir, 'pool.db'),
      ...(envDays === undefined ? {} : { RIVER_EXPIRY_DAYS: String(envDays) }) },
    encoding: 'utf8', timeout: 30000,
  });
  try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* windows file lock */ }
  if (res.status !== 0) throw new Error(`scenario failed (days=${envDays}):\n${res.stderr}`);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

test('default (unset): 14-day window — 15-day-old row expires, 13-day-old stays fresh', () => {
  const r = runScenario(undefined, [['https://old.example/1', 15], ['https://old.example/2', 13]]);
  assert.equal(r.expired, 1);
  assert.deepEqual(r.fresh, ['https://old.example/2']);
});

test('RIVER_EXPIRY_DAYS=0: expiry disabled — backdated row stays fresh, nothing expires', () => {
  const r = runScenario(0, [['https://keep.example/1', 100], ['https://keep.example/2', 1000]]);
  assert.equal(r.expired, 0);
  assert.deepEqual(r.fresh.sort(), ['https://keep.example/1', 'https://keep.example/2']);
  assert.equal(r.expired_today, 0);
});

test('RIVER_EXPIRY_DAYS=-5 (negative): expiry disabled too', () => {
  const r = runScenario(-5, [['https://neg.example/1', 400]]);
  assert.equal(r.expired, 0);
  assert.deepEqual(r.fresh, ['https://neg.example/1']);
});

test('RIVER_EXPIRY_DAYS=1: 2-day-old row expires, 12-hour-old row stays fresh', () => {
  const r = runScenario(1, [['https://d1.example/1', 2], ['https://d1.example/2', 0.5]]);
  assert.equal(r.expired, 1);
  assert.deepEqual(r.fresh, ['https://d1.example/2']);
});

test('RIVER_EXPIRY_DAYS=30: 31-day-old row expires, 29-day-old stays fresh', () => {
  const r = runScenario(30, [['https://d30.example/1', 31], ['https://d30.example/2', 29]]);
  assert.equal(r.expired, 1);
  assert.deepEqual(r.fresh, ['https://d30.example/2']);
});
