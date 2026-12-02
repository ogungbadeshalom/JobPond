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
  // Issue #55: `secrets` context is NOT available in a job-level `if`, so the
  // job-level guard is only a bot check; the API-key check lives on the step
  // (via job `env:` mappings of the secrets), skipped when both are empty.
  const jobsIdx = yaml.indexOf('\njobs:');
  assert.ok(jobsIdx !== -1, 'workflow must define jobs');
  const jobsBody = yaml.slice(jobsIdx);
  const ifMatch = jobsBody.match(/\n(\s+)if:\s*(.+)/);
  assert.ok(ifMatch, 'code-agent job must have an `if:` guard');
  const guard = ifMatch[2];
  assert.match(guard, /sender\.type != 'Bot'/, 'job-level guard must skip bot events');
  // Secrets must map into job env (usable in a step-level `if`).
  assert.match(jobsBody, /ANTHROPIC_API_KEY:\s*\$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/);
  assert.match(jobsBody, /OPENAI_API_KEY:\s*\$\{\{ secrets\.OPENAI_API_KEY \}\}/);
  // Step-level guard must be a skip-when-absent condition on those env vars.
  const stepGuard = jobsBody.match(/if:\s*\$\{\{\s*env\.ANTHROPIC_API_KEY != '' \|\| env\.OPENAI_API_KEY != '' \s*\}\}/);
  assert.ok(stepGuard, 'code-agent step must skip when neither API key is configured');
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
