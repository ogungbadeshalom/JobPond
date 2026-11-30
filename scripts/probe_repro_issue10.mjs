// Reproduce probe for issue #10: search has no automated tests and no CI.
// Fails while the gap exists; passes once test/search.test.mjs + CI config land.
import { existsSync, readFileSync } from 'node:fs';

const problems = [];
if (!existsSync(new URL('../test/search.test.mjs', import.meta.url))) {
  problems.push('missing test/search.test.mjs (search only covered by manual scripts/verify_search.mjs)');
}
const ciFiles = ['.github/workflows/ci.yml', '.github/workflows/ci.yaml', '.github/workflows/test.yml', '.github/workflows/tests.yml'];
if (!ciFiles.some((f) => existsSync(new URL('../' + f, import.meta.url)))) {
  problems.push(`no CI workflow (checked ${ciFiles.join(', ')})`);
}
if (problems.length) {
  console.error('[repro] FAIL\n - ' + problems.join('\n - '));
  process.exit(1);
}
console.log('[repro] PASS');
