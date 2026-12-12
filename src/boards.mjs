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

/**
 * Workday public CXS API (port from CareerScrape): POST /wday/cxs/{tenant}/{site}/jobs
 * with {appliedFacets:{}, limit, offset, searchText:""}. Public job URL is
 * {site_url}/job/{externalPath}. Workday throttles datacenter IPs (429) — this
 * fetcher is intentionally session-stable (one POST per offset) and relies on
 * the pass-level PAUSE_MS gap between boards. Live-verified pattern; per-board
 * failures land in errors and never kill the pass.
 */
async function workday(slug, cap = PER_BOARD_CAP) {
  const cfg = WORKDAY_SITES[slug];
  if (!cfg) throw new Error(`unknown workday site ${slug}`);
  const { tenant, netloc, site, company } = cfg;
  const base = `https://${netloc}/wday/cxs/${tenant}/${site}`;
  const out = [];
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    // page through with offset (Workday caps ~20/page regardless of requested limit)
    for (let offset = 0; out.length < cap; offset += 20) {
      const res = await fetch(`${base}/jobs`, {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: '' }),
      });
      if (res.status === 429) {
        console.error(`[boards] workday:${slug} HTTP 429 (throttled) after ${out.length} jobs — stopping politely`);
        break;
      }
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const js = await res.json();
      const postings = js.jobPostings || js.postings || [];
      if (!postings.length) break;
      for (const p of postings) {
        const external = String(p.externalPath || p.path || '');
        // externalPath is already "/job/<...>" — use as-is under the site root
        const path = external.replace(/^\/+/, '');
        out.push(
          norm({
            title: p.title || '',
            company: company || tenant,
            location: p.locationsText || p.location || p.primaryLocation || '',
            job_url: `https://${netloc}/${site}/${path}`,
            description: p.description || '',
            source: `workday:${slug}`,
          })
        );
      }
    }
  } finally {
    clearTimeout(t);
  }
  return out.slice(0, cap);
}

/* Live-verified Personio tenants (XML feed at /xml — one request, full
 * descriptions, no browser; pattern from JulianFriedle/Job-Alert-Bot). */
const PERSONIO_SITES = {
  personio: { company: 'Personio' },
};

async function personio(slug, cap = PER_BOARD_CAP) {
  const cfg = PERSONIO_SITES[slug];
  if (!cfg) throw new Error(`unknown personio site ${slug}`);
  const host = `${slug}.jobs.personio.de`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(`https://${host}/xml`, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/xml' },
    });
    if (res.status === 429) {
      console.error(`[boards] personio:${slug} HTTP 429 (throttled) — stopping politely`);
      return [];
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const out = [];
    // each <position> block has <name>, <office>, <jobUrl>, <recruitingCategory>, <schedule>
    for (const block of xml.match(/<position>[\s\S]*?<\/position>/g) || []) {
      const tag = (n) => {
        const m = block.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`));
        return m ? m[1].replace(/<!\[CDATA\[|(.*?)\]\]>/g, '$1').trim() : '';
      };
      const title = tag('name');
      if (!title) continue;
      out.push(
        norm({
          title,
          company: cfg.company || slug,
          location: [tag('office'), tag('recruitingCategory')].filter(Boolean).join(', '),
          job_url: tag('jobUrl') || `https://${host}/`,
          description: [tag('jobDescription'), `Schedule: ${tag('schedule')}`].filter(Boolean).join(' '),
          source: `personio:${slug}`,
        })
      );
      if (out.length >= cap) break;
    }
    return out;
  } finally {
    clearTimeout(t);
  }
}

/* Live-verified Workday board sites (from CareerScrape's curated WORKDAY_SITES,
 * verified pattern live before adding each — see script/probe-workday.mjs). */
const WORKDAY_SITES = {
  kion: { tenant: 'kiongroup', netloc: 'kiongroup.wd3.myworkdayjobs.com', site: 'KION_SCS', company: 'KION Group' },
  hpe: { tenant: 'hpe', netloc: 'hpe.wd5.myworkdayjobs.com', site: 'Jobsathpe', company: 'HPE' },
  blueorigin: { tenant: 'blueorigin', netloc: 'blueorigin.wd5.myworkdayjobs.com', site: 'BlueOrigin', company: 'Blue Origin' },
  generalmotors: { tenant: 'generalmotors', netloc: 'generalmotors.wd5.myworkdayjobs.com', site: 'Careers_GM', company: 'General Motors' },
  bakerhughes: { tenant: 'bakerhughes', netloc: 'bakerhughes.wd5.myworkdayjobs.com', site: 'BakerHughes', company: 'Baker Hughes' },
  target: { tenant: 'target', netloc: 'target.wd5.myworkdayjobs.com', site: 'targetcareers', company: 'Target' },
  boeing: { tenant: 'boeing', netloc: 'boeing.wd1.myworkdayjobs.com', site: 'EXTERNAL_CAREERS', company: 'Boeing' },
  nvidia: { tenant: 'nvidia', netloc: 'nvidia.wd5.myworkdayjobs.com', site: 'NVIDIAExternalCareerSite', company: 'NVIDIA' },
  salesforce: { tenant: 'salesforce', netloc: 'salesforce.wd12.myworkdayjobs.com', site: 'External_Career_Site', company: 'Salesforce' },
  workday: { tenant: 'workday', netloc: 'workday.wd5.myworkdayjobs.com', site: 'Workday', company: 'Workday' },
  intel: { tenant: 'intel', netloc: 'intel.wd1.myworkdayjobs.com', site: 'External', company: 'Intel' },
  motorola: { tenant: 'motorolasolutions', netloc: 'motorolasolutions.wd5.myworkdayjobs.com', site: 'Careers', company: 'Motorola Solutions' },
};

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

