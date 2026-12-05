// Regression tests for the issue #74 triage: a non-success code-agent check
// on the default branch must only count as a failure when a genuinely bad
// conclusion exists and no later successful run supersedes it.
// Mirrors the repo-side guard semantics from issue #68 (see factory.test.mjs).

import test from "node:test";
import assert from "node:assert/strict";
import { auditConclusions, BAD_CONCLUSIONS } from "../scripts/audit_code_agent_runs.mjs";

const run = (id, conclusion, createdAt) => ({ id, conclusion, createdAt });

test("all-success runs are healthy", () => {
  const r = auditConclusions([run(1, "success", "2026-12-04T23:50:07Z")]);
  assert.equal(r.healthy, true);
  assert.deepEqual(r.genuine, []);
});

test("cancelled duplicate run with green CI is NOT a failure (issue #74)", () => {
  const runs = [
    run(1, "cancelled", "2026-12-04T23:49:55Z"),
    run(2, "success", "2026-12-04T23:50:07Z"),
  ];
  const r = auditConclusions(runs);
  assert.equal(r.healthy, true);
  assert.deepEqual(r.genuine, []);
});

test("cancelled runs only — still healthy (concurrency duplicates, no bad conclusion)", () => {
  const r = auditConclusions([
    run(1, "cancelled", "2026-12-04T23:49:55Z"),
    run(2, "cancelled", "2026-12-04T23:50:02Z"),
  ]);
  assert.equal(r.healthy, true);
});

test("a real failed run with no later success IS a failure", () => {
  const r = auditConclusions([
    run(1, "success", "2026-12-01T20:00:00Z"),
    run(2, "failure", "2026-12-02T17:42:51Z"),
  ]);
  assert.equal(r.healthy, false);
  assert.equal(r.genuine.length, 1);
  assert.equal(r.genuine[0].conclusion, "failure");
});

test("timed_out counts as a genuine failure", () => {
  const r = auditConclusions([run(1, "timed_out", "2026-12-02T09:00:00Z")]);
  assert.equal(r.healthy, false);
});

test("a later success supersedes an earlier failure", () => {
  const r = auditConclusions([
    run(1, "failure", "2026-12-02T09:00:00Z"),
    run(2, "success", "2026-12-02T10:00:00Z"),
  ]);
  assert.equal(r.healthy, true);
});

test("failure ordering is by createdAt, not list order", () => {
  const r = auditConclusions([
    run(1, "success", "2026-12-02T10:00:00Z"),
    run(2, "failure", "2026-12-02T09:00:00Z"),
  ]);
  assert.equal(r.healthy, true);
});

test("BAD_CONCLUSIONS covers the genuine failure conclusions", () => {
  for (const c of ["failure", "timed_out", "action_required", "startup_failure"]) {
    assert.ok(BAD_CONCLUSIONS.has(c), `${c} must be a bad conclusion`);
  }
  for (const c of ["success", "cancelled", "skipped", "neutral", null]) {
    assert.ok(!BAD_CONCLUSIONS.has(c), `${c} must not be a bad conclusion`);
  }
});
