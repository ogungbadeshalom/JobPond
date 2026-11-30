#!/usr/bin/env node
// ApplyOS Job River CLI.
//
//   node index.mjs "software engineer"            # search all sources
//   node index.mjs "backend engineer" --limit 30
//   node index.mjs "ml engineer" --remote         # remote-when-verifiable
//   node index.mjs "devops" --profile ~/profile.json
//   node index.mjs "swe" --no-rank --json         # skip reranker, JSON out
//
// Profile (optional, enables fit-ranking): a JSON object matching the reranker
// schema ({ identity, skills, experiences[], ... }). If --profile/path isn't
// given and ./profile.json exists it is used. Reranker URL via RERANK_URL.

import { runRiver, DEFAULT_SOURCES } from './src/pipeline.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
function opt(name) {
  const i = argv.findIndex((a) => a === name);
  return i >= 0 ? (argv[i + 1] ?? '') : null;
}
const term = argv.find((a) => !a.startsWith('-')) || 'software engineer';
const limit = Number(opt('--limit') || '50');
const remote = argv.includes('--remote');
const noRank = argv.includes('--no-rank');
const asJson = argv.includes('--json');
const profilePath = opt('--profile') || (existsSync('profile.json') ? 'profile.json' : null);

let profile = null;
if (!noRank) {
  if (profilePath) {
    try {
      profile = JSON.parse(readFileSync(profilePath, 'utf8'));
    } catch (e) {
      console.error(`[profile] could not read ${profilePath}: ${e.message}`);
    }
  } else {
    console.error('[profile] no profile.json found — running WITHOUT fit-ranking (add --profile <path> to rank).');
  }
}

const head = `Job River — term="${term}" limit=${limit} sources=${DEFAULT_SOURCES.map((s) => s.name).join(',')} rank=${profile ? 'on' : 'off'}`;
(asJson ? process.stderr : process.stdout).write(head + '\n');

const { top, counts, yields, rankError } = await runRiver({ term, limit, remote, profile });

if (asJson) {
  console.log(JSON.stringify({ term, limit, counts, yields, rankError, jobs: top }, null, 2));
  process.exit(0);
}

for (const y of yields) {
  const err = y.error ? ` ERROR: ${y.error}` : '';
  console.log(`  [${y.source}] raw=${y.raw} fresh=${y.inserted}${err}`);
}
console.log(`\nTop ${top.length} of ${counts.total}${rankError ? ` (rank fallback: ${rankError})` : ''}:\n`);
top.forEach((j, i) => {
  const score = j.fit_score != null ? `   fit=${j.fit_score >= 0 ? '+' : ''}${j.fit_score.toFixed(3)}` : '';
  const rem = j.location ? ` @ ${j.location}` : '';
  console.log(`${String(i + 1).padStart(2)}. [${j.site}/${j.board}]${score} ${j.title} — ${j.company}${rem}`);
  console.log(`     ${j.job_url}`);
});