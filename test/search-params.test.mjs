// Issue #48 repro: /pool/search with non-numeric days/limit must 400, not
// return 200 with 0 jobs (days=abc -> NaN cutoff) or 500 (limit=abc -> node:sqlite throw).
// Run: node --test test/search-params.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

const dbDir = mkdtempSync(join(tmpdir(), 'jobpond-searchparams-test-'));
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');
delete process.env.FREEINFERENCE_API_KEY; // force keyword path; no network

const { poolDb, upsertMany } = await import('../src/store.mjs');
const { handleSearchRoute } = await import('../src/search.mjs');

before(() => {
  upsertMany([{ job_url: 'https://x/1', title: 'Backend Engineer', company: 'Shopify', location: 'Remote', description: 'Go and Postgres.' }]);
});

after(() => { try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* sqlite open until exit */ } });

test('issue #48: days=abc returns 400, not 200 with zero jobs', async () => {
  const r = await handleSearchRoute(new URL('http://localhost/pool/search?q=engineer&days=abc'));
  assert.equal(r.code, 400, `expected 400, got ${r.code} with body ${JSON.stringify(r.body)}`);
  assert.ok(r.body.error);
});

test('issue #48: limit=abc returns 400 (or default), not a 500 throw', async () => {
  const r = await handleSearchRoute(new URL('http://localhost/pool/search?q=engineer&limit=abc'));
  assert.equal(r.code, 400, `expected 400, got ${r.code} with body ${JSON.stringify(r.body)}`);
  assert.ok(r.body.error);
});

test('issue #48: existing days=0/365 numeric behaviour stays 200', async () => {
  const r0 = await handleSearchRoute(new URL('http://localhost/pool/search?q=engineer&days=0'));
  assert.equal(r0.code, 200);
  const r365 = await handleSearchRoute(new URL('http://localhost/pool/search?q=engineer&days=365'));
  assert.equal(r365.code, 200);
});
