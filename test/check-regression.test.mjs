// Regression test for issue #68: the factory's merge-regression detector
// reacted to ANY failed workflow run on main — including cancelled duplicate
// Code Agent runs — causing false-positive reverts (PRs #65, #67) of fixes
// whose CI test jobs were green. The repo-side guard
// (scripts/check_regression.mjs) must treat ONLY a CI (test) workflow failure
// as a regression; code-agent cancellations/duplicates are non-failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRuns } from '../scripts/check_regression.mjs';

const run = (name, id, conclusion, status = 'completed', created_at = '2026-12-03T00:00:00Z') => ({
  name, id, conclusion, status, created_at,
});

// The exact #68 pattern: CI green, code-agent cancelled duplicate.
test('cancelled duplicate code-agent run with green CI is NOT a regression', () => {
  const r = classifyRuns([
    run('CI', 47213640960, 'success', 'completed', '2026-12-03T00:01:00Z'),
    run('Code Agent', 47213650985, 'cancelled', 'completed', '2026-12-03T00:02:00Z'),
    run('Code Agent', 47213669496, 'success', 'completed', '2026-12-03T00:03:00Z'),
  ]);
  assert.equal(r.verdict, 'no-regression');
  assert.ok(r.notes.some((n) => n.includes('superseded/cancelled duplicates are non-failures')));
});

test('failed code-agent run with green CI is informational only, never a regression', () => {
  const r = classifyRuns([
    run('CI', 1, 'success'),
    run('Code Agent', 2, 'failure'),
  ]);
  assert.equal(r.verdict, 'no-regression');
  assert.ok(r.notes.some((n) => n.includes('never auto-reverts')));
});

test('a real CI failure IS a regression', () => {
  const r = classifyRuns([
    run('CI', 3, 'failure'),
    run('Code Agent', 4, 'success'),
  ]);
  assert.equal(r.verdict, 'regression');
});

test('CI still running (in_progress) yields pending, not a regression', () => {
  const r = classifyRuns([
    run('CI', 5, null, 'in_progress'),
    run('Code Agent', 6, 'cancelled'),
  ]);
  assert.equal(r.verdict, 'pending');
});

test('no completed CI run at all yields pending (no revert on missing signal)', () => {
  const r = classifyRuns([run('Code Agent', 7, 'failure')]);
  assert.equal(r.verdict, 'pending');
});

test('cancelled CI run is not counted as a failure conclusion', () => {
  const r = classifyRuns([run('CI', 8, 'cancelled')]);
  assert.equal(r.verdict, 'no-regression');
});

test('earlier cancelled code-agent duplicate before a successful one is ignored', () => {
  const r = classifyRuns([
    run('Code Agent', 9, 'cancelled', 'completed', '2026-12-03T00:00:00Z'),
    run('Code Agent', 10, 'success', 'completed', '2026-12-03T00:01:00Z'),
    run('CI', 11, 'success', 'completed', '2026-12-03T00:02:00Z'),
  ]);
  assert.equal(r.verdict, 'no-regression');
});
