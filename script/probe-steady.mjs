// Live-probe steady-brands candidates against board APIs; emit slugs with >=1 job.
// Follows JobPond's rule: only boards that returned >=1 job are added — never guessed.
import { readFileSync, writeFileSync } from 'node:fs';

// parse CSV properly (quoted fields may contain commas)
function parseCsvLine(l) {
  const out = []; let cur = ''; let inQ = false;
  for (const ch of l) {
    if (ch === '"') inQ = !inQ;
    else if (ch === ',' && !inQ) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

const rows = readFileSync('/tmp/steady-candidates.csv', 'utf8').trim().split('\n').slice(1)
  .map((l) => {
    const p = parseCsvLine(l);
    return { provider: p[0], board: p[1], company: p[2] || '' };
  });
console.log('candidates:', rows.length);

const CONCURRENCY = 12;
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120' };

async function check(r) {
  try {
    let url, arr = [];
    if (r.provider === 'greenhouse') {
      url = `https://boards-api.greenhouse.io/v1/boards/${r.board}/jobs`;
    } else if (r.provider === 'ashby') {
      url = `https://api.ashbyhq.com/posting-api/job-board/${r.board}?includeCompensation=true`;
    } else if (r.provider === 'lever') {
      url = `https://api.lever.co/v0/postings/${r.board}?mode=json`;
    } else return null;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(12000) });
    if (res.status !== 200) return null;
    const j = await res.json();
    if (r.provider === 'greenhouse') arr = j.jobs || [];
    else if (r.provider === 'ashby') arr = (j.jobs || []).filter((x) => x.isListed !== false);
    else if (r.provider === 'lever') arr = Array.isArray(j) ? j : [];
    return { ...r, count: arr.length, first: arr[0]?.title || '' };
  } catch {
    return null;
  }
}

const results = [];
const queue = [...rows];
async function worker() {
  while (queue.length) {
    const r = queue.shift();
    const out = await check(r);
    if (out && out.count > 0) results.push(out);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

writeFileSync('/tmp/steady-verified.json', JSON.stringify(results, null, 1));
console.log('VERIFIED boards with jobs:', results.length);
const byProv = {};
for (const r of results) byProv[r.provider] = (byProv[r.provider] || 0) + 1;
console.log('by provider:', JSON.stringify(byProv));
const totalJobs = results.reduce((s, r) => s + r.count, 0);
console.log('total listed jobs fetched:', totalJobs);
for (const r of results.slice(0, 8)) console.log(`  ${r.provider.padEnd(10)} ${r.board.padEnd(28)} ${String(r.count).padStart(4)} | ${(r.first || '').slice(0, 45)}`);