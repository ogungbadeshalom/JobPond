#!/usr/bin/env node
// Dataset ingest loader: read trimmed per-ATS CSVs (from the jobpond-data
// GitHub release) and upsert them into JobPond's pool via src/store.mjs.
//
// Usage: node script/load-dataset.mjs <dir-with-csv.gz-files> [--limit N]
// Streams row-by-row (readline), batches upserts (never loads all in memory).
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { upsertMany } from '../src/store.mjs';

const dir = process.argv[2];
const limit = (() => {
  const i = process.argv.indexOf('--limit');
  return i > -1 ? Number(process.argv[i + 1]) : Infinity;
})();

if (!dir) {
  console.error('usage: node script/load-dataset.mjs <dir> [--limit N]');
  process.exit(1);
}

const files = (await readdir(dir)).filter((f) => f.endsWith('.csv.gz'));
if (!files.length) {
  console.error('no .csv.gz files in', dir);
  process.exit(1);
}

let totalAdded = 0;
let totalSeen = 0;
for (const f of files) {
  const ats = path.basename(f, '.csv.gz');
  const rl = createInterface({
    input: createReadStream(path.join(dir, f)).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  let headers = null;
  const batch = [];
  let added = 0;
  let seen = 0;
  let n = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (!headers) {
      headers = line.split(',');
      continue;
    }
    // naive split respecting quotes (descriptions contain commas)
    const cells = [];
    let cur = '';
    let inQ = false;
    for (const ch of line) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    const o = Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? '']));
    const job = {
      title: o.title || '',
      company: o.company || '',
      location: o.location || o.locations || '',
      job_url: o.url || o.apply_url || '',
      description: (o.description || '').slice(0, 40000),
      source: `stapply:${ats}`,
    };
    if (!job.title && !job.job_url) continue;
    batch.push(job);
    n++;
    if (batch.length >= 500) {
      const r = upsertMany(batch);
      added += r.added;
      seen += r.seen;
      batch.length = 0;
    }
    if (n >= limit) break;
  }
  if (batch.length) {
    const r = upsertMany(batch);
    added += r.added;
    seen += r.seen;
  }
  console.log(`[dataset] ${ats}: +${added} added, ${seen} already-seen`);
  totalAdded += added;
  totalSeen += seen;
  if (n >= limit) break;
}

console.log(`[dataset] TOTAL: +${totalAdded} added, ${totalSeen} seen`);