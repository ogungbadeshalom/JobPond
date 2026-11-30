// Reranker client — ApplyOS People2JobRanker cross-encoder service.
// POST {profile, jobs[{id,title,...}]} -> {ranked:[{id,title,score}]} sorted desc.
// The service renders job text server-side (never title-only). URL via
// RERANK_URL env (default to the deployed VPS service).
//
// If the reranker is unreachable, callers fall back to no ranking (rankScore
// = null) rather than failing the whole search — ranking is a lift, not a gate.

const RERANK_URL = process.env.RERANK_URL || 'http://167.233.41.251:3110/api/applyos/rerank';

export async function rankJobs({ profile, jobs, jobMap }) {
  if (!profile || !jobs || !jobs.length) return { ok: false, ranked: [] };
  const payload = {
    profile,
    jobs: jobs.map((j) => ({
      id: j._id ?? j.job_url,
      title: j.title ?? '',
      company: j.company ?? '',
      city: j._city,
      state: j._state,
      country: j._country,
      is_remote: Boolean(j._remote),
      is_internship: /intern/i.test(j.title || ''),
      desc: j.description ?? '',
      pay_range_lower: null,
      pay_range_upper: null,
      ai_salary: null,
      expected_experience_years: null,
    })),
  };
  let res;
  try {
    res = await fetch(RERANK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    return { ok: false, error: String(e?.message || e), ranked: [] };
  }
  if (!res.ok) return { ok: false, error: `rerank HTTP ${res.status}`, ranked: [] };
  const js = await res.json();
  const ranked = js?.ranked ?? [];
  // map service id -> job
  return {
    ok: true,
    ranked: ranked.map((r) => ({ job: jobMap.get(String(r.id)) ?? jobMap.get(r.id), score: r.score ?? 0 })),
  };
}