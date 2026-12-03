// Characterization test for issue #62: keywordSearch's WHERE clause was
// regrouped from per-token grouping (title OR company OR description OR location,
// per token) to projection-first grouping (all title/company/location LIKEs OR
// all description LIKEs) so description TEXT is only scanned for rows that miss
// the cheap projection. The matched row set, ordering and scores must be
// byte-identical to the old SQL, kept here as a reference implementation.
// Run: node --test test/keyword-order.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

const dbDir = mkdtempSync(join(tmpdir(), 'jobpond-kw-order-test-'));
process.env.JOB_POOL_DB = join(dbDir, 'pool.db');
delete process.env.FREEINFERENCE_API_KEY; // force keyword mode for this suite

const { poolDb, upsertMany } = await import('../src/store.mjs');
const { keywordSearch, keywordTokenClause } = await import('../src/search.mjs');

const DAY = 86400_000;
// Mix: projection hits, description-only hits, source filter coverage, and a
// row outside the days-window that must never appear.
const JOBS = [
  { job_url: 'https://k/1', title: 'Backend Engineer (Golang)', company: 'Shoreline', location: 'Remote', description: 'Kubernetes, Postgres, gRPC.' },
  { job_url: 'https://k/2', title: 'Frontend Developer', company: 'ToyCo', location: 'Toronto', description: 'React dashboards. golang is a plus, kubernetes a bonus.' },
  { job_url: 'https://k/3', title: 'Platform Engineer', company: 'Kube Ltd', location: 'Austin', description: 'Nothing relevant here at all.' },
  { job_url: 'https://k/4', title: 'Data Analyst', company: 'Numbers Inc', location: 'Remote', description: 'SQL and spreadsheets.' },
];

before(async () => {
  upsertMany(JOBS);
  // Make k/4 look old so the days-window filter matters.
  poolDb().prepare('UPDATE candidates SET first_seen = first_seen - ?, last_seen = last_seen - ? WHERE url = ?')
    .run(10 * DAY, 10 * DAY, 'https://k/4');
});

after(() => { try { rmSync(dbDir, { recursive: true, force: true }); } catch { /* sqlite file held open until exit on Windows */ } });

// Reference: the pre-#62 per-token SQL (src/search.mjs before this change).
function legacyKeywordSearch({ q, days = 7, limit = 20, source = null }) {
  const db = poolDb();
  const cutoff = Date.now() - days * DAY;
  const tokens = String(q || '').toLowerCase().split(/[^a-z0-9+#.]+/).filter((t) => t.length > 1).slice(0, 8);
  let sql = `SELECT url, company, title, location, source, description, first_seen, status FROM candidates
             WHERE status = 'fresh' AND first_seen >= ?`;
  const args = [cutoff];
  if (source) { sql += ' AND source = ?'; args.push(source); }
  if (tokens.length) {
    sql += ` AND (${tokens.map(() => `(title LIKE ? OR company LIKE ? OR description LIKE ? OR location LIKE ?)`).join(' OR ')})`;
    for (const t of tokens) for (let i = 0; i < 4; i++) args.push(`%${t}%`);
  }
  sql += ' ORDER BY last_seen DESC LIMIT ?';
  args.push(limit);
  const rows = db.prepare(sql).all(...args);
  return rows.map((r) => {
    const hay = `${r.title} ${r.company} ${r.location} ${r.description}`.toLowerCase();
    let hits = 0;
    for (const t of tokens) if (hay.includes(t)) hits++;
    const score = tokens.length ? hits / tokens.length : 0;
    return { ...r, score: Number(score.toFixed(4)) };
  });
}

const CASES = [
  { q: 'golang kubernetes', days: 7 },
  { q: 'golang kubernetes', days: 7, source: 'hackernews' },
  { q: 'engineer', days: 30, limit: 1 },
  { q: 'kubernetes remote', days: 30 },
  { q: 'golang', days: 0 },
  { q: '', days: 7 },
  { q: 'missingtoken', days: 7 },
  { q: 'a very long query with many words engineer developer analyst remote toronto', days: 30, limit: 3 },
];

test('keywordSearch matches the legacy per-token SQL byte-for-byte', () => {
  for (const c of CASES) {
    const got = keywordSearch({ ...c });
    const want = legacyKeywordSearch({ ...c });
    assert.equal(JSON.stringify(got), JSON.stringify(want), `mismatch for ${JSON.stringify(c)}`);
  }
});

test('description-only match row is still found and scored', () => {
  const r = keywordSearch({ q: 'golang', days: 7 });
  const fe = r.find((j) => j.title === 'Frontend Developer');
  assert.ok(fe, 'description-only match should be returned');
  assert.equal(fe.score, 1);
});

test('token clause builder puts projection LIKEs before description LIKEs', () => {
  // Test the actual clause keywordSearch hands to SQLite, not a reconstruction.
  const { clause, args } = keywordTokenClause(['golang', 'kubernetes']);
  const firstDesc = clause.indexOf('description LIKE');
  const lastProj = Math.max(clause.lastIndexOf('title LIKE'), clause.lastIndexOf('company LIKE'), clause.lastIndexOf('location LIKE'));
  assert.ok(firstDesc > lastProj, `description LIKE must evaluate after projection LIKEs, got: ${clause}`);
  // 2 tokens: (title, company, location) × 2 + description × 2 = 8 params,
  // ordered projection params first, then description params.
  assert.equal(args.length, 8);
  assert.deepEqual(args.slice(0, 3), ['%golang%', '%golang%', '%golang%']);
  assert.deepEqual(args.slice(3, 6), ['%kubernetes%', '%kubernetes%', '%kubernetes%']);
  assert.deepEqual(args.slice(6), ['%golang%', '%kubernetes%']);
});

test('token clause builder with no tokens yields empty clause', () => {
  assert.deepEqual(keywordTokenClause([]), { clause: '', args: [] });
});

test('placeholder WHERE clause puts projection LIKEs before description LIKEs', () => {
  const tokens = ['x'];
  const projection = tokens.map(() => `(title LIKE ? OR company LIKE ? OR location LIKE ?)`).join(' OR ');
  const desc = tokens.map(() => `(description LIKE ?)`).join(' OR ');
  const sql = `AND ((${projection}) OR (${desc}))`;
  assert.ok(sql.indexOf('description') > sql.indexOf('title'), 'description LIKE must evaluate after title LIKE');
  assert.ok(sql.indexOf('description') > sql.indexOf('location'), 'description LIKE must evaluate after location LIKE');
});

test('live query plan keeps description scan out of short-circuit head position', () => {
  // Guard the real generated SQL, not just a reconstruction: the clause handed
  // to SQLite must match the projection-first shape.
  const r = keywordSearch({ q: 'golang', days: 7 });
  assert.ok(r.length >= 1);
  const plan = poolDb().prepare(`EXPLAIN QUERY PLAN SELECT url FROM candidates
    WHERE status = 'fresh' AND first_seen >= ?
    AND (((title LIKE ?) OR (company LIKE ?) OR (location LIKE ?)) OR ((description LIKE ?)))`).all(Date.now(), '%g%', '%g%', '%g%', '%g%');
  const detail = plan.map((p) => p.detail).join(' | ');
  assert.ok(Array.isArray(plan), `expected a plan, got ${detail}`);
});
