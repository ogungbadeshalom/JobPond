#!/usr/bin/env node
// Probe candidates and extend data/verified_slugs.json with only LIVE boards.
// Bounded per kind so a short probe stays polite: tests up to N candidates per
// kind, keeps every one that returns >=1 job with a 2xx. Existing verified
// slugs are always kept untouched. New kinds follow the same rule as the old
// (never guess — only boards that respond with jobs get listed).
//
// Usage: node script/probe-seed-slugs.mjs [--kind workable] [--cap 250] [--live-only]
import { readFileSync, writeFileSync } from 'node:fs';

const SEED = JSON.parse(readFileSync(new URL('../data/seed_slugs.json', import.meta.url), 'utf8'));
const VP = new URL('../data/verified_slugs.json', import.meta.url);
const VERIFIED = JSON.parse(readFileSync(VP, 'utf8'));

const kindCap = Number(process.env.PROBE_CAP || 250);
const onlyKind = process.env.PROBE_KIND || null;

// Kinds we have fetchers for (boards.mjs BOARD_FETCHERS keys).
const FETCHABLE = new Set(['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workday', 'personio']);

const URL_PATTERNS = {
  greenhouse: (s) => `https://boards-api.greenhouse.io/v1/boards/${s}/jobs`,
  ashby: (s) => `https://api.ashbyhq.com/posting-api/job-board/${s}`,
  lever: (s) => `https://api.lever.co/v0/postings/${s}?mode=json`,
  workable: (s) => `https://apply.workable.com/api/v1/widget/accounts/${s}`,
  breezy: (s) => `https://${s}.breezy.hr/json`,
  bamboohr: (s) => `https://${s}.bamboohr.com/careers/list`,
  recruitee: (s) => `https://${s}.recruitee.com/api/offers/`,
  personio: (s) => `https://${s}.jobs.personio.de/xml`,
  smartrecruiters: (s) => `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(s)}/postings?limit=10`,
  teamtailor: () => null, // endpoint unreachable from this box (HTTP 000) — not fetchable
  workday: () => null,    // needs per-tenant config dict, not a bare slug
};

function hasJobs(kind, js) {
  switch (kind) {
    case 'greenhouse': return Array.isArray(js?.jobs) && js.jobs.length > 0;
    case 'ashby': return Array.isArray(js?.jobs) && js.jobs.length > 0;
    case 'lever': return Array.isArray(js) && js.length > 0;
    case 'workable': return Array.isArray(js?.jobs) && js.jobs.length > 0;
    case 'breezy': return Array.isArray(js) && js.length > 0;
    case 'bamboohr': return Array.isArray(js?.result) && js.result.length > 0;
    case 'recruitee': return Array.isArray(js?.offers) && js.offers.length > 0;
    case 'personio': return /<position>[\s\S]*<\/position>/.test(String(js || ''));
    case 'smartrecruiters': return Array.isArray(js?.content) && js.content.length > 0;
    default: return false;
  }
}

async function probeOne(kind, slug) {
  const url = URL_PATTERNS[kind]?.(slug);
  if (!url) return false;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (res.status !== 200) return false;
    const text = await res.text();
    if (kind === 'personio') return hasJobs(kind, text);
    try { return hasJobs(kind, JSON.parse(text)); } catch { return false; }
  } catch { return false; } finally { clearTimeout(t); }
}

const kinds = onlyKind ? [onlyKind] : Object.keys(SEED.boards);
const summary = {};
for (const kind of kinds) {
  if (!(kind in VERIFIED)) VERIFIED[kind] = [];
  const have = new Set(VERIFIED[kind]);
  const candidates = (SEED.boards[kind] || []).filter((s) => !have.has(s)).slice(0, kindCap);
  const live = [];
  for (let i = 0; i < candidates.length; i++) {
    const slug = candidates[i];
    if (await probeOne(kind, slug)) {
      live.push(slug);
      VERIFIED[kind].push(slug);
    }
    if (i > 0 && i % 25 === 0) {
      console.error(`[probe] ${kind}: ${i}/${candidates.length} tested, ${live.length} live`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  summary[kind] = { candidates: candidates.length, added: live.length, total: VERIFIED[kind].length };
}

writeFileSync(VP, JSON.stringify(VERIFIED, null, 2) + '\n');
console.log(JSON.stringify({ ok: true, summary }, null, 2));