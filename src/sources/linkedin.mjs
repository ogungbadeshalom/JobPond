// linkedin source adapter — LinkedIn *guest* jobs search API (keyless, $0).
// Same endpoint family the linkedin-jobs-api npm package wraps, reimplemented
// here so JobPond stays dependency-light and MIT (that package is GPL v3).
//
// Endpoint: GET https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search
//   ?keywords=<term>&f_TPR=<range>&start=<offset>
// Returns HTML with <li class="base-search-card"> cards. ~10 jobs per page.
//
// ⚠️ PACING IS THE PRODUCT. LinkedIn 429s aggressively and the DC IP is shared
// with JobBidder's refill pipeline — an IP burn breaks that too. Never reduce
// the delays below, never raise cap-per-term without testing.

const ENDPOINT = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const PAGE_SIZE = 10;            // observed: ~10 cards per page in guest HTML
const MAX_PAGES = 6;             // 6 pages x 10 = up to 60 per term
const PAUSE_MS = 3500;           // between pages AND between terms — do not lower
const MAX_CONSECUTIVE_429 = 3;   // give up on a term after this many 429s

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function stripHtml(h) {
  return String(h || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

/** Strip tracking params + localized job id suffix so URLs dedupe cleanly. */
function cleanJobUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw.replace(/&amp;/g, '&'));
    u.search = '';
    // Normalize localized job ids: "software-engineer-at-x-123456" -> 123456
    const m = u.pathname.match(/\/jobs\/view\/[^/]*-(\d+)\/?$/);
    if (m) u.pathname = `/jobs/view/${m[1]}`;
    return u.toString();
  } catch {
    return raw;
  }
}

/** Parse the guest-search HTML into job cards. Returns array. */
export function parseJobCards(html) {
  const cards = [];
  const liRe = /<li[^>]*>([\s\S]*?)<\/li>/g;
  let m;
  while ((m = liRe.exec(html)) !== null) {
    const block = m[1];
    const titleM = block.match(/base-search-card__title[^>]*>\s*([^<]+)/);
    // company can be wrapped in a nested <a class="hidden-nested-link">
    const companyRaw = block.match(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4/);
    const locM = block.match(/job-search-card__location[^>]*>\s*([^<]+)/);
    const linkM = block.match(/base-card__full-link[^>]*href="([^"]+)"/);
    const dateM = block.match(/job-search-card__listdate(?:--new)?[^>]*datetime="([^"]+)"/);
    const title = titleM ? stripHtml(titleM[1]) : '';
    const company = companyRaw ? stripHtml(companyRaw[1]) : '';
    if (!title || !company) continue;
    cards.push({
      title,
      company,
      location: locM ? stripHtml(locM[1]) : '',
      job_url: linkM ? cleanJobUrl(linkM[1]) : '',
      date: dateM ? dateM[1] : '',
      source: 'linkedin',
    });
  }
  return cards;
}

/** Fetch one term across pages with pacing + 429 backoff. Returns jobs array. */
export async function fetchTerm(term, { maxPages = MAX_PAGES } = {}) {
  const jobs = [];
  let consecutive429 = 0;
  for (let p = 0; p < maxPages; p++) {
    const start = p * PAGE_SIZE;
    const url = `${ENDPOINT}?keywords=${encodeURIComponent(term)}&f_TPR=r604800&start=${start}`;
    let res;
    try {
      res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: 'https://www.linkedin.com/jobs',
          'X-Requested-With': 'XMLHttpRequest',
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      console.error(`[linkedin] ${term} page ${p} fetch error: ${e.message}`);
      await sleep(PAUSE_MS);
      continue;
    }
    if (res.status === 429) {
      consecutive429++;
      console.warn(`[linkedin] ${term} page ${p} -> 429 (${consecutive429}/${MAX_CONSECUTIVE_429})`);
      if (consecutive429 >= MAX_CONSECUTIVE_429) break;
      await sleep(PAUSE_MS * consecutive429);
      continue;
    }
    if (res.status !== 200) {
      console.warn(`[linkedin] ${term} page ${p} -> HTTP ${res.status}`);
      await sleep(PAUSE_MS);
      continue;
    }
    consecutive429 = 0;
    const cards = parseJobCards(await res.text());
    jobs.push(...cards);
    if (cards.length < PAGE_SIZE) break; // exhausted
    await sleep(PAUSE_MS);
  }
  return jobs;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));