// Automated tests for /pool/search (Issue A) — brings search under CI like mark.test.mjs.
// Uses the same mock-embed path as scripts/verify_search.mjs: a local OpenAI-compatible
// embeddings server with deterministic hash vectors, and a throwaway temp DB.
// Run: node --test test/search.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

// Temp DB before store.mjs is imported.
const dbDir = mkdtempSync(join(tmpdir(), 'jobpond-search-test-'));
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');

// Deterministic mock embeddings server (same scheme as scripts/verify_search.mjs).
const vec = (t) => {
  const v = new Float32Array(1024);
  for (const w of String(t).toLowerCase().split(/\W+/)) {
    if (!w) continue;
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 1024] += 1;
  }
  let n = Math.hypot(...v) || 1;
  return [...v].map((x) => x / n);
};
const { createServer } = await import('node:http');
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const { input } = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: input.map((t, i) => ({ object: 'embedding', index: i, embedding: vec(t) })) }));
  });
}).listen(0);
await new Promise((r) => mock.on('listening', r));
process.env.FREEINFERENCE_URL = `http://127.0.0.1:${mock.address().port}/v1/embeddings`;
process.env.FREEINFERENCE_API_KEY = 'mock-key';
// Flush immediately so tests don't wait on the 5s embed timer.
process.env.EMBED_FLUSH_MS = '50';

const { poolDb, upsertMany } = await import('../src/store.mjs');
const { searchPool, flushEmbedQueue, keywordSearch } = await import('../src/search.mjs');

const JOBS = [
  { job_url: 'https://x/1', title: 'Senior Backend Engineer (Golang)', company: 'Shopify', location: 'Remote, Canada', description: 'Build Go services for checkout. Postgres, gRPC, Kubernetes.' },
  { job_url: 'https://x/2', title: 'Frontend Developer', company: 'Kanban Toys', location: 'Toronto, Canada', description: 'React and TypeScript dashboards for a toy store.' },
  { job_url: 'https://x/3', title: 'ML Engineer', company: 'Cohere', location: 'Toronto, Canada', description: 'Train embedding models, vector search, Python.' },
];

let added = 0;
before(async () => {
  const counts = upsertMany(JOBS);
  added = (counts.added ?? 0) + (counts.updated ?? 0);
  await flushEmbedQueue(); // embed-on-insert drained deterministically
});

after(() => { mock.close(); try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* Windows keeps the sqlite file open until exit */ } });

test('setup: seed inserted jobs and embeddings were stored', () => {
  assert.ok(added >= 3, `expected at least 3 upserts, got ${JSON.stringify(added)}`);
  const n = poolDb().prepare('SELECT count(*) AS n FROM job_vecs').get().n;
  assert.ok(n >= 3, `expected >=3 vectors, got ${n}`);
});

test('semantic mode: related query returns the Go job first with a numeric score', async () => {
  const r = await searchPool({ q: 'backend golang canada', days: 7, limit: 20 });
  assert.equal(r.mode, 'semantic');
  assert.ok(r.count > 0);
  assert.equal(r.jobs[0].title, 'Senior Backend Engineer (Golang)');
  assert.ok(r.jobs.every((j) => typeof j.score === 'number' && j.score >= 0 && j.score <= 1));
});

test('semantic ranking: an ML query ranks the ML job above the frontend job', async () => {
  const r = await searchPool({ q: 'train embedding models vector search', days: 7, limit: 20 });
  assert.equal(r.mode, 'semantic');
  const idx = Object.fromEntries(r.jobs.map((j, i) => [j.title, i]));
  assert.ok(idx['ML Engineer'] < idx['Frontend Developer'], `ML job should rank above frontend, got ${JSON.stringify(idx)}`);
});

test('keyword fallback: without a key, mode is keyword and results still come back', async () => {
  delete process.env.FREEINFERENCE_API_KEY;
  try {
    const r = await searchPool({ q: 'golang kubernetes', days: 7, limit: 20 });
    assert.equal(r.mode, 'keyword');
    assert.ok(r.jobs.some((j) => j.title === 'Senior Backend Engineer (Golang)'));
    assert.ok(r.jobs.every((j) => typeof j.score === 'number'));
  } finally {
    process.env.FREEINFERENCE_API_KEY = 'mock-key';
  }
});

test('keyword fallback: vec table outage degrades to keyword, never errors', async () => {
  poolDb().exec('DROP TABLE IF EXISTS job_vecs');
  try {
    const r = await searchPool({ q: 'ml embedding python', days: 7, limit: 20 });
    assert.equal(r.mode, 'keyword');
    assert.ok(r.jobs.some((j) => j.title === 'ML Engineer'));
  } finally {
    // recreate the vec table so later tests are unaffected
    const { getLoadablePath } = await import('sqlite-vec');
    const db = poolDb();
    db.loadExtension(getLoadablePath());
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS job_vecs USING vec0(embedding float[1024])');
  }
});

test('limit is respected', async () => {
  const r = await searchPool({ q: 'engineer', days: 7, limit: 1 });
  assert.equal(r.jobs.length, 1);
});

test('days: 0 window returns nothing (no fresh jobs inside a zero-day window)', async () => {
  const r = await searchPool({ q: 'engineer', days: 0 });
  assert.equal(r.count, 0);
  assert.deepEqual(r.jobs, []);
});

test('empty q never errors', async () => {
  const r = await searchPool({ q: '', days: 7, limit: 5 });
  assert.ok(['semantic', 'keyword'].includes(r.mode));
  assert.equal(typeof r.count, 'number');
});

test('keywordSearch scores partial token matches proportionally', () => {
  const r = keywordSearch({ q: 'golang kubernetes', days: 7, limit: 20 });
  const go = r.find((j) => j.title.includes('Golang'));
  assert.ok(go);
  assert.equal(go.score, 1); // both tokens hit
  const react = r.find((j) => j.title.includes('Frontend'));
  if (react) assert.ok(react.score < 1);
});

test('handleSearchRoute: only /pool/search, clamps limit, returns 200 body', async () => {
  const { handleSearchRoute } = await import('../src/search.mjs');
  assert.equal(handleSearchRoute(new URL('http://localhost/pool/fresh')), null);
  const r = await handleSearchRoute(new URL('http://localhost/pool/search?q=golang&limit=99999'));
  assert.equal(r.code, 200);
  assert.equal(typeof r.body.count, 'number');
  assert.ok(r.body.jobs.length <= 200, 'clamped limit is honored');
  assert.equal(r.body.q, 'golang');
});
