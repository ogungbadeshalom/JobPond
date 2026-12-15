// Job River daemon: hourly full pass + nightly refill-to-floor + /pool/stats API.
//
//   node src/daemon.mjs            # run forever (hourly passes, HTTP on 3115)
//   node src/daemon.mjs --once     # single pass then report, no loop/server
//
// Env:
//   JOB_POOL_DB      sqlite path (default ../data/pool.db)
//   POOL_PORT        /pool/stats HTTP port (default: PORT or 3115)
//   RIVER_HOURS      pass interval (default 1h)
//   RIVER_FLOOR      fresh-job floor for the refill pass (default 500)
//   RIVER_PROFILE    path to profile.json for fit scoring (default ./profile.json)
//   RERANK_URL       optional remote reranker (local scoring otherwise)
//   POOL_MARK_TOKEN  optional. When set, POST /pool/mark requires `Authorization: Bearer <token>` (issue #29)
//   RIVER_BACKFILL   =1: run passes back-to-back (cooldown between) until RIVER_FLOOR, then hourly cadence (issue #73)
//   RIVER_BACKFILL_COOLDOWN_MS  pause between backfill passes (default 30000)
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { runRiver, DEFAULT_SOURCES } from './pipeline.mjs';
import { fetchAllBoards } from './boards.mjs';
import { fetchAllFeeds } from './feeds.mjs';
import { fetchTerm } from './sources/linkedin.mjs'; // LinkedIn guest search (paced, bounded)
import { expandTerms } from './expand.mjs';
import { upsertMany, expireOld, pruneOld, stats, freshJobs, poolDb } from './store.mjs';
import { rankJobs, LOCAL_THRESHOLD } from './rerank.mjs';
import { markJob, readBody, dashStats, dashHtml } from './mark.mjs'; // Issue B: write-back + dashboard
import { runBackfillLoop } from './backfill.mjs'; // Issue #73: backfill mode (append-only)
import { handleSearchRoute } from './search.mjs'; // Issue A: /pool/search (append-only)

const PORT = Number(process.env.POOL_PORT || process.env.PORT || 3115);
const HOURS = Number(process.env.RIVER_HOURS || 1);
const FLOOR = Number(process.env.RIVER_FLOOR || 500);
// Days until an unseen job expires. 0 or negative disables expiry entirely
// (jobs stay fresh until marked via /pool/mark). See README env table (issue #72).
const EXPIRY_DAYS = Number(process.env.RIVER_EXPIRY_DAYS ?? 14);
// Delete rows that have been expired this long (keeps pool.db bounded).
const PRUNE_DAYS = Number(process.env.RIVER_PRUNE_DAYS ?? 30);
const BASE_TERM = process.env.RIVER_TERM || 'software engineer';
const PROFILE_PATH = process.env.RIVER_PROFILE || (existsSync('profile.json') ? 'profile.json' : null);
// Optional bearer auth for the write-back route (issue #29). Unset => no auth, zero-config intact.
const POOL_MARK_TOKEN = process.env.POOL_MARK_TOKEN || '';
// Issue #35: constant-time bearer check — sha256 both sides so buffers are always
// equal length (timingSafeEqual throws on length mismatch), then timingSafeEqual.
const safeBearerEqual = (a, b) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

let profile = null;
if (PROFILE_PATH) {
  try { profile = JSON.parse(readFileSync(PROFILE_PATH, 'utf8')); }
  catch (e) { console.error(`[daemon] profile unreadable: ${e.message} — pool runs unranked-fit`); }
}
console.log(`[daemon] term="${BASE_TERM}" floor=${FLOOR} interval=${HOURS}h profile=${PROFILE_PATH ? 'yes' : 'no'} http=:${PORT}`);

function stamp(label, data) {
  console.log(`[pool] ${label} ${new Date().toISOString()} :: ${JSON.stringify(data).slice(0, 400)}`);
}

/** Board pass: every verified ATS board -> pool. Returns yields. */
async function boardPass() {
  const { jobs, yields, errors } = await fetchAllBoards();
  const counts = upsertMany(jobs);
  const totalRaw = yields.reduce((a, y) => a + y.raw, 0);
  const perSource = {};
  for (const y of yields) {
    const [kind, slug] = y.source.split(':');
    perSource[kind] = (perSource[kind] || 0) + y.raw;
  }
  stamp('boards', { boards_ok: yields.length, boards_error: errors.length, raw: totalRaw, ...counts, per_source: perSource });
  if (errors.length) console.error('[pool] board errors (partial):\n  ' + errors.slice(0, 12).join('\n  '));
  return { raw: totalRaw, yields, errors };
}

