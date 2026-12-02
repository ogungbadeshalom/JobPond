// Regression test for issue #39: the code-agent workflow job failed on every
// issue event with "API Key is required" when neither ANTHROPIC_API_KEY nor
// OPENAI_API_KEY was configured on the repository. The job must skip itself
// (via an `if:` guard) unless at least one of those secrets is present, so
// required checks stay green before the owner adds a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const workflowPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '.github',
  'workflows',
  'code-agent.yml'
);

// Regression test for issue #55: the `secrets` context is NOT available in a
// job-level `if` — including it there makes GitHub reject the whole workflow
// at parse time, failing every run in 0s with a "workflow file issue". So the
// API-key skip-when-absent guard must live on the *step* (via `env.*`, which
// the job-level `env:` block populates from secrets), while the job-level
// `if:` only carries the Bot check.
test('code-agent skips itself unless an API key secret is configured (step-level guard)', () => {
  const yaml = readFileSync(workflowPath, 'utf8').replace(/\r\n/g, '\n');
  const jobsIdx = yaml.indexOf('\njobs:');
  assert.ok(jobsIdx !== -1, 'workflow must define jobs');
  const jobsBody = yaml.slice(jobsIdx);

  // Job-level guard must NOT reference the secrets context (issue #55).
  const jobIf = jobsBody.match(/\n    if:\s*(.+)/);
  assert.ok(jobIf, 'code-agent job must have a job-level `if:` guard');
  assert.doesNotMatch(
    jobIf[1],
    /secrets\./,
    'job-level `if` must not use the secrets context (breaks workflow parsing, issue #55)'
  );

  // The step-level guard must check the API keys, populated from the job env.
  const stepIf = jobsBody.match(/\n        if:\s*(.+)/);
  assert.ok(stepIf, 'code-agent step must have an `if:` guard');
  assert.match(
    stepIf[1],
    /env\.ANTHROPIC_API_KEY\s*!=\s*''/,
    'step guard must skip when ANTHROPIC_API_KEY is empty'
  );
  assert.match(
    stepIf[1],
    /env\.OPENAI_API_KEY\s*!=\s*''/,
    'step guard must skip when OPENAI_API_KEY is empty'
  );
  // The keys must be wired from secrets into the job-level env block.
  const envBlock = jobsBody.match(/\n    env:\s*\n((?:      \S.*\n)+)/);
  assert.ok(envBlock, 'code-agent job must define an env block');
  assert.match(envBlock[1], /ANTHROPIC_API_KEY:\s*\$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/, 'env must map ANTHROPIC_API_KEY from secrets');
  assert.match(envBlock[1], /OPENAI_API_KEY:\s*\$\{\{ secrets\.OPENAI_API_KEY \}\}/, 'env must map OPENAI_API_KEY from secrets');
});

// Regression test for issue #43: `uses: potproject/code-agent@main` pins the
// action to a moving branch, so any upstream push runs arbitrary action code
// in this repo's CI with the workflow token. Third-party actions must be
// pinned to a full commit SHA.
test('potproject/code-agent is pinned to a commit SHA, not a branch', () => {
  const yaml = readFileSync(workflowPath, 'utf8');
  const usesMatch = yaml.match(/uses:\s*potproject\/code-agent@(\S+)/);
  assert.ok(usesMatch, 'workflow must use potproject/code-agent');
  const ref = usesMatch[1];
  assert.doesNotMatch(
    ref,
    /^(main|master|latest)$/i,
    'action must not be pinned to a moving branch ref'
  );
  assert.match(ref, /^[0-9a-f]{40}$/, 'action must be pinned to a full 40-char commit SHA');
});
