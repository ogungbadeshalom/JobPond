// Self-check: hit both live sources, dedupe, and (if reranker reachable) rank.
// Failures here mean the public surfaces changed. Run: npm run smoke
import { runRiver } from '../src/pipeline.mjs';
import { readFileSync, existsSync } from 'node:fs';

const profile = existsSync('profile.json') ? JSON.parse(readFileSync('profile.json', 'utf8')) : null;

const { top, counts, yields, rankError } = await runRiver({ term: 'software engineer', limit: 8, profile });

let violations = 0;
for (const j of top) {
  for (const f of ['job_url', 'title', 'company']) {
    if (!j[f]) { console.error(`  VIOLATION: missing ${f} on ${JSON.stringify(j).slice(0,80)}`); violations++; }
  }
}
console.log('[yields]');
yields.forEach((y) => console.log(`  ${y.source}: raw=${y.raw} fresh=${y.inserted}${y.error ? ' err=' + y.error : ''}`));
console.log(`[result] total=${counts.total} top=${top.length} rankError=${rankError || 'none'} schemaViolations=${violations}`);
for (const j of top.slice(0, 6)) {
  const s = j.fit_score != null ? ` fit=${j.fit_score >= 0 ? '+' : ''}${j.fit_score.toFixed(3)}` : '';
  console.log(`  - [${j.site}]${s} ${j.title} — ${j.company} @ ${j.location || '?'}`);
}
if (violations) { console.error('[SMOKE] FAIL — schema violations'); process.exit(1); }
console.log('[SMOKE] OK');