/** Term pass: expanded terms across the term sources (freehire + jobseek). */
async function termPass() {
  const terms = expandTerms(BASE_TERM, Number(process.env.RIVER_TERMS || 28));
  let raw = 0;
  const perSource = {};
  const all = [];
  for (const term of terms) {
    const run = await runRiver({ term, limit: 60, sources: DEFAULT_SOURCES, roleFit: false, profile });
    all.push(...run.jobs);
    for (const y of run.yields) {
      perSource[y.source] = (perSource[y.source] || 0) + (y.raw || 0);
      if (y.error) console.error(`[pool] ${y.source} error: ${String(y.error).slice(0, 90)}`);
    }
    raw += run.jobs.length;
  }
  const counts = upsertMany(all);
  stamp('terms', { terms: terms.length, raw, ...counts, per_source: perSource });
  return { raw, terms: terms.length };
}

/** Feed pass: keyless aggregator APIs + RSS (RemoteOK, Jobicy, WorkingNomads, Remotive, WWR). */
async function feedPass() {
  const { jobs, yields, errors } = await fetchAllFeeds();
  const counts = upsertMany(jobs);
  const perSource = {};
  for (const y of yields) perSource[y.source] = (perSource[y.source] || 0) + y.raw;
  stamp('feeds', { feeds_ok: yields.length, raw: jobs.length, ...counts, per_source: perSource });
  if (errors.length) console.error('[pool] feed errors (partial):\n  ' + errors.join('\n  '));
  return { raw: jobs.length, yields, errors };
}

/**
 * LinkedIn pass: guest search API over a bounded term subset. Deliberately
 * separate from the DEFAULT_SOURCES term loop — LinkedIn 429s hard and shares
 * the DC IP with the JobBidder refill pipeline, so this pass is paced
 * (3.5s/page) and term-capped (RIVER_LINKEDIN_TERMS). Disable with
 * RIVER_LINKEDIN=0. Never run this hot in parallel with itself.
 */
async function linkedinPass() {
  if (process.env.RIVER_LINKEDIN === '0') return { raw: 0, termLimit: 0, errors: [] };
  const termLimit = Number(process.env.RIVER_LINKEDIN_TERMS || 8);
  const terms = expandTerms(BASE_TERM, termLimit);
  const jobs = [];
  const errors = [];
  for (const term of terms) {
    try {
      const got = await fetchTerm(term);
      jobs.push(...got);
      // politeness gap BETWEEN terms as well as between pages
      await new Promise((r) => setTimeout(r, 2000 + Math.random() * 1000));
    } catch (e) {
      errors.push(`${term} -> ${String(e?.message || e).slice(0, 80)}`);
    }
  }
  const counts = upsertMany(jobs);
  stamp('linkedin', { terms: terms.length, raw: jobs.length, ...counts });
  if (errors.length) console.error('[pool] linkedin errors (partial):\n  ' + errors.slice(0, 8).join('\n  '));
  return { raw: jobs.length, termLimit, errors };
}

/** Full pass (boards + terms + feeds + linkedin + expire) — what the hourly tick runs. */
export async function fullPass() {
  const t0 = Date.now();
  let boardRes = { raw: 0, errors: [] };
  let termRes = { raw: 0 };
  let feedRes = { raw: 0, errors: [] };
  let linkedinRes = { raw: 0, errors: [] };
  try { boardRes = await boardPass(); } catch (e) { console.error('[pool] board pass failed:', e.message); }
  try { termRes = await termPass(); } catch (e) { console.error('[pool] term pass failed:', e.message); }
  try { feedRes = await feedPass(); } catch (e) { console.error('[pool] feed pass failed:', e.message); }
  try { linkedinRes = await linkedinPass(); } catch (e) { console.error('[pool] linkedin pass failed:', e.message); }
  let expired = 0;
  let pruned = 0;
  try { expired = expireOld({ days: EXPIRY_DAYS }); } catch (e) { console.error('[pool] expire failed:', e.message); }
  try { pruned = pruneOld({ days: PRUNE_DAYS }); } catch (e) { console.error('[pool] prune failed:', e.message); }
  const s = stats();
  stamp('pass done', { raw_boards: boardRes.raw, raw_terms: termRes.raw, raw_feeds: feedRes.raw, raw_linkedin: linkedinRes.raw, expired, pruned, ms: Date.now() - t0, fresh: s.fresh_total, fresh_week: s.fresh_week, added_today: s.added_today });
  return s;
}

/** Refill: if fresh falls under the floor, keep passing (bounded) until it clears. */
async function refillToFloor() {
  for (let i = 0; i < 3; i++) {
    const s = stats();
    if (s.fresh_total >= FLOOR) return s;
    console.log(`[pool] fresh=${s.fresh_total} < floor=${FLOOR} — extra pass ${i + 1}`);
    await fullPass();
  }
  return stats();
}

