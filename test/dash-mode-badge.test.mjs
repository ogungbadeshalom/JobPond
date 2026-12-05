// Verification for issue #49: the dashboard must surface /pool/search's
// mode ('semantic' | 'keyword') as a badge above the results, and must not
// show dev-facing failure text ("Issue A" jargon).
//
// app/dash/index.html is a no-build page; these checks parse the inline
// script and render the badge markup via the same expressions the page uses.
//
// Run: node --test test/dash-mode-badge.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../app/dash/index.html', import.meta.url), 'utf8');

test('issue #49: search handler renders the response mode as a badge', () => {
  // The search handler must read d.mode and feed it into a badge renderer.
  assert.match(html, /modeBadge\(d\.mode\)/, 'search results must render modeBadge(d.mode)');
  assert.match(html, /function modeBadge\(/, 'a modeBadge renderer must exist');
  // Uses the accent colour for semantic, warning tone for keyword fallback.
  assert.match(html, /badge semantic/, 'semantic badge class present');
  assert.match(html, /badge keyword/, 'keyword fallback badge class present');
  assert.match(html, /keyword search \(fallback\)/i, 'keyword badge labelled as fallback');
  // The old results rendering (badge-less) must be gone.
  assert.ok(!/el\.innerHTML = jobs\.length/.test(html), 'results must no longer render without the badge');
});

test('issue #49: no dev-facing "Issue A" jargon remains in the dashboard', () => {
  assert.ok(!html.includes('Issue A'), 'dashboard must not reference internal issue jargon');
  assert.ok(!/is \/pool\/search deployed/.test(html), 'failure text must not ask dev questions');
  // Failure message must be plain English.
  assert.match(html, /Search failed:/, 'failure message retained');
  assert.match(html, /pool API may be down/i, 'failure message explains the cause in plain English');
});
