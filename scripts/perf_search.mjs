// Perf evidence for search-path work (issue #70).
// Seeds a TEMP pool db (never the live data/pool.db) with a known number of
// realistic jobs, runs representative search requests through the real src
// modules, and prints per-path wall-clock latency + heapUsed delta as one JSON
// block. This is the measuring stick any future search-path PR attaches as
// before/after evidence (e.g. re-landing #61's reverted fixes).
//
//   node scripts/perf_search.mjs
//   PERF_JOBS=2000 PERF_ITERS=7 node scripts/perf_search.mjs
//
// Offline by default: a local mock embeddings server (same pattern as
// verify_search.mjs) makes the full semantic path run with no API key.
import { performance } from 'node:perf_hooks';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.JOB_POOL_DB = join(mkdtempSync(join(tmpdir(), 'jobpond-perf-')), 'pool.db');

const JOBS = Math.max(10, Number(process.env.PERF_JOBS || 1000));
const ITERS = Math.max(1, Number(process.env.PERF_ITERS || 5));

// --- deterministic mock embeddings server (hash bag-of-words, bge-m3 shape) ---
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
const mock = (await import('node:http')).createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const { input } = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: input.map((t, i) => ({ object: 'embedding', index: i, embedding: vec(t) })) }));
  });
});
await new Promise((r) => mock.listen(0, r));
process.env.FREEINFERENCE_URL = `http://127.0.0.1:${mock.address().port}/v1/embeddings`;
process.env.FREEINFERENCE_API_KEY = 'mock-key';

// --- seed a realistic pool ---
const TITLES = ['Senior Backend Engineer (Golang)', 'Frontend Developer', 'ML Engineer', 'DevOps Engineer', 'Full Stack Developer', 'Data Analyst', 'Site Reliability Engineer', 'Product Engineer'];
const COMPANIES = ['Shopify', 'Kanban Toys', 'Cohere', 'Stripe', 'Remotebase', 'Klasha', 'Paystack', 'Vercel'];
const LOCATIONS = ['Remote, Canada', 'Toronto, Canada', 'Lagos, Nigeria', 'Remote, Germany', 'Berlin, Germany', 'New York, USA'];
const stack = ['Go', 'React', 'TypeScript', 'Postgres', 'gRPC', 'Kubernetes', 'Docker', 'Python', 'vector search', 'Terraform', 'Redis', 'Kafka'];
const job = (i) => ({
  job_url: `https://perf.example/${i}`,
  title: TITLES[i % TITLES.length],
  company: COMPANIES[i % COMPANIES.length],
  location: LOCATIONS[i % LOCATIONS.length],
  source: 'perf-seed',
  description: `Build and scale ${stack[i % stack.length]} services with ${stack[(i + 3) % stack.length]} and ${stack[(i + 7) % stack.length]}. Own delivery end to end, partner with product, and ship weekly. Team distributes across ${LOCATIONS[(i + 2) % LOCATIONS.length]} and other hubs.`,
});

const { upsertMany, freshJobs, poolDb } = await import('../src/store.mjs');
const { searchPool } = await import('../src/search.mjs');

const tSeed = performance.now();
const counts = upsertMany(Array.from({ length: JOBS }, (_, i) => job(i)));
// Vectors are stored out-of-band by the real flush path; seeding perf rows
// should not depend on network timing, so embed + store them directly.
const { embedTexts, flushEmbedQueue } = await import('../src/search.mjs');
await flushEmbedQueue(); // drain the timer queue first (seed rows were queued)
const seedPool = [];
for (let i = 0; i < JOBS; i += 64) {
  const batch = Array.from({ length: Math.min(64, JOBS - i) }, (_, k) => job(i + k));
  const vecs = await embedTexts(batch.map((j) => [j.title, j.company, j.location, j.description].join('\n')));
  const db = poolDb();
  db.exec('BEGIN');
  for (let k = 0; k < batch.length; k++) {
    const row = db.prepare('SELECT rowid AS rid FROM candidates WHERE url = ?').get(batch[k].job_url);
    if (!row) continue;
    db.prepare('DELETE FROM job_vecs WHERE rowid = ?').run(row.rid);
    db.prepare('INSERT INTO job_vecs(rowid, embedding) VALUES (?, ?)').run(BigInt(row.rid), Buffer.from(vecs[k].buffer, vecs[k].byteOffset, vecs[k].byteLength));
  }
  db.exec('COMMIT');
}
const seedMs = Math.round(performance.now() - tSeed);

// --- measurement helpers ---
const heap = () => {
  global.gc?.(); // expose with node --expose-gc for cleaner heap deltas
  return process.memoryUsage().heapUsed;
};
async function measure(label, fn) {
  await fn(); // warm-up (loads extensions, prepares statements, JITs the path)
  const times = [];
  let heapStart = 0;
  let heapEnd = 0;
  for (let i = 0; i < ITERS; i++) {
    heapStart = Math.min(heapStart === 0 ? Infinity : heapStart, heap());
    const t0 = performance.now();
    const out = await fn();
    times.push(performance.now() - t0);
    heapEnd = Math.max(heapEnd, heap());
    if (out && i === 0) samples[label] = out;
  }
  times.sort((a, b) => a - b);
  return {
    median_ms: Math.round(times[Math.floor(times.length / 2)] * 100) / 100,
    min_ms: Math.round(times[0] * 100) / 100,
    max_ms: Math.round(times[times.length - 1] * 100) / 100,
    heap_delta_kb: Math.round((heapEnd - heapStart) / 1024),
  };
}
const samples = {}; // first-iteration result of each path (mode/count sanity)

// --- paths under measurement ---
const paths = {};

// 1. semantic search with fallback available (vec rows present, mock embed server)
paths.semantic_search = await measure('semantic_search', async () => {
  const r = await searchPool({ q: 'golang kubernetes backend', days: 7, limit: 20 });
  return { mode: r.mode, count: r.count };
});

// 2. keyword-only search (no embed key -> guaranteed fallback path)
delete process.env.FREEINFERENCE_API_KEY;
paths.keyword_search = await measure('keyword_search', async () => {
  const r = await searchPool({ q: 'react typescript remote', days: 7, limit: 20 });
  return { mode: r.mode, count: r.count };
});

// 3. /pool/fresh-equivalent: freshJobs fetch (the rank payload's base query)
paths.fresh_fetch = await measure('fresh_fetch', async () => {
  const rows = freshJobs({ days: 7, limit: 200 });
  return { count: rows.length };
});

// restore key so final sanity block reflects the semantic path availability
process.env.FREEINFERENCE_API_KEY = 'mock-key';

// --- evidence block ---
const evidence = {
  ts: new Date().toISOString(),
  node: process.version,
  pool_size: counts.added,
  seed_ms: seedMs,
  iters: ITERS,
  paths,
  samples, // mode/count per path — a reader can check semantic really ran
  note: 'heap_delta_kb is a noisy upper bound on retained growth; run with --expose-gc and compare medians, not single runs.',
};
console.log(JSON.stringify(evidence, null, 2));
mock.close();