async function workable(slug, cap = PER_BOARD_CAP) {
  // Verified live: apply.workable.com/api/v1/widget/accounts/{slug} (JSON, no key).
  // ?details=false keeps it light; jobs[] carries title/telecommuting/city/state.
  const js = await fetchJSON(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=false`, { timeout: 20000 });
  const arr = Array.isArray(js?.jobs) ? js.jobs : [];
  return arr.slice(0, cap).map((j) =>
    norm({
      title: j.title,
      company: js.name || slug,
      location: [j.city, j.state, j.country, j.telecommuting ? 'remote' : ''].filter(Boolean).join(', '),
      job_url: j.url || `https://apply.workable.com/${slug}/`,
      description: '',
      source: `workable:${slug}`,
    })
  );
}

async function breezy(slug, cap = PER_BOARD_CAP) {
  // Verified live: https://{slug}.breezy.hr/json (bare JSON array, no key). Full
  // fields incl. description + location; published_date for freshness.
  const js = await fetchJSON(`https://${slug}.breezy.hr/json`, { timeout: 20000 });
  const arr = Array.isArray(js) ? js : [];
  return arr.slice(0, cap).map((j) =>
    norm({
      title: j.name,
      company: j.company?.name || slug,
      location: [j.location?.city, j.location?.state?.name, j.location?.country?.name].filter(Boolean).join(', '),
      job_url: j.url || `https://${slug}.breezy.hr/p/${j.id}`,
      description: stripHtml(j.description || ''),
      source: `breezy:${slug}`,
    })
  );
}

async function bamboohr(slug, cap = PER_BOARD_CAP) {
  // Verified live: https://{slug}.bamboohr.com/careers/list (JSON, no key).
  // Description/location detail requires per-job /careers/{id}/detail — not at
  // this cap; list-level fields are title/location-ish only. 302 redirect =
  // not a real customer (followed by fetch), so a 200 with a result[] is the gate.
  const js = await fetchJSON(`https://${slug}.bamboohr.com/careers/list`, { timeout: 20000 });
  const arr = Array.isArray(js?.result) ? js.result : [];
  return arr.slice(0, cap).map((j) =>
    norm({
      title: j.jobOpeningName || j.title || '',
      company: slug,
      location: [j.location?.city, j.location?.state, j.atsLocation?.city, j.atsLocation?.state].filter(Boolean).join(', ') || 'USA',
      job_url: `https://${slug}.bamboohr.com/careers/${j.id}`,
      description: '',
      source: `bamboohr:${slug}`,
    })
  );
}

async function recruitee(slug, cap = PER_BOARD_CAP) {
  // Verified live: https://{slug}.recruitee.com/api/offers/ (JSON, no key).
  // Full descriptions via ?details=true (same request count) — richer than the
  // list-only types, so use it.
  const js = await fetchJSON(`https://${slug}.recruitee.com/api/offers/?details=true`, { timeout: 20000 });
  const arr = Array.isArray(js?.offers) ? js.offers : [];
  return arr.slice(0, cap).map((j) =>
    norm({
      title: j.title,
      company: j.company_name || slug,
      location: [j.remote ? 'remote' : '', j.city || ''].filter(Boolean).join(', ') || 'Remote',
      job_url: j.careers_url || `https://${slug}.recruitee.com/o/${j.guid}`,
      description: stripHtml(j.description || ''),
      source: `recruitee:${slug}`,
    })
  );
}

export const BOARD_FETCHERS = { greenhouse, ashby, lever, smartrecruiters, workday, personio, workable, breezy, bamboohr, recruitee };

export function allBoardSources() {
  const out = [];
  for (const kind of Object.keys(VERIFIED)) {
    for (const slug of VERIFIED[kind] || []) {
      out.push({ kind, slug, fetch: BOARD_FETCHERS[kind] });
    }
  }
  // Workday sites live in their own live-verified dict (separate slug space).
  for (const slug of Object.keys(WORKDAY_SITES)) {
    out.push({ kind: 'workday', slug, fetch: workday });
  }
  // Personio tenants likewise (XML feed per tenant).
  for (const slug of Object.keys(PERSONIO_SITES)) {
    out.push({ kind: 'personio', slug, fetch: personio });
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