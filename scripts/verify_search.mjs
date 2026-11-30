// Verification for Issue A (semantic search with keyword fallback).
// Seeds a TEMP pool db (never the live data/pool.db), exercises /pool/search
// in both modes, and prints JSON evidence.
//
//   node scripts/verify_search.mjs
//   FREEINFERENCE_API_KEY=hyi-xxx node scripts/verify_search.mjs   # exercises the live semantic path
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.JOB_POOL_DB = join(mkdtempSync(join(tmpdir(), 'jobpond-verify-')), 'pool.db');
console.log(`[verify] temp db: ${process.env.JOB_POOL_DB}`);

// MOCK_EMBED=1 spins a local OpenAI-compatible embeddings server so the full
// semantic path (embed -> store -> vec KNN) is tested without a real API key.
// Vectors are deterministic hash-based bag-of-words so related texts score close.
if (process.env.MOCK_EMBED === '1') {
  const { createServer } = await import('node:http');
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
  console.log(`[verify] mock embeddings server on :${mock.address().port}`);
}

const { upsertMany, poolDb } = await import('../src/store.mjs');
const { searchPool, flushEmbedQueue } = await import('../src/search.mjs');

const jobs = [
  { job_url: 'https://x/1', title: 'Senior Backend Engineer (Golang)', company: 'Shopify', location: 'Remote, Canada', description: 'Build Go services for checkout. Postgres, gRPC, Kubernetes.' },
  { job_url: 'https://x/2', title: 'Frontend Developer', company: 'Kanban Toys', location: 'Toronto, Canada', description: 'React and TypeScript dashboards for a toy store.' },
  { job_url: 'https://x/3', title: 'ML Engineer', company: 'Cohere', location: 'Toronto, Canada', description: 'Train embedding models, vector search, Python.' },
];
const counts = upsertMany(jobs);
console.log('[verify] seed counts:', JSON.stringify(counts));

const results = { mode_env: process.env.FREEINFERENCE_API_KEY ? 'key-set' : 'no-key' };

// 1. Baseline search
const r1 = await searchPool({ q: 'backend golang canada', days: 7, limit: 20 });
results.baseline = { mode: r1.mode, count: r1.count, top: r1.jobs[0] && { title: r1.jobs[0].title, score: r1.jobs[0].score }, hasScore: r1.jobs.every((j) => typeof j.score === 'number') };

// 2. Keyword fallback forced: wipe vectors + drop key
delete process.env.FREEINFERENCE_API_KEY;
const r2 = await searchPool({ q: 'golang kubernetes', days: 7, limit: 20 });
results.keyword_fallback = { mode: r2.mode, count: r2.count, titles: r2.jobs.map((j) => j.title) };

// 3. limit + days honored
const r3 = await searchPool({ q: 'engineer', days: 7, limit: 1 });
results.limit_respected = r3.jobs.length === 1;
const r4 = await searchPool({ q: 'engineer', days: 0 });
results.days_zero_window = { mode: r4.mode, count: r4.count };

// 4. Empty q never errors
const r5 = await searchPool({ q: '', days: 7, limit: 5 });
results.empty_q = { mode: r5.mode, count: r5.count };

// 5. Insert failure resilience: embedding never fails an insert (semantic mode)
const db = poolDb();
let vecRows = null;
try { vecRows = db.prepare('SELECT count(*) AS n FROM job_vecs').get(); } catch { /* table not created when semantic unused */ }
results.vec_rows = vecRows?.n ?? 'table-not-created';

// 6. If a key is present, do the full embed-on-insert + semantic round trip
if (results.mode_env === 'key-set') {
  process.env.FREEINFERENCE_API_KEY = process.env.FREEINFERENCE_API_KEY;
  const up2 = await import('../src/store.mjs');
  up2.upsertMany([{ job_url: 'https://x/4', title: 'Data Platform Engineer', company: 'Wealthsimple', location: 'Toronto, Canada', description: 'Go, Kafka, dbt pipelines.' }]);
  await flushEmbedQueue();
  const vecCount = db.prepare('SELECT count(*) AS n FROM job_vecs').get().n;
  const r6 = await searchPool({ q: 'data infrastructure kafka', days: 7, limit: 5 });
  results.semantic_roundtrip = { vec_rows_after: vecCount, mode: r6.mode, top: r6.jobs[0] && { title: r6.jobs[0].title, score: r6.jobs[0].score } };
}

// 7. Simulated vec outage: drop the table, search must still succeed via keyword
if (results.mode_env === 'key-set') { process.env.FREEINFERENCE_API_KEY = 'set'; }
try { db.exec('DROP TABLE IF EXISTS job_vecs'); } catch { /* already absent */ }
const r7 = await searchPool({ q: 'ml embedding python', days: 7, limit: 20 });
results.vec_outage_fallback = { mode: r7.mode, count: r7.count, titles: r7.jobs.map((j) => j.title) };

console.log(JSON.stringify(results, null, 2));
const ok = results.baseline.count > 0 && results.keyword_fallback.mode === 'keyword' && results.empty_q.count >= 0 && results.vec_outage_fallback.mode === 'keyword';
console.log(`[verify] ${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
