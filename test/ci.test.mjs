// Regression test for issue #18: npm test must work on Node 22 and CI must exist.
// - "test" script must use `node --test` auto-discovery (a trailing-slash dir arg
//   like `node --test test/` is treated as a module path on Node 22 -> MODULE_NOT_FOUND).
// - test/ must contain only hermetic test files (the live-network smoke script
//   lives in scripts/ so auto-discovery never hits the network).
// - CI workflow must run npm test on PRs and pushes to main.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('npm test script uses node --test auto-discovery (Node 22 safe)', () => {
  // Exact match: `node --test test/` (trailing-slash dir arg) is treated as a
  // module path on Node 22 and fails with MODULE_NOT_FOUND.
  assert.equal(pkg.scripts.test, 'node --test');
});

test('test/ contains only hermetic *.test.mjs files — no live-network scripts', () => {
  // Directories (e.g. test/helpers/) hold shared non-executed modules and are
  // never auto-run by node --test; only top-level files must be *.test.mjs.
  const files = readdirSync(join(root, 'test'), { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && e.isFile())
    .map((e) => e.name);
  for (const f of files) {
    assert.match(f, /\.test\.mjs$/, `${f} in test/ would be picked up by node --test; move live-network scripts to scripts/`);
  }
  assert.ok(existsIn('scripts', 'smoke.mjs'), 'smoke.mjs must live in scripts/, not test/');
  function existsIn(dir, name) {
    return readdirSync(join(root, dir)).includes(name);
  }
});

test('CI workflow runs npm test on PRs and pushes to main', () => {
  const yml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(yml, /pull_request/);
  assert.match(yml, /branches:\s*\[\s*main\s*\]/);
  assert.match(yml, /npm\s+ci/);
  assert.match(yml, /npm\s+test/);
});
