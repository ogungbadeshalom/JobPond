// Verification for Issue #49: the dashboard search results show a badge for
// the search mode returned by /pool/search (semantic vs keyword fallback),
// and no "Issue A" dev jargon remains in the failure path.
// Run: node --test test/issue49.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../app/dash/index.html', import.meta.url), 'utf8');

function handlerSource() {
  const start = html.indexOf("getElementById('search-form').addEventListener('submit'");
  assert.ok(start !== -1, 'search-form submit handler not found in app/dash/index.html');
  return html.slice(start, html.indexOf('(async () => {', start));
}

test('handler branches on mode === "semantic" vs everything else', () => {
  const src = handlerSource();
  assert.match(src, /d\.mode === 'semantic'/);
  assert.match(src, /:\s*'<div class="mode-badge keyword">keyword search \(fallback\)<\/div>'/,
    'any non-semantic mode (keyword or missing) must fall through to the keyword badge');
});

test('semantic badge is accent-coloured with label "semantic search"', () => {
  const src = handlerSource();
  assert.match(src, /mode-badge semantic">semantic search</);
  assert.match(html, /\.mode-badge\.semantic\s*\{[^}]*var\(--accent/);
});

test('keyword badge is warning-tone with hint about missing embeddings', () => {
  const src = handlerSource();
  assert.match(src, /keyword search \(fallback\)/);
  assert.match(src, /FREEINFERENCE_API_KEY/);
  assert.match(html, /\.mode-badge\.keyword\s*\{[^}]*#f59e0b/);
});

test('no "Issue A" jargon; failure text is plain English', () => {
  assert.ok(!html.includes('Issue A'), 'Issue A jargon still present in app/dash/index.html');
  assert.match(html, /If this persists, the pool API may be down\./);
});
