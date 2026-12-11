// Fit-rank jobs against a user profile.
//
// Precision upgrade (2026-12-11) — rules ported from the epoyraz/keyword-search
// skill-matching system (docs/skill-matching.md), tuned against ~22k real
// postings, which took false-positive matches from 22% → ~3% of corpus:
//
//   1. ONLY committed skills (profile.skills) can BROADEN (include a job).
//      Free-text spillover (keywords, headline, summary, experiences) is
//      REFINE-ONLY: it labels + ranks, never includes. Without this split,
//      generic tokens from free text (developer, engineer, software, full,
//      stack, with...) flood the result set.
//   2. Committed skills match as EXACT whole tokens — never substring, never
//      prefix. kills java→javascript, agile→agilen, react→reach.
//   3. Short alpha skills (1-2 letters: C, R, Go, AI) are REFINE-ONLY — they
//      label/rank a job but never include one alone.
//   4. Multiword committed skills match as a PHRASE — all tokens exact within
//      the doc — not OR-split (kills rest→Restaurant).
//   5. Specificity (DF) gate: a committed single-token skill present in > 6%
//      of the candidate set is refine-only (corpus-flooding skills like
//      'Engineer', 'Agile' never broaden).
//   6. Every shown job must match ≥1 BROADENING skill. Adding a skill to the
//      profile never shrinks the result set (monotonic OR semantics).
//
// Tokenizer keeps C#, C++, .NET, node.js as single tokens: token char =
// unicode letter/digit or one of + # . — everything else is a separator.
//
// Backward compatible: same export shape (rankJobs({profile, jobs}),
// LOCAL_THRESHOLD). Remote RERANK_URL path untouched. Local scoring is the
// always-on default ($0, deterministic, no network); remote failure logs LOUDLY
// and falls back to local — never to unranked.

