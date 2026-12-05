#!/usr/bin/env node
// Audit the "code-agent" check on the default branch (issue #74).
//
// The factory flags a commit when a check run does not conclude `success`.
// code-agent's concurrency group (`.github/workflows/code-agent.yml`,
// `cancel-in-progress: true`) legitimately cancels duplicate runs when two
// events for the same issue fire seconds apart, so `cancelled` is NOT a
// failure. A real failure is a run that concludes `failure` or `timed_out`
// with no later successful run for the same event.
//
// Usage: node scripts/audit_code_agent_runs.mjs [sha]
//   sha defaults to origin/main. Requires `gh` authenticated to the repo.
// Exit 0 = healthy, exit 1 = a genuine failure is present.

import { execFileSync } from "node:child_process";

const BAD = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const sha = process.argv[2];

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", shell: process.platform === "win32" });
}

let ref = sha;
if (!ref) {
  ref = gh(["api", "repos/ogungbadeshalom/JobPond/branches/main", "--jq", ".commit.sha"]).trim();
}
console.log(`Auditing code-agent runs on ${ref.slice(0, 12)} ...`);

// Use the Actions API (not `gh run list -w "Code Agent"`) — the space in the
// workflow name is fragile under shell quoting; the workflow id is stable.
const WORKFLOW_ID = 436926209; // .github/workflows/code-agent.yml ("Code Agent")
const runs = JSON.parse(
  gh([
    "api",
    `repos/ogungbadeshalom/JobPond/actions/workflows/${WORKFLOW_ID}/runs?per_page=100`,
    "--jq", ".workflow_runs",
  ]),
)
  .filter((r) => r.head_sha === ref)
  .map((r) => ({
    conclusion: r.conclusion,
    headSha: r.head_sha,
    databaseId: r.id,
    createdAt: r.created_at,
    event: r.event,
  }));

if (runs.length === 0) {
  console.log(`No code-agent runs found for ${ref.slice(0, 12)}.`);
  process.exit(0);
}

const byConclusion = {};
for (const r of runs) byConclusion[r.conclusion] = (byConclusion[r.conclusion] || 0) + 1;
console.log(
  `${runs.length} run(s): ` +
    Object.entries(byConclusion).map(([c, n]) => `${c}=${n}`).join(", "),
);

const genuine = runs.filter((r) => BAD.has(r.conclusion));
if (genuine.length === 0) {
  console.log("Healthy: no failed/timed-out code-agent runs on this commit.");
  console.log("(cancelled duplicates from the workflow's concurrency group are not failures)");
  process.exit(0);
}

for (const r of genuine) {
  console.log(`GENUINE FAILURE: run ${r.databaseId} (${r.event}, ${r.createdAt}) -> ${r.conclusion}`);
  console.log(`  https://github.com/ogungbadeshalom/JobPond/actions/runs/${r.databaseId}`);
}
process.exit(1);
