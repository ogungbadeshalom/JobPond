// Issue #48 evidence: spawn a daemon on a throwaway DB, capture real API
// responses for the README examples. Run: node scripts/capture_readme_responses.mjs
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';

const dbDir = mkdtempSync(join(tmpdir(), 'jobpond-capture-'));
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');
process.env.PORT = '3999';
delete process.env.FREEINFERENCE_API_KEY;

const { poolDb, upsertMany } = await import('../src/store.mjs');
upsertMany([
  { job_url: 'https://example.com/job/1', title: 'Senior Backend Engineer (Golang)', company: 'Shopify', location: 'Remote, Canada', description: 'Build Go services for checkout. Postgres, gRPC, Kubernetes.', source: 'board-x' },
  { job_url: 'https://example.com/job/2', title: 'Frontend Developer', company: 'Kanban Toys', location: 'Toronto, Canada', description: 'React and TypeScript dashboards.', source: 'feed-y' },
  { job_url: 'https://example.com/job/3', title: 'ML Engineer', company: 'Cohere', location: 'Toronto, Canada', description: 'Train embedding models, vector search, Python.', source: 'board-x' },
]);

const daemon = spawn(process.execPath, ['src/daemon.mjs'], { stdio: 'inherit', env: process.env });
await new Promise((r) => setTimeout(r, 4000));

const routes = ['/healthz', '/pool/stats', '/pool/fresh?limit=20&days=7', '/pool/fresh?limit=2&days=7&source=board-x', '/pool/search?q=backend%20golang%20canada&limit=20&days=7', '/dash/stats'];
for (const route of routes) {
  const res = await fetch(`http://localhost:3999${route}`);
  const ct = res.headers.get('content-type');
  const text = await res.text();
  console.log(`\n### GET ${route} -> ${res.status} (${ct})`);
  if (ct && ct.includes('json')) console.log(JSON.stringify(JSON.parse(text), null, 2));
  else console.log(`[html body, ${text.length} bytes]`);
}
daemon.kill();
process.exit(0);