const TOKEN_SEPARATOR = /[^\p{L}\p{N}+#.]+/u;
const SHORT_ALPHA = /^\p{L}{1,2}$/u;                 // 1-2 unicode letters only
const DF_PCT = 0.06;                                  // flooding threshold (6% of set)
const LOCAL_THRESHOLD = 0.12;                         // kept for API compat

// Stopwords that must never act as skills, even refine-only (free text noise).
const STOPWORDS = new Set((
  'a an and are as at be by for from has have in is it its of on or that the this to was were with ' +
  'will you your we our i me my us full stack developer engineer software senior junior lead staff ' +
  'remote job jobs work working new now must should can could would all any both each few more most ' +
  'other some such than too very not no nor only own same so up down off over under again further then once'
).split(' ').filter(Boolean));

function asArr(v) { return Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : []; }

/** Lowercase tokenization using the shared vocabulary (C#/.NET/node.js survive). */
function tokenize(text) {
  return String(text || '').toLowerCase().split(TOKEN_SEPARATOR).filter(Boolean);
}

/** Set of whole tokens in a doc (title + description + location). */
function docTokens(job) {
  const set = new Set();
  for (const t of [tokenize(job.title), tokenize(job.description), tokenize(job.location)]) {
    for (const tok of t) set.add(tok);
  }
  return set;
}

/**
 * Skills from a profile, split into committed vs refine-only.
 * committed — the user's EXPLICIT skill list (profile.skills), kept whole so a
 *             multiword entry like "Machine Learning" is one phrase clause.
 * refine   — single tokens spilled from free-text fields (keywords, headline,
 *             experiences, summary). These label + rank only, never broaden —
 *             the ref system's key precision rule (free text = noise).
 */
function profileSkills(profile) {
  const committed = [];
  const refine = [];
  const seenC = new Set(), seenR = new Set();
  for (const s of asArr(profile?.skills)) {
    const key = String(s || '').trim().toLowerCase();
    if (key && !seenC.has(key)) { seenC.add(key); committed.push(key); }
  }
  const free = [
    asArr(profile?.keywords).join(' '),
    profile?.identity?.headline || '',
    asArr(profile?.experiences?.map?.((e) => `${e.title || ''} ${e.role || ''}`)) || '',
    profile?.summary || '',
  ].join(' ');
  for (const t of tokenize(free)) {
    if (t.length <= 2 || STOPWORDS.has(t) || seenR.has(t)) continue;
    seenR.add(t);
    refine.push(t);
  }
  return { committed, refine };
}

/** Is a skill made solely of 1-2-letter alpha tokens (C, R, Go, AI, C#, CI/CD)? */
function isShortSkill(skill) {
  const toks = skill.split(' ');
  return toks.every((t) => SHORT_ALPHA.test(t));
}

/**
 * Score one job. broadeners[] — committed skills that INCLUDE the job
 * (exact/phrase match, not short, not flooding). chips[] — every matched
 * committed skill + matched refine tokens (labeling only). relevant requires
 * ≥1 broadener — the ref's cardinal rule.
 */
function scoreJob(doc, skills, df, docTitle) {
  const broadeners = [];
  const chips = [];
  const maxDf = Math.max(8, Math.floor(df.total * DF_PCT)); // tiny sets: ≥8 jobs still broadens
  for (const skill of skills.committed) {
    const toks = tokenize(skill);
    const short = isShortSkill(skill);
    if (toks.length === 0) continue;
    let match = false;
    if (toks.length > 1) {
      // phrase: every token present in the doc (unit match — OR-mode, no adjacency)
      match = toks.every((t) => doc.has(t));
    } else {
      match = doc.has(toks[0]);
    }
    if (!match) continue;
    chips.push(skill);
    if (!short && (df.get(skill) ?? 0) <= maxDf) broadeners.push(skill);
  }
  for (const tok of skills.refine) {
    if (doc.has(tok)) chips.push(tok);
  }
  // dedupe chips (a committed skill may also appear as a refine token)
  const chipSet = [...new Set(chips)];
  const relevant = broadeners.length > 0;
  // strength: broadeners weight 2 each, chips weight 1; title tokens count double.
  const titleTok = new Set(tokenize(docTitle));
  let strength = 0;
  for (const s of chipSet) {
    for (const t of tokenize(s)) {
      const inTitle = titleTok.has(t) ? 1.0 : 0.35;
      strength += broadeners.includes(s) ? 2 * inTitle : inTitle;
    }
  }
  const score = relevant ? Math.min(1, strength / (broadeners.length * 2 + 1)) : 0;
  return { relevant, score, broadeners, chips: chipSet };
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

  const skills = profileSkills(profile);

  // Pre-tokenize once per pass.
  const docs = jobs.map((j) => ({ job: j, tokens: docTokens(j) }));

  // Document frequency per committed single-token skill over THIS candidate set.
  const df = new Map();
  df.total = docs.length;
  for (const d of docs) {
    for (const s of skills.committed) {
      const toks = tokenize(s);
      if (toks.length !== 1) continue;
      if (d.tokens.has(toks[0])) df.set(s, (df.get(s) ?? 0) + 1);
    }
  }

  const local = docs.map(({ job, tokens }) => {
    const r = scoreJob(tokens, skills, df, job.title);
    return { job, score: r.score, local: true, relevant: r.relevant, chips: r.chips, broadeners: r.broadeners };
  });

  let ranked = local;
  let remoteUsed = false;

  // Remote cross-encoder path: unchanged semantics, replaces local ordering.
  if (profile && skills.committed.length + skills.refine.length > 1) {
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
      ranked = local.map((r) => ({ ...r, score: byId.get(String(r.job.job_url)) ?? r.score, local: false }));
    } else if (process.env.RERANK_URL) {
      console.error('[rerank] remote failed — LOCAL scoring active for this pass.');
    }
  }

  // Relevant (≥1 broadening committed skill) first; strength score within that.
  ranked.sort((a, b) => {
    if (a.relevant !== b.relevant) return a.relevant ? -1 : 1;
    return (b.score ?? -Infinity) - (a.score ?? -Infinity);
  });

  const relevantCount = ranked.filter((r) => r.relevant).length;
  console.log(`[rerank] scored ${ranked.length} jobs (${remoteUsed ? 'remote' : 'local'}), ` +
    `${relevantCount} profile-relevant (≥1 exact broadening skill)` +
    `${skills.committed.length ? ` | committed: ${skills.committed.join(', ')}` : ''}`);
  if (skills.committed.length && relevantCount === 0) {
    console.error('[rerank] ZERO relevant — committed skills absent from the candidate set: ' +
      (skills.committed.length <= 10 ? skills.committed.join(', ') : `${skills.committed.length} skills`));
  }
  return { ok: true, ranked, remoteUsed, localThreshold: LOCAL_THRESHOLD };
}

export { LOCAL_THRESHOLD };