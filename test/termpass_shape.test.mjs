// Issue #16 repro: runRiver must return a `jobs` key — src/daemon.mjs termPass
// does `all.push(...run.jobs)` and `raw += run.jobs.length`. Today that is
// undefined, so the term pass crashes every run (raw_terms: 0).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRiver } from '../src/pipeline.mjs';

const stubSource = {
  name: 'stub',
  async listJobs({ term }) {
    return [{ job_url: `https://x/${term}/1`, title: 'Software Engineer', company: 'Acme', site: 'stub' }];
  },
};

test('runRiver returns `jobs` array (daemon termPass contract)', async () => {
  const run = await runRiver({ term: 'test-term', sources: [stubSource], roleFit: false });
  assert.ok(Array.isArray(run.jobs), `runRiver returned ${Object.keys(run).join(', ')} — no jobs array; daemon termPass crashes on run.jobs`);
  assert.equal(run.jobs.length, 1);
  assert.equal(run.jobs[0].job_url, 'https://x/test-term/1');
});
