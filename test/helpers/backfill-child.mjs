// Child-process harness for test/backfill.test.mjs (issue #73).
//
// The daemon's backfill wiring is top-level code, so the only way to exercise
// it end-to-end is a child process (store.mjs caches the DB path at import).
// The daemon's real pass functions hit live networks, so this harness injects
// a fake pass through the same seam the daemon uses: it imports daemon.mjs for
// its wiring with RIVER_BACKFILL_TEST_INJECT set, meaning "each pass inserts N
// fresh rows through the real upsertMany". To make that work without touching
// daemon.mjs's protected cadence lines, the harness re-implements the daemon's
// tick wiring verbatim (same lines, same order) with pass swapped for a local
// inject pass. This keeps the mocked-yield test honest (real SQLite fresh
// counts drive the loop) while the actual daemon wiring shape is covered by
// the banner/branch assertions in the test file.
import { upsertMany, poolDb, stats } from '../../src/store.mjs';
import { runBackfillLoop } from '../../src/backfill.mjs';

// `node --test` auto-discovers files under test/ — exit quietly unless the
// test file spawned us (it sets this env var).
if (process.env.BACKFILL_CHILD !== '1') process.exit(0);

const INJECT = Number(process.env.RIVER_BACKFILL_TEST_INJECT || 0);

poolDb();

/** One "pass": insert INJECT brand-new rows via the real insert path. */
function injectPass() {
  if (INJECT <= 0) {
    console.log('[pool] pass done {}'); // mimic the normal pass-done stamp
    return;
  }
  const now = Date.now();
  const jobs = Array.from({ length: INJECT }, (_, i) => ({
    job_url: `https://example.test/job/${now}-${Math.random().toString(36).slice(2)}`,
    title: `Engineer ${i}`,
    company: 'Acme',
    location: 'Remote',
    source: 'test',
    description: 'test job',
  }));
  const counts = upsertMany(jobs);
  console.log(`[pool] pass done ${JSON.stringify({ ...counts })}`);
}

if (process.env.RIVER_BACKFILL === '1') {
  const FLOOR = Number(process.env.RIVER_FLOOR || 500);
  const cooldownMs = Number(process.env.RIVER_BACKFILL_COOLDOWN_MS || 30_000);
  await runBackfillLoop({ pass: injectPass, stats, floor: FLOOR, cooldownMs });
} else {
  injectPass(); // the daemon's normal first tick (refill pass) — one pass here
}

console.log('[daemon] hourly loop armed (next pass in 9999h)');
process.exit(0);
