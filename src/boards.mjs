// ATS board sources (public board APIs, $0/keyless).
// Slug lists were LIVE-VERIFIED (script/scripts/probe_slugs*.mjs) — only boards
// that returned >=1 job are listed. Expand by re-running the probe with new
// candidates, never by guessing.
import { readFileSync } from 'node:fs';

const VERIFIED = JSON.parse(readFileSync(new URL('../data/verified_slugs.json', import.meta.url), 'utf8'));

const PER_BOARD_CAP = 250;     // detail cap per board (raw list is cheap, detail is not)
const PAUSE_MS = 120;          // politeness pause between board requests
const CONCURRENCY = 8;         // parallel boards per wave

function norm(j) {
  return {
    title: (j.title || '').trim(),
    company: (j.company || '').trim(),
    location: (j.location || '').trim(),
    job_url: (j.job_url || '').trim(),
    description: (j.description || '').slice(0, 40000),
    source: j.source,
  };
}

async function fetchJSON(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeout || 15000);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function greenhouse(slug, cap = PER_BOARD_CAP) {
  const js = await fetchJSON(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`);
  return (js.jobs || []).slice(0, cap).map((j) =>
    norm({
      title: j.title,
      company: j.company_name || slug,
      location: j.location?.name || '',
      job_url: j.absolute_url || `https://boards.greenhouse.io/${slug}/jobs/${j.id}`,
      description: stripHtml(j.content || ''),
      source: `greenhouse:${slug}`,
    })
  );
}

async function ashby(slug, cap = PER_BOARD_CAP) {
  const js = await fetchJSON(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, { timeout: 20000 });
  return (js.jobs || []).slice(0, cap).map((j) =>
    norm({
      title: j.title,
      company: j.company?.name || slug,
      location: [j.location, ...(j.secondaryLocations || [])].filter(Boolean).join(', '),
      job_url: j.jobUrl || j.applyUrl || `https://jobs.ashbyhq.com/${slug}/${j.id}`,
      description: stripHtml(j.descriptionHtml || j.descriptionPlain || ''),
      source: `ashby:${slug}`,
    })
  );
}

async function lever(slug, cap = PER_BOARD_CAP) {
  const js = await fetchJSON(`https://api.lever.co/v0/postings/${slug}?mode=json`);
  const arr = Array.isArray(js) ? js : [];
  return arr.slice(0, cap).map((j) =>
    norm({
      title: j.text,
      company: j.categories?.team || slug,
      location: [j.categories?.location || '', j.workplaceType || ''].filter(Boolean).join(', '),
      job_url: j.hostedUrl || `https://jobs.lever.co/${slug}/${j.id}`,
      description: j.descriptionPlain || stripHtml(j.description || ''),
      source: `lever:${slug}`,
    })
  );
}

/**
 * SmartRecruiters public API: GET /v1/companies/{identifier}/postings.
 * Paginated (max limit=100/request), no key. Listing payload has no full
 * description (that's per-posting /v1/postings/{id} — too heavy at this cap),
 * so description is omitted; title/company/location still searchable.
 * Verified live: redbull -> 1209 postings (2026-12-05).
 */
async function smartrecruiters(slug, cap = PER_BOARD_CAP) {
  const out = [];
  const pages = Math.ceil(cap / 100);
  for (let p = 0; p < pages && out.length < cap; p++) {
    const js = await fetchJSON(
      `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=100&offset=${p * 100}`,
      { timeout: 20000 }
    );
    const jobs = (js.content || []).slice(0, cap - out.length);
    for (const j of jobs) {
      const loc = j.location?.fullLocation || [j.location?.city, j.location?.region, j.location?.country].filter(Boolean).join(', ');
      out.push(
        norm({
          title: j.name,
          company: j.company?.name || slug,
          location: loc,
          job_url: `https://jobs.smartrecruiters.com/${j.company?.identifier || slug}/${j.id}`,
          description: '',
          source: `smartrecruiters:${slug}`,
        })
      );
    }
    if (jobs.length < 100) break;
  }
  return out;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export const BOARD_FETCHERS = { greenhouse, ashby, lever, smartrecruiters };

export function allBoardSources() {
  const out = [];
  for (const kind of Object.keys(VERIFIED)) {
    for (const slug of VERIFIED[kind] || []) {
      out.push({ kind, slug, fetch: BOARD_FETCHERS[kind] });
    }
  }
  return out;
}

/**
 * Fetch every verified board, polite (waves of CONCURRENCY, PAUSE_MS gap).
 * Never fails the pass: per-board errors land in `errors` with the source name.
 * @returns {{jobs: Job[], yields: {source:string,raw:number}[], errors: string[]}}
 */
export async function fetchAllBoards({ cap = PER_BOARD_CAP } = {}) {
  const boards = allBoardSources();
  const jobs = [];
  const yields = [];
  const errors = [];
  for (let i = 0; i < boards.length; i += CONCURRENCY) {
    const wave = boards.slice(i, i + CONCURRENCY);
    await Promise.all(
      wave.map(async (b) => {
        try {
          const got = await b.fetch(b.slug, cap);
          jobs.push(...got);
          yields.push({ source: `${b.kind}:${b.slug}`, raw: got.length });
        } catch (e) {
          errors.push(`${b.kind}:${b.slug} -> ${String(e?.message || e).slice(0, 80)}`);
        }
      })
    );
    if (i + CONCURRENCY < boards.length) await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
  return { jobs, yields, errors };
}