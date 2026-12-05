// Issue #73: backfill mode — run river passes back-to-back until the fresh
// floor is reached, for large-pool cold starts (e.g. 100k on a VPS).
//
//   RIVER_BACKFILL=1              enable backfill mode (default: off)
//   RIVER_BACKFILL_COOLDOWN_MS    pause between passes (default 30000)
//
// The loop reuses the existing pass pipeline unchanged (same dedupe, sources,
// insert path — the pass function is injected by the daemon). Each pass is
// transactional per insert batch, so an interrupt (SIGINT/SIGTERM or a crash
// between passes) leaves the pool consistent and normal hourly cadence
// resumes on the next boot. Per-pass fetched/inserted/deduped numbers are
// already stamped by the pipeline's own 'boards'/'terms'/'feeds'/'pass done'
// log lines; this loop adds the pass number and running fresh count.

const DEFAULT_COOLDOWN_MS = 30_000;

/**
 * Run passes back-to-back (with cooldownMs between them) until fresh >= floor.
 * @param {object} opts
 * @param {() => Promise<unknown>} opts.pass      one full river pass (daemon's fullPass)
 * @param {() => {fresh_total: number}} opts.stats current pool stats
 * @param {number} opts.floor                     target fresh count (RIVER_FLOOR)
 * @param {number} [opts.cooldownMs]              RIVER_BACKFILL_COOLDOWN_MS
 * @param {(msg: string) => void} [opts.log]      logger (console.log in the daemon)
 * @param {(ms: number) => Promise<void>} [opts.sleep] injectable wait (tests)
 * @param {number} [opts.maxPasses]               safety bound (default 10000)
 * @returns {{ passes: number, startedFresh: number, fresh: number }}
 */
export async function runBackfillLoop({
  pass,
  stats,
  floor,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  log = (m) => console.log(m),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxPasses = 10_000,
}) {
  const start = stats();
  const startedFresh = start.fresh_total;
  let passes = 0;
  if (startedFresh >= floor) {
    log(`[pool] backfill: fresh=${startedFresh} already >= floor=${floor} — nothing to do`);
    return { passes, startedFresh, fresh: startedFresh };
  }
  log(`[pool] backfill: fresh=${startedFresh} < floor=${floor} — passing back-to-back (cooldown ${cooldownMs}ms)`);
  let fresh = startedFresh;
  while (fresh < floor && passes < maxPasses) {
    passes += 1;
    await pass();
    fresh = stats().fresh_total;
    log(`[pool] backfill pass ${passes}: fresh=${fresh}/${floor}`);
    if (fresh < floor && passes < maxPasses) await sleep(cooldownMs);
  }
  log(`[pool] backfill complete: ${fresh - startedFresh} net new jobs in ${passes} passes — fresh=${fresh}/${floor}, resuming hourly cadence`);
  return { passes, startedFresh, fresh };
}
