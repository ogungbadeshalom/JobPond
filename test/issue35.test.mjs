// Verification for issue #35: the POOL_MARK_TOKEN bearer check in src/daemon.mjs
// must use a constant-time comparison (node:crypto timingSafeEqual over
// equal-length buffers), not a plain string equality.
//
// Run: node --test test/issue35.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const daemonSrc = readFileSync(new URL('../src/daemon.mjs', import.meta.url), 'utf8');

test('issue #35: bearer check uses timingSafeEqual, not plain string comparison', () => {
  // Locate the POOL_MARK_TOKEN auth line.
  const check = daemonSrc.match(/^.*POOL_MARK_TOKEN &&.*$/m);
  assert.ok(check, 'daemon must still enforce POOL_MARK_TOKEN on the mark route');

  // The enforcing line must not be a plain !== / === string comparison...
  const line = check[0];
  assert.ok(
    !/authorization\s*[!=]==?/.test(line),
    `bearer check must not use plain string comparison; found: ${line.trim()}`,
  );

  // ...and the file must import timingSafeEqual from node:crypto and call it.
  assert.match(daemonSrc, /from 'node:crypto'/, 'daemon must import node:crypto');
  assert.ok(daemonSrc.includes('timingSafeEqual'), 'bearer check must call timingSafeEqual');
});
