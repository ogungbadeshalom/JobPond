// Reproduction for issue #31: (1) dashHtml leaks e.message (filesystem path)
// when app/dash/index.html is missing; (2) expired_today never counts
// auto-expired jobs because expireOld() doesn't stamp the transition.
// Run: node --test test/issue31.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dbDir = join(tmpdir(), `jobpond-31-test-${process.pid}-${Date.now()}`);
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');

const { poolDb, upsertCandidate, expireOld, stats } = await import('../src/store.mjs');

test('expired_today counts jobs auto-expired by expireOld() within the last day', () => {
  upsertCandidate({ job_url: 'https://old.example/1', title: 'Old Job', company: 'OldCo', source: 'test', description: 'x' });
  // Force the row to look unseen for 20 days, then let expireOld() expire it.
  poolDb().prepare('UPDATE candidates SET last_seen = ? WHERE url = ?')
    .run(Date.now() - 20 * 86400_000, 'https://old.example/1');
  const n = expireOld({});
  assert.ok(n >= 1, `expireOld should have expired at least 1 row, expired ${n}`);
  const s = stats();
  // The auto-expired transition happened just now → must be counted today.
  assert.ok(s.expired_today >= 1,
    `expired_today should count the auto-expired row; got ${s.expired_today} (stats: ${JSON.stringify({ status: 'expired' })})`);
});

test('dashHtml fallback must not leak the error message (absolute path) into the HTML', async () => {
  // Temporarily hide app/dash/index.html so a fresh dashHtml() module instance
  // (unique query-string import bypasses the _dash cache) hits the catch branch.
  const { renameSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const f = fileURLToPath(new URL('../app/dash/index.html', import.meta.url));
  const bak = f + '.issue31.bak';
  renameSync(f, bak);
  try {
    const modUrl = new URL('../src/mark.mjs?issue31=' + Date.now(), import.meta.url);
    const { dashHtml } = await import(modUrl);
    const html = dashHtml();
    assert.doesNotMatch(html, /ENOENT|no such file|[A-Za-z]:[\\/]|error/i,
      `dashHtml fallback leaks error details into HTML: ${html.slice(0, 300)}`);
    assert.match(html, /JobPond/); // still a usable placeholder page
  } finally { renameSync(bak, f); }
});

test('cleanup', () => { try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* sqlite file may be open on Windows */ } });
