// Reproduction for issue #53: dashboard feedback loop gaps in app/dash/index.html.
// The dashboard is a static no-build page (no bundler, no DOM in tests), so the
// repro asserts on the shipped source of the page — the same text the browser
// executes. Each assertion fails today for the reason the issue describes.
// Run: node --test test/dash-feedback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../app/dash/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

test('ux-1: a successful mark removes the card from the lists, not just dims it', () => {
  assert.match(script, /card\.remove\(\)/,
    'markJob success path only dims the card (opacity 0.55); it must remove it from the Freshest/search lists');
  assert.doesNotMatch(script, /card\.style\.opacity/,
    'dimming was the old feedback; removal replaces it');
});

test('ux-4: after a successful mark, both mark buttons stay disabled permanently', () => {
  // The click handler re-enables in finally{}; after a successful mark it must not.
  const handler = script.match(/document\.addEventListener\('click'[\s\S]*?\n\}\);/)[0];
  assert.doesNotMatch(handler, /finally\s*\{\s*btn\.disabled\s*=\s*false/,
    'the click handler re-enables the button even after a successful mark — buttons must stay disabled once marked');
  // Success path must mark the card as done so both buttons on it are disabled.
  assert.match(script, /markJob[\s\S]*?card[\s\S]*?querySelectorAll\('button\.mark-btn'\)/,
    'a successful mark must disable both mark buttons on the card, exposed to assistive tech via the disabled attribute');
});

test('ux-5: refreshStats refreshes source bars and the updated timestamp', () => {
  const fn = script.match(/async function refreshStats\(\)[\s\S]*?\n\}/)[0];
  assert.match(fn, /sourceBars\(/, 'refreshStats() only calls tiles(s) — per-source bars stay stale after a mark');
  assert.match(fn, /updated/, 'refreshStats() never updates #updated — the timestamp goes stale after a mark');
});

test('ux-3: results/notes are aria-live regions, search input is labelled', () => {
  const results = html.match(/<div id="results"([^>]*)>/)[1];
  assert.match(results, /aria-live=/, '#results has no aria-live — "Searching…" and results are not announced');
  const fresh = html.match(/<div id="fresh"([^>]*)>/)[1];
  assert.match(fresh, /aria-live=/, '#fresh has no aria-live — mark confirmations are not announced');
  assert.match(html, /<label[^>]*for="q"/, 'search input has no <label for="q"> — unlabelled for assistive tech');
});

test('ux-2: search failure message is operator-actionable (no "Issue A" reference)', () => {
  assert.doesNotMatch(script, /Issue A|is \/pool\/search deployed/,
    'search failure text references an internal issue number instead of telling the operator what to do');
  assert.match(script, /daemon running/i, 'search failure text should point the operator at the daemon');
});
