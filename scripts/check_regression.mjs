// Merge-regression guard for the CodeDen factory (issue #68).
//
// The factory's own regression detector reacts to ANY failed workflow run on
// main after a merge. That produced two false-positive reverts (PRs #65, #67)
// of a correct fix whose CI test jobs were green — the trigger was a
// *cancelled duplicate* Code Agent run (e.g. run 47213650985, superseded by
// 47213669496), not a test failure.
//
// This script is the repo-side verification the factory must run BEFORE
// opening a revert PR:
//
//   node scripts/check_regression.mjs <commit-sha-on-main>
//
// Exit codes:
//   0  no regression — CI (test) workflow did not fail on this commit
//   2  regression — the CI workflow's latest completed run for this commit failed
//   3  error (bad args, API failure, unknown commit)
//
// Rules encoded here (issue #68 acceptance):
//   - ONLY the "CI" workflow's conclusion drives merge regressions.
//   - "Code Agent" runs: `cancelled` and duplicate runs (same head SHA,
//     superseded) are non-failures. Its failure/success is reported as a note
//     but NEVER auto-reverts.
//   - If CI has not completed yet, the result is "pending" — no revert.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CI_WORKFLOW = 'CI';
const AGENT_WORKFLOW = 'Code Agent';
// Conclusions that count as a real CI test failure.
const FAILURE_CONCLUSIONS = new Set(['failure', 'action_required', 'timed_out', 'startup_failure']);

// Pure classification over workflow runs for one head SHA. Exported for tests.
// runs: [{ name, conclusion, status, id, created_at }]
export function classifyRuns(runs) {
  const completed = runs.filter((r) => r.status === 'completed' && r.conclusion);

  // Latest completed run per workflow for this SHA. A duplicate run that was
  // cancelled is superseded by any later completed run of the same workflow —
  // sorting by created_at (then id) and taking the last handles that.
  // Latest completed run per workflow: later created_at (then higher id) wins,
  // so a cancelled duplicate superseded by a later completed run is ignored.
  const sorted = completed.slice().sort((a, b) =>
    a.created_at === b.created_at ? a.id - b.id : new Date(a.created_at) - new Date(b.created_at)
  );
  const latestRun = {};
  for (const r of sorted) latestRun[r.name] = r;

  const ci = latestRun[CI_WORKFLOW];
  const agent = latestRun[AGENT_WORKFLOW];

  const notes = [];
  // Duplicates/cancellations of Code Agent runs are non-failures, but report them.
  const agentRuns = completed.filter((r) => r.name === AGENT_WORKFLOW);
  if (agentRuns.length > 1) {
    notes.push(`code-agent had ${agentRuns.length} runs for this SHA; superseded/cancelled duplicates are non-failures`);
  } else if (agent) {
    if (agent.conclusion === 'cancelled') {
      notes.push(`code-agent run ${agent.id} was cancelled (non-failure)`);
    } else if (agent.conclusion === 'failure') {
      notes.push(`code-agent run ${agent.id} failed — informational only, never auto-reverts (issue #68)`);
    }
  }

  if (!ci) {
    return { verdict: 'pending', ci: null, agent, notes: [...notes, `no completed ${CI_WORKFLOW} run for this SHA yet`] };
  }
  if (FAILURE_CONCLUSIONS.has(ci.conclusion)) {
    return { verdict: 'regression', ci, agent, notes };
  }
  notes.push(`${CI_WORKFLOW} run ${ci.id} concluded "${ci.conclusion}" — no merge regression`);
  return { verdict: 'no-regression', ci, agent, notes };
}

function ghJson(args) {
  const res = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`gh ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return JSON.parse(res.stdout);
}

async function main() {
  const sha = process.argv[2];
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    console.error('usage: node scripts/check_regression.mjs <commit-sha-on-main>');
    process.exit(3);
  }
  const { owner, repo } = (() => {
    const view = ghJson(['repo', 'view', '--json', 'owner,name']);
    return { owner: view.owner.login, repo: view.name };
  })();
  const data = ghJson([
    'api', '--paginate', '--slurp',
    `-H=Accept: application/vnd.github+json`,
    `repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
  ]);
  // --slurp yields an array of pages; flatten .workflow_runs.
  const runs = (Array.isArray(data) ? data : [data]).flatMap((p) => p.workflow_runs || []);
  if (!runs.length) {
    console.error(`No workflow runs found for ${sha} in ${owner}/${repo}`);
    process.exit(3);
  }
  const result = classifyRuns(
    runs.map((r) => ({ name: r.name, conclusion: r.conclusion, status: r.status, id: r.id, created_at: r.created_at }))
  );
  console.log(JSON.stringify({ sha, verdict: result.verdict, ci: result.ci && { id: result.ci.id, conclusion: result.ci.conclusion }, agent: result.agent && { id: result.agent.id, conclusion: result.agent.conclusion }, notes: result.notes }, null, 2));
  process.exit(result.verdict === 'regression' ? 2 : result.verdict === 'error' ? 3 : 0);
}

// Only run main when executed directly (tests import classifyRuns).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(3);
  });
}
