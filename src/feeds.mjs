// Keyless job-feed sources (JSON APIs + RSS) — bulk volume, no keys, $0.
// Each export follows the same shape as the board fetch: listJobs() ->
// array of {title, company, location, job_url, description, source}.
// One dead feed never kills a pass (per-feed try/catch, partial failure ok).
const PAUSE_MS = 250;

function stripHtml(h) {
  return String(h || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

async function fetchJSON(url, timeout = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

const norm = (j) => ({
  title: (j.title || '').slice(0, 250),
  company: (j.company || '').slice(0, 120),
  location: (j.location || '').slice(0, 160),
  job_url: (j.job_url || '').trim(),
  description: stripHtml(j.description || '').slice(0, 40000),
  source: j.source,
});

/* ---- RemoteOK: https://remoteok.com/api (JSON array, no key) ---- */
async function remoteok() {
  const d = await fetchJSON('https://remoteok.com/api');
  const arr = Array.isArray(d) ? d : d?.data || [];
  return arr
    .filter((j) => j && typeof j === 'object' && (j.position || j.title) && j.url)
    .slice(0, 200)
    .map((j) => norm({
      title: j.position || j.title,
      company: stripHtml(j.company || ''),
      location: Array.isArray(j.location) ? j.location.join(', ') : (j.location || ''),
      job_url: j.url,
      description: `${(j.description || '')} ${Array.isArray(j.tags) ? j.tags.join(' ') : j.tags || ''}`,
      source: 'remoteok',
    }));
}

/* ---- Jobicy: https://jobicy.com/api/v2/remote-jobs?count=N ---- */
async function jobicy() {
  const d = await fetchJSON('https://jobicy.com/api/v2/remote-jobs?count=100');
  return (d?.jobs || []).map((j) => norm({
    title: j.title,
    company: j.companyName,
    location: (j.locations || []).join(', '),
    job_url: j.url || j.applyUrl,
    description: `${(j.jobDescription || '')} ${(j.jobIndustry || []).join(' ')} ${(j.jobType || []).join(' ')}`,
    source: 'jobicy',
  }));
}

/* ---- WorkingNomads: https://www.workingnomads.com/api/exposed_jobs/ ---- */
async function workingnomads() {
  const d = await fetchJSON('https://www.workingnomads.com/api/exposed_jobs/');
  const arr = Array.isArray(d) ? d : [];
  return arr.map((j) => norm({
    title: j.title,
    company: j.company_name,
    location: j.location || '',
    job_url: j.url,
    description: `${(j.description || '')} ${Array.isArray(j.tags) ? j.tags.join(' ') : j.tags || ''}`,
    source: 'workingnomads',
  }));
}

/* ---- Remotive: remote-jobs API, software-dev + data categories ---- */
async function remotive() {
  const out = [];
  for (const cat of ['software-dev', 'data']) {
    const d = await fetchJSON(`https://remotive.com/api/remote-jobs?category=${cat}&limit=50`, 20000);
    for (const j of d?.jobs || []) {
      out.push(norm({
        title: j.title,
        company: j.company_name,
        location: j.candidate_required_location || '',
        job_url: j.url,
        description: stripHtml(j.description || ''),
        source: 'remotive',
      }));
    }
    await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
  return out;
}

/* ---- WeWorkRemotely RSS: https://weworkremotely.com/remote-jobs.rss ---- */
async function weworkremotely() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  let xml;
  try {
    const res = await fetch('https://weworkremotely.com/remote-jobs.rss', {
      signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    xml = await res.text();
  } finally { clearTimeout(t); }

  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const out = [];
  for (const it of items.slice(0, 150)) {
    const title = (it.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
    const link = (it.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
    const desc = stripHtml((it.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '');
    const cat = (it.match(/<category>([\s\S]*?)<\/category>/) || [])[1] || '';
    if (!title || !link) continue;
    // WWR description starts with the company name
    const company = desc.split('.')[0].slice(0, 100) || '';
    out.push(norm({
      title,
      company,
      location: 'Remote',
      job_url: link,
      description: `${desc} category:${cat}`,
      source: 'wwr',
    }));
  }
  return out;
}

/* ---- Arbeitnow: https://www.arbeitnow.com/api/job-board-api (keyless JSON, paginated) ---- */
async function arbeitnow() {
  const out = [];
  // grep through a few pages for volume; API caps each page at 100.
  for (let page = 1; page <= 5; page++) {
    const d = await fetchJSON(`https://www.arbeitnow.com/api/job-board-api?page=${page}`, 25000);
    const arr = Array.isArray(d) ? d : d?.data || [];
    if (!arr.length) break;
    for (const j of arr) {
      out.push(norm({
        title: j.title,
        company: j.company_name,
        location: `${[j.city, j.country].filter(Boolean).join(', ')} (${j.remote ? 'remote' : 'on-site'})`,
        job_url: j.url,
        description: `${stripHtml(j.description || '')} ${Array.isArray(j.tags) ? j.tags.join(' ') : ''} salary:${j.salary || ''}`,
        source: 'arbeitnow',
      }));
    }
    await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
  return out;
}

/* ---- USAJOBS (US federal). Free key from developer.usajobs.gov (email
 * request form). Requires Authorization-Key header + User-Agent = your email
 * (USAJOBS policy). Keyless/no-key runs return [] quietly — enable by setting
 * USAJOBS_API_KEY (+ USAJOBS_USER_EMAIL) in the daemon env. Cannot be resold/
 * redistributed as a standalone feed — fine inside an aggregated pool. */
async function usajobs() {
  const key = process.env.USAJOBS_API_KEY;
  const email = process.env.USAJOBS_USER_EMAIL || 'shalom@example.com';
  if (!key) {
    console.error('[feeds] USAJOBS_API_KEY missing — USAJOBS feed skipped (free key: developer.usajobs.gov)');
    return [];
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  const out = [];
  try {
    for (let p = 0; p < 10; p++) {
      const res = await fetch(
        `https://data.usajobs.gov/api/search?ResultsPerPage=500&Page=${p + 1}&PositionSensitivityType=Non-sensitive&HiringPath=public`,
        {
          signal: ctl.signal,
          headers: {
            'Authorization-Key': key,
            'User-Agent': email,
            Accept: 'application/json',
          },
        }
      );
      if (res.status !== 200) {
        if (res.status === 401) console.error('[feeds] USAJOBS 401 — bad API key');
        break;
      }
      const js = await res.json();
      const items = js?.SearchResult?.SearchResultItems || [];
      if (!items.length) break;
      for (const it of items) {
        const j = it?.MatchedObjectDescriptor || {};
        const locs = (j.PositionLocation || []).map((l) => [l.CityName, l.State, l.CountryName].filter(Boolean).join(', '));
        out.push(norm({
          title: j.PositionTitle || '',
          company: j.OrganizationName || 'U.S. Government',
          location: locs.join(' | ') || 'USA',
          job_url: j.PositionURI || '',
          description: `${j.JobSummary || ''} ${(j.QualificationSummary || '')}`.trim(),
          source: 'usajobs',
        }));
      }
      if (items.length < 500) break;
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
  } catch (e) {
    throw new Error(`usajobs: ${String(e?.message || e).slice(0, 80)}`);
  } finally {
    clearTimeout(t);
  }
  return out;
}

export const FEED_SOURCES = [
  { name: 'remoteok', fetch: remoteok },
  { name: 'jobicy', fetch: jobicy },
  { name: 'workingnomads', fetch: workingnomads },
  { name: 'remotive', fetch: remotive },
  { name: 'wwr', fetch: weworkremotely },
  { name: 'arbeitnow', fetch: arbeitnow },
  { name: 'usajobs', fetch: usajobs },
];

export async function fetchAllFeeds() {
  const jobs = [];
  const yields = [];
  const errors = [];
  for (const src of FEED_SOURCES) {
    try {
      const got = await src.fetch();
      jobs.push(...got);
      yields.push({ source: src.name, raw: got.length });
    } catch (e) {
      errors.push(`${src.name} -> ${String(e?.message || e).slice(0, 90)}`);
    }
    await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
  return { jobs, yields, errors };
}