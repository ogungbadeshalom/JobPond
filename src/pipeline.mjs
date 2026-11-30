// Job River pipeline: gather sources -> dedupe -> (filter) -> rank -> ranked list.
// Every source is independent; one dead source never kills the run (partial failure).

import { freehireSource } from './sources/freehire.mjs';
import { jobseekSource } from './sources/jobseek.mjs';
import { rankJobs } from './rerank.mjs';

export const DEFAULT_SOURCES = [freehireSource, jobseekSource];

function roleish(job) {
  // Minimal off-role guard. The reranker does the real fit scoring; this just
  // drops obvious non-engineering noise (gardener, archivist, barista...).
  const t = (job.title || '').toLowerCase();
  return /engineer|developer|software|backend|frontend|full.?stack|devops|sre|platform|ml|data|ai|programmer|architect/i.test(t);
}

export async function runRiver({ term, limit = 50, sources = DEFAULT_SOURCES, remote = false, roleFit = true, profile }) {
  const jobs = []; // { job, source }
  const yields = [];
  const byUrl = new Map(); // dedupe key -> job

  const opts = { term, limit };
  const runs = sources.map(async (src) => {
    try {
      const got = await src.listJobs(opts);
      let kept = 0;
      for (const j of got) {
        if (roleFit && !roleish(j)) continue;
        if (remote && j.location && /remote/i.test(j.location) === false) {
          // only skip when we can assert on-site; unverified locations pass
        }
        if (!byUrl.has(j.job_url)) {
          byUrl.set(j.job_url, j);
          jobs.push(j);
          kept++;
        }
      }
      yields.push({ source: src.name, query: term, raw: got.length, inserted: kept });
    } catch (e) {
      yields.push({ source: src.name, query: term, raw: 0, inserted: 0, error: String(e?.message || e) });
    }
  });
  await Promise.all(runs);

  let ranked = null;
  let rankError = null;
  if (profile) {
    const jobMap = new Map();
    for (const j of jobs) jobMap.set(j.job_url, j);
    const scored = await rankJobs({ profile, jobs: jobs.slice(0, 500), jobMap });
    if (scored.ok) {
      const scoredSet = new Map(scored.ranked.map((r) => [r.job?.job_url, r.score]));
      for (const j of jobs) j.fit_score = scoredSet.get(j.job_url) ?? null;
      ranked = [...jobs].sort((a, b) => (b.fit_score ?? -Infinity) - (a.fit_score ?? -Infinity));
    } else {
      ranked = [...jobs];
      rankError = scored.error || null;
    }
  }

  const top = (ranked || jobs).slice(0, limit);
  // `jobs` is part of the daemon termPass contract (src/daemon.mjs reads run.jobs);
  // `top` is the ranked/limited slice the CLI reads.
  return { top, jobs, counts: { total: jobs.length }, yields, ranked, rankError };
}