function makeServer() {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Issue #29: mutating routes no longer advertise CORS to arbitrary origins;
    // GET routes keep the wildcard so the dashboard and consumer agents still work.
    if (req.method !== 'POST') res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    const send = (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };
    try {
      if (url.pathname === '/pool/stats') return send(200, { ...stats(), ts: Date.now(), threshold: LOCAL_THRESHOLD });
      if (url.pathname === '/pool/fresh') {
        const daysParam = url.searchParams.get('days') || process.env.FRESH_DAYS || 7;
        const days = Number(daysParam);
        // Issue #38: sane positive range — 0, negatives and absurd values are 400s
        // (they used to reach node:sqlite and come back as 500s). 0 < days <= 365.
        if (!Number.isFinite(days) || days <= 0 || days > 365) return send(400, { error: `bad request: days must be a number between 1 and 365 (got "${url.searchParams.get('days')}")` });
        // clamp limit like /pool/search; non-numeric limit falls back to the default
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 100)));
        const source = url.searchParams.get('source');
        const rows = freshJobs({ days, limit, source });
        // attach fit score when a profile is configured
        if (profile) {
          const kws = profile;
          const ranked = await rankJobs({ profile, jobs: rows, jobMap: new Map(rows.map((r) => [r.url, r])) });
          const byUrl = new Map(ranked.ranked.map((r) => [r.job.url, r.score]));
          for (const r of rows) r.fit_score = byUrl.get(r.url) ?? null;
          rows.sort((a, b) => (b.fit_score ?? -Infinity) - (a.fit_score ?? -Infinity));
        }
        return send(200, { days, count: rows.length, jobs: rows });
      }
      if (url.pathname === '/pool/mark' && req.method === 'POST') {
        // Issue #29: optional bearer auth — enforced before the body is read.
        if (POOL_MARK_TOKEN && !safeBearerEqual(req.headers.authorization || '', `Bearer ${POOL_MARK_TOKEN}`)) return send(401, { error: 'unauthorized' });
        const b = await readBody(req);
        if (req.readBodyOversized) { send(413, { error: 'payload too large: body must be under 1 MB' }); req.socket.destroy(); return; }
        const r = markJob(b || {});
        return send(r.code, r.body);
      }
      if (url.pathname === '/dash') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(dashHtml()); }
      if (url.pathname === '/dash/stats') return send(200, dashStats());
      if (url.pathname === '/pool/search') { const r = await handleSearchRoute(url); return r ? send(r.code, r.body) : send(404, { error: 'not found' }); } // Issue A (append-only)
      if (url.pathname === '/healthz') return send(200, { ok: true });
      send(404, { error: 'not found' });
    } catch (e) {
      console.error('[pool] 500:', url.pathname, e);
      send(500, { error: 'internal error' });
    }
  });
}

if (process.argv.includes('--once')) {
  console.log('[daemon] --once mode');
  await fullPass();
  console.log(JSON.stringify(stats(), null, 2));
  process.exit(0);
}

const server = makeServer();
server.listen(PORT, () => console.log(`[pool] /pool/stats + /pool/fresh on :${PORT}`));
poolDb(); // ensure schema before first tick

const runTick = async () => {
  try {
    // Contract per header: hourly FULL pass (boards incl. workable/breezy/
    // bamboohr/recruitee, terms, feeds, linkedin, expire, prune), THEN top up
    // to floor if freshness fell short (refillToFloor early-returns when
    // fresh >= FLOOR, so it's a no-op in the normal saturated case).
    await fullPass();
    await refillToFloor();
  } catch (e) { console.error('[pool] tick error:', e.message); }
};
// Issue #73: RIVER_BACKFILL=1 replaces the first refill tick with a backfill loop
// (passes back-to-back with a short cooldown) until fresh >= RIVER_FLOOR; the
// hourly setInterval below then keeps the pool topped as usual. Interruptible:
// SIGINT/SIGTERM handlers below exit between passes, and every pass is
// transactional per insert batch, so the pool stays consistent.
if (process.env.RIVER_BACKFILL === '1') {
  const cooldownMs = Number(process.env.RIVER_BACKFILL_COOLDOWN_MS || 30_000);
  const runBackfill = async () => {
    try { await runBackfillLoop({ pass: fullPass, stats, floor: FLOOR, cooldownMs }); }
    catch (e) { console.error('[pool] backfill error:', e.message); }
  };
  await runBackfill(); // backfill first (immediately), then fall through to the hourly loop
}
else await runTick(); // first pass immediately (default cadence, unchanged)
setInterval(runTick, HOURS * 3600_000);
console.log(`[daemon] hourly loop armed (next pass in ${HOURS}h${process.env.RIVER_BACKFILL === '1' ? ', backfill mode' : ''})`);

process.on('SIGINT', () => { console.log('\n[daemon] bye'); server.close(); process.exit(0); });
process.on('SIGTERM', () => { console.log('\n[daemon] term'); server.close(); process.exit(0); });