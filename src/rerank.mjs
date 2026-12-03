// Fit-rank jobs against a user profile.
//
// Strategy (per the audit): the old default RERANK_URL (http://167.233.41.251:3110)
// is a dead endpoint, and the client silently fell back to unranked. New
// behavior: LOCAL scoring is the always-on default ($0, deterministic, no
// network). If RERANK_URL is explicitly set AND reachable, the remote
// cross-encoder replaces local scoring; any remote failure logs LOUDLY and
// falls back to local — never to unranked.
const LOCAL_THRESHOLD = 0.12; // below this a fresh job is not "profile-relevant"

function asArr(v) { return Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : []; }

function profileKeywords(profile) {
  const fields = [
    asArr(profile?.keywords).join(' '),
    asArr(profile?.skills).join(' '),
    profile?.identity?.headline || '',
    asArr(profile?.experiences?.map?.((e) => `${e.title || ''} ${e.role || ''}`)) || '',
    profile?.summary || '',
  ].join(' ').toLowerCase();
  return new Set(fields.split(/[^a-z0-9+#.-]+/).filter((w) => w.length > 2));
}

function scoreLocal(job, kws) {
  const title = (job.title || '').toLowerCase();
  const loc = (job.location || '').toLowerCase();
  const desc = (job.description || '').toLowerCase();
  let score = 0;
  const TITLE_W = 3, LOC_W = 2, DESC_W = 1;
  for (const kw of kws) {
    if (title.includes(kw)) score += TITLE_W;
    if (loc.includes(kw)) score += LOC_W;
    if (desc.includes(kw)) score += DESC_W;
  }
  // Normalize by keyword count so long keyword lists don't auto-inflate.
  const max = kws.size ? Math.max(1, kws.size * 0.18) : 1;
  return Math.min(1, score / (max * 6));
}

async function remoteRank(payload) {
  const url = process.env.RERANK_URL;
  if (!url) return null;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Number(process.env.RERANK_TIMEOUT_MS || 20_000)),
  }).catch((e) => {
    console.error(`[rerank] RERANK_URL=${url} UNREACHABLE (${String(e?.message || e).slice(0, 120)}) — using LOCAL scoring.`);
    return null;
  });
  if (!res) return null;
  if (!res.ok) {
    console.error(`[rerank] RERANK_URL HTTP ${res.status} — using LOCAL scoring.`);
    return null;
  }
  const js = await res.json().catch(() => null);
  if (!js?.ranked) {
    console.error('[rerank] RERANK_URL returned no ranked[] — using LOCAL scoring.');
    return null;
  }
  return js.ranked;
}

export async function rankJobs({ profile, jobs, jobMap }) {
  if (!jobs || !jobs.length) return { ok: false, ranked: [] };
  const kws = profileKeywords(profile);
  const local = jobs.map((j) => ({ job: j, score: scoreLocal(j, kws), local: true }));

  let ranked = local;
  let remoteUsed = false;
  // Issue #61: build the remote payload only when RERANK_URL is actually set —
  // with remote ranking off this payload (profile + every full description,
  // JSON-stringified) was pure wasted work on every /pool/fresh.
  if (process.env.RERANK_URL && profile && kws.size > 1) {
    const payload = {
      profile,
      jobs: jobs.map((j) => ({
        id: j.job_url || j._id,
        title: j.title || '',
        company: j.company || '',
        desc: j.description || '',
      })),
    };
    const remote = await remoteRank(payload);
    if (remote) {
      remoteUsed = true;
      const byId = new Map(remote.map((r) => [String(r.id), Number(r.score) || 0]));
      ranked = jobs.map((j) => ({ job: j, score: byId.get(String(j.job_url)) ?? 0, local: false }));
    } else if (process.env.RERANK_URL) {
      console.error('[rerank] remote failed — LOCAL scoring active for this pass.');
    }
  }

  ranked.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
  // Issue #61: no per-request console.log here — the daemon pass owns logging.
  return {
    ok: true,
    ranked,
    remoteUsed,
    localThreshold: LOCAL_THRESHOLD,
    label: remoteUsed ? 'remote' : 'local',
    relevant: ranked.filter((r) => r.score >= LOCAL_THRESHOLD).length,
  };
}

export { LOCAL_THRESHOLD };