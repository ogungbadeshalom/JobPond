// Issue #61 regression tests: three verified hot-path problems in search/rank.
// 1. searchPool() must not await flushEmbedQueue() before answering.
// 2. The semantic path must bound the fresh-window SELECT (LIMIT), not materialize
//    every full description per query.
// 3. rankJobs must not log a console.log line per request when RERANK_URL is unset.
// Run: node --test test/issue61.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';

const dbDir = mkdtempSync(join(tmpdir(), 'jobpond-issue61-'));
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');

// Deterministic mock embeddings server (same scheme as test/search.test.mjs).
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
process.env.EMBED_FLUSH_MS = '60000'; // nothing drains on a timer during these tests

const { poolDb, upsertMany } = await import('../src/store.mjs');
const { searchPool, flushEmbedQueue, queueEmbed } = await import('../src/search.mjs');

before(async () => {
  upsertMany([
    { job_url: 'https://x/61a', title: 'Backend Golang Engineer', company: 'Acme', location: 'Remote', description: 'Go services, Postgres, gRPC.' },
    { job_url: 'https://x/61b', title: 'Frontend Developer', company: 'Beta', location: 'Toronto', description: 'React dashboards.' },
  ]);
  await flushEmbedQueue(); // seed vectors for the two seeded jobs
});

after(() => {
  mock.close();
  try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* Windows keeps the sqlite file open until exit */ }
});

const vecCount = () => poolDb().prepare('SELECT count(*) AS n FROM job_vecs').get().n;

test('issue61-1: searchPool answers without draining the embed queue', async () => {
  // Simulate a fresh hourly pass that just queued hundreds of candidates.
  const before = vecCount();
  // Seed the row first so a flush would actually embed it (flush skips URLs
  // missing from candidates — we're asserting search doesn't trigger that flush).
  upsertMany([{ job_url: 'https://x/61-queued', title: 'Queued Job', company: 'C', location: 'L', description: 'pending embed' }]);
  queueEmbed({ url: 'https://x/61-queued', title: 'Queued Job', company: 'C', location: 'L', description: 'pending embed' });
  try {
    const t0 = Date.now();
    const r = await searchPool({ q: 'golang', days: 7, limit: 5 });
    const elapsed = Date.now() - t0;
    assert.equal(r.mode, 'semantic', 'should answer from existing embeddings');
    // The queued candidate must NOT have been embedded by the search call —
    // the queue drains on its FLUSH_MS timer, not on the request path.
    assert.equal(vecCount(), before, 'searchPool must not flush the embed queue');
    assert.ok(elapsed < 2000, `search took ${elapsed}ms — it blocked on the embed queue`);
  } finally {
    await flushEmbedQueue(); // cleanup so other tests / teardown are unaffected
  }
});

test('issue61-2: semantic path never materializes the unbounded fresh window', () => {
  // Behavioral seam used elsewhere in this repo (dashboard tests): assert on the
  // shipped source. Every candidates SELECT in searchPool must be bound to a
  // single rowid (per-KNN-hit fetch) — no window-wide scan that copies all
  // descriptions per query.
  const src = readFileSync(new URL('../src/search.mjs', import.meta.url), 'utf8');
  const semanticBlock = src.slice(src.indexOf('export async function searchPool'), src.indexOf('handleSearchRoute'));
  const selects = semanticBlock.match(/SELECT[^`]*FROM candidates[^`]*`/g) || [];
  assert.ok(selects.length > 0, 'semantic SELECT over candidates not found');
  for (const sel of selects) {
    assert.match(sel, /rowid = \?/, `unbounded candidate SELECT in the semantic path: ${sel.slice(0, 80)}`);
  }
});

test('issue61-3: rankJobs does not console.log per request when RERANK_URL is unset', async () => {
  delete process.env.RERANK_URL;
  const { rankJobs } = await import('../src/rerank.mjs');
  const orig = console.log;
  let lines = 0;
  console.log = () => { lines++; };
  try {
    const jobs = [{ job_url: 'https://x/61a', title: 'Backend Golang Engineer', company: 'Acme', location: 'Remote', description: 'Go services.' }];
    const r = await rankJobs({ profile: { keywords: ['golang', 'postgres'], summary: 'backend engineer' }, jobs, jobMap: new Map() });
    assert.equal(r.ok, true);
    assert.equal(r.remoteUsed, false);
    assert.equal(lines, 0, `rankJobs wrote ${lines} console.log lines per request — logging belongs in the daemon pass, not the request path`);
  } finally {
    console.log = orig;
  }
});
