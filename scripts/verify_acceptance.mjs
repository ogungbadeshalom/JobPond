#!/usr/bin/env node
// Acceptance battery (issue #11): runs the SPEC endpoint checks against a live
// base URL. Zero dependencies. Usage:
//
//   node scripts/verify_acceptance.mjs   # BASE defaults to http://127.0.0.1:3000 (compose published port)
//
// Exits 0 only if every check passes. Safe to run on any machine, including
// inside the container (`docker compose exec river node scripts/verify_acceptance.mjs`).
const BASE = process.env.BASE || `http://127.0.0.1:${process.env.PORT || 3000}`;
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
};
const j = async (path, opts) => {
  const r = await fetch(BASE + path, opts);
  let body = null;
  try { body = await r.json(); } catch {}
  return { code: r.status, body };
};

// 1. health + stats: fresh_total > 0
const hz = await j('/healthz');
check('/healthz ok', hz.code === 200 && hz.body?.ok === true, JSON.stringify(hz.body));
const st = await j('/pool/stats');
check('/pool/stats fresh_total > 0', st.code === 200 && st.body?.fresh_total > 0, `fresh_total=${st.body?.fresh_total}`);

// 2. search: >=1 result with score, plus mode field (semantic or keyword fallback)
const q = encodeURIComponent('backend golang canada');
const se = await j(`/pool/search?q=${q}&limit=5`);
const first = se.body?.jobs?.[0];
check('/pool/search >=1 result', se.code === 200 && se.body.count >= 1, `count=${se.body?.count} mode=${se.body?.mode}`);
check('/pool/search result has score', first != null && typeof first.score === 'number', `score=${first?.score}`);
check('/pool/search result matches /pool/fresh shape', first != null && ['url', 'company', 'title', 'status'].every((k) => k in first));

// 3. mark: applied -> idempotent -> 404 unknown -> 400 bad status -> absent from fresh
const fr = await j('/pool/fresh?limit=1');
const url = fr.body?.jobs?.[0]?.url;
check('/pool/fresh returns a job', Boolean(url));
if (url) {
  const mark = (status) => j('/pool/mark', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, status }),
  });
  const m1 = await mark('applied');
  const m2 = await mark('applied');
  check('POST /pool/mark applied', m1.code === 200 && m1.body?.ok === true, JSON.stringify(m1.body));
  check('repeat mark is idempotent', m2.code === 200 && m2.body?.status === 'applied', JSON.stringify(m2.body));
  const nf = await j('/pool/fresh?limit=10000');
  check('marked job absent from /pool/fresh', !nf.body.jobs.some((x) => x.url === url));
  const bad = await j('/pool/mark', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://nope.example/x', status: 'applied' }),
  });
  check('unknown url -> 404', bad.code === 404, `code=${bad.code}`);
  const badStatus = await mark('hired');
  check('bad status -> 400', badStatus.code === 400, `code=${badStatus.code}`);
}

// 4. dash: served as HTML
const d = await fetch(BASE + '/dash');
const html = await d.text();
check('/dash returns HTML', d.status === 200 && /text\/html/.test(d.headers.get('content-type') || '') && html.includes('JobPond'));

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
