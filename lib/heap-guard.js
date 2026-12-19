// Restart before the V8 heap runs out, instead of wedging at its limit.
//
// A bridge whose heap creeps up over days does not crash cleanly when it
// reaches the limit. V8 first runs one full garbage collection after another,
// each freeing almost nothing, and while it does the bridge runs almost no
// JavaScript at all: it logs nothing, answers nothing and drops its journal
// calls, sometimes for an hour, before it finally aborts with "JavaScript
// heap out of memory". Messages sent to it in that hour are lost.
//
// So the bridge watches its own heap and restarts while it can still do so
// cleanly:
//
//   * every sample it reads how much of the heap limit is in use;
//   * once usage has stayed above SOFT_PCT for SOFT_SUSTAIN_MS (garbage that
//     the next collection would free does not count as long as it stays a
//     moment), it restarts at the first sample where no session holds work,
//     the same test a restart onto new code uses;
//   * once usage has stayed above HARD_PCT for HARD_SUSTAIN_MS, it restarts
//     at once, cutting off running turns, because waiting longer only means
//     wedging;
//   * it logs a `[heap]` line every LOG_EVERY_MS, and whenever usage crosses
//     another tenth of the limit, so a bridge that grows leaves a record of
//     how fast and with what in memory (`census()`).
//
// Pure with every impure edge injected (heap statistics, clock, the session
// test, the census, the restart), so the policy unit-tests without a live
// bridge. index.js owns the timer and the restart.

export const DEFAULT_SAMPLE_MS = 30_000;
export const DEFAULT_SOFT_PCT = 75;
export const DEFAULT_HARD_PCT = 90;
export const DEFAULT_SOFT_SUSTAIN_MS = 5 * 60_000;
export const DEFAULT_HARD_SUSTAIN_MS = 60_000;
export const DEFAULT_LOG_EVERY_MS = 60 * 60_000;

const MB = 1024 * 1024;

function mb(bytes) {
  return Math.round(bytes / MB);
}

// A percentage setting: a whole number from 1 to 99, else the fallback.
export function parsePct(raw, fallback) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  return n >= 1 && n <= 99 ? n : fallback;
}

export function createHeapGuard({
  heapStats,
  now = () => Date.now(),
  busySessions = () => 0,
  census = () => '',
  restart,
  log = () => {},
  warn = () => {},
  softPct = DEFAULT_SOFT_PCT,
  hardPct = DEFAULT_HARD_PCT,
  softSustainMs = DEFAULT_SOFT_SUSTAIN_MS,
  hardSustainMs = DEFAULT_HARD_SUSTAIN_MS,
  logEveryMs = DEFAULT_LOG_EVERY_MS,
} = {}) {
  if (typeof heapStats !== 'function') throw new TypeError('heapStats is required');
  if (typeof restart !== 'function') throw new TypeError('restart is required');
  // A hard line below the soft one would restart mid-turn before the
  // idle restart ever had a chance; keep them in order.
  if (hardPct < softPct) hardPct = softPct;

  let softSince = null;
  let hardSince = null;
  let lastLogAt = null;
  let lastTenth = null;
  let waitingWarnedAt = null;
  let restarted = false;

  function line(used, limit, pct) {
    const extra = census();
    return `[heap] ${mb(used)} MB of ${mb(limit)} MB in use (${pct}%)${extra ? `; ${extra}` : ''}`;
  }

  function tick() {
    if (restarted) return null;
    const stats = heapStats();
    const used = Number(stats?.used_heap_size) || 0;
    const limit = Number(stats?.heap_size_limit) || 0;
    if (limit <= 0) return null;
    // Compare the exact share with the lines; round only for display, so
    // 89.6% never counts as over a 90% line.
    const exact = (used / limit) * 100;
    const pct = Math.round(exact);
    const t = now();

    const tenth = Math.floor(exact / 10);
    if (lastLogAt === null || t - lastLogAt >= logEveryMs || (lastTenth !== null && tenth > lastTenth)) {
      log(line(used, limit, pct));
      lastLogAt = t;
    }
    lastTenth = tenth;

    softSince = exact >= softPct ? (softSince ?? t) : null;
    hardSince = exact >= hardPct ? (hardSince ?? t) : null;

    if (hardSince !== null && t - hardSince >= hardSustainMs) {
      const busy = busySessions();
      restarted = true;
      warn(`${line(used, limit, pct)} — over ${hardPct}% for ${Math.round((t - hardSince) / 1000)}s: restarting now${busy ? ` (${busy} session(s) holding work are cut off)` : ''} before the heap runs out`);
      restart({ pct, usedMb: mb(used), limitMb: mb(limit), forced: true, busy });
      return 'hard';
    }
    if (softSince !== null && t - softSince >= softSustainMs) {
      const busy = busySessions();
      if (busy === 0) {
        restarted = true;
        warn(`${line(used, limit, pct)} — over ${softPct}% for ${Math.round((t - softSince) / 1000)}s: restarting while no session holds work`);
        restart({ pct, usedMb: mb(used), limitMb: mb(limit), forced: false, busy: 0 });
        return 'soft';
      }
      if (waitingWarnedAt === null || t - waitingWarnedAt >= logEveryMs) {
        warn(`${line(used, limit, pct)} — over ${softPct}%: will restart once no session holds work (${busy} do now); at ${hardPct}% it restarts anyway`);
        waitingWarnedAt = t;
      }
      return 'waiting';
    }
    waitingWarnedAt = softSince === null ? null : waitingWarnedAt;
    return null;
  }

  return { tick };
}
