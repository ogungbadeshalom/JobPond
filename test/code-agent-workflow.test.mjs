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

test('code-agent job guards on configured API key secrets', () => {
  const yaml = readFileSync(workflowPath, 'utf8');
  // Issue #55 regression: the `secrets` context is NOT available in a
  // job-level `if:` — putting it there makes GitHub reject the whole
  // workflow at parse time (every run fails in 0s with a "workflow file
  // issue"). The job-level `if` must therefore never reference `secrets`.
  const jobsIdx = yaml.indexOf('\njobs:');
  assert.ok(jobsIdx !== -1, 'workflow must define jobs');
  const jobsBody = yaml.slice(jobsIdx);
  // Job-level `if` (2-space indent under the job) must not use `secrets`.
  const jobIfMatch = jobsBody.match(/\n {4}if:\s*(.+)/);
  assert.ok(jobIfMatch, 'code-agent job must have a job-level `if:` guard');
  assert.doesNotMatch(
    jobIfMatch[1],
    /secrets\./,
    'job-level if must not reference the secrets context (issue #55)'
  );
  // The API-key skip-guard lives at step level, reading job `env` vars that
  // map the secrets (env is legal at both levels; secrets is only legal in
  // the env mapping).
  assert.match(
    jobsBody,
    /ANTHROPIC_API_KEY:\s*\$\{\{\s*secrets\.ANTHROPIC_API_KEY\s*\}\}/,
    'job env must map ANTHROPIC_API_KEY from the secret'
  );
  assert.match(
    jobsBody,
    /OPENAI_API_KEY:\s*\$\{\{\s*secrets\.OPENAI_API_KEY\s*\}\}/,
    'job env must map OPENAI_API_KEY from the secret'
  );
  const stepIfMatch = jobsBody.match(/\n {8}if:\s*(.+)/);
  assert.ok(stepIfMatch, 'code-agent step must have an `if:` skip-guard');
  const guard = stepIfMatch[1];
  assert.match(
    guard,
    /env\.ANTHROPIC_API_KEY\s*!=\s*''/,
    'step guard must check ANTHROPIC_API_KEY is non-empty'
  );
  assert.match(
    guard,
    /env\.OPENAI_API_KEY\s*!=\s*''/,
    'step guard must check OPENAI_API_KEY is non-empty'
  );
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
