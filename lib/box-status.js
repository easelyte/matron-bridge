// Pure pieces of the `box_status` report: the Codex rate-limit cache that
// feeds extra `limits.lines`, the wire-line validator, and the re-publish
// cadence. index.js owns the live state and the timer; everything
// here is injectable so it unit-tests without a bridge.

// matron-journal sanitizeSpawnLimits: at most 12 lines survive, and ONE bad
// line rejects the whole limits block — so the bridge validates the Codex
// lines it appends and drops (never truncates) any the journal would refuse.
export const BOX_LIMIT_LINES_MAX = 12;
const LIMIT_STR_CAP = 100;
const RESETS_AT_CAP = 40;

// Re-publish box_status this often while connected, so the journal's copy
// (and the vitals in it) is never more than ~5 min stale.
export const BOX_STATUS_REPUBLISH_MS = 5 * 60 * 1000;

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const capStr = (v, cap) => typeof v === 'string' && v.length > 0 && v.length <= cap;

// Would matron-journal accept this limits line? Mirrors sanitizeSpawnLimits
// (id/label non-empty ≤100, integer percent, optional resets ≤100 /
// resets_at ≤40), narrowed to 0..100 which is all codexLimitLines emits.
export function isWireLimitLine(l) {
  if (!isPlainObject(l)) return false;
  if (!capStr(l.id, LIMIT_STR_CAP) || !capStr(l.label, LIMIT_STR_CAP)) return false;
  if (!Number.isInteger(l.percent) || l.percent < 0 || l.percent > 100) return false;
  if (l.resets !== undefined && !capStr(l.resets, LIMIT_STR_CAP)) return false;
  if (l.resets_at !== undefined && !capStr(l.resets_at, RESETS_AT_CAP)) return false;
  return true;
}

// Account-scoped Codex rate-limit lines for box_status. `read` is
// () => codexAccountReader.read(DEFAULT_WORKDIR) (lib/codex-account.js, which
// runs `account/rateLimits/read` and `account/read` through
// withCodexAppServer); `available` is detectCodexBinary. Same throttle
// discipline as index.js's usageLimitsCache — at most one read per
// refreshMs, a failure counts as an attempt (no spawn storm during an
// outage), concurrent callers share one in-flight read — but the two times
// are kept apart: `attemptedAt` drives the throttle, `fetchedAt` is when the
// held lines were actually measured (buildLimits reports it as
// limits.codex.as_of), so a failed read keeps the previous lines WITHOUT
// making them look freshly sampled. onFresh fires only when new lines landed
// (index.js re-publishes box_status there).
//
// `cache.account` is the Codex login the lines belong to ({id?, email?,
// plan?}, see codexAccountIdentity). A read that names a different account
// but returns no limits drops the held lines: they were the old account's.
// `refresh({ force: true })` skips the throttle and is passed on to `read`, so
// the reader skips its own cache too. A forced refresh that finds an unforced
// read in flight waits for it, then makes its own forced read: sharing the
// unforced one could hand back the reader's cached (possibly failed) result.
export function createCodexLimitsRefresher({ read, available, refreshMs, now = Date.now, onFresh = () => {}, onReading = () => {} }) {
  const cache = { lines: null, streamAt: 0, fetchedAt: 0, attemptedAt: 0, inflight: null, inflightForced: false, account: null };
  function refresh({ force = false } = {}) {
    if (cache.inflight) {
      if (!force || cache.inflightForced) return cache.inflight;
      return cache.inflight.then(() => refresh({ force: true }));
    }
    let can;
    try { can = available() === true; } catch { can = false; }
    if (!can) {
      onReading(null);
      cache.lines = null;
      cache.account = null;
      cache.streamAt = 0;
      return null;
    }
    if (!force && now() - cache.attemptedAt < refreshMs) return null;
    cache.attemptedAt = now();
    cache.inflightForced = force;
    cache.inflight = Promise.resolve()
      .then(() => read({ force }))
      .then((value) => {
        if (!isPlainObject(value)) return false;
        onReading(value);
        const account = isPlainObject(value.account) ? value.account : null;
        if (account && cache.account && accountKey(account) !== accountKey(cache.account)) {
          cache.lines = null;
          cache.fetchedAt = 0;
          cache.streamAt = 0;
        }
        if (account) cache.account = account;
        if (value.limitsError || !Array.isArray(value.limits)) return false;
        if (!force && cache.streamAt > cache.attemptedAt) return false;
        cache.lines = value.limits;
        cache.fetchedAt = now();
        try { onFresh(); } catch { /* a publish failure must not poison the cache */ }
        return true;
      }, () => false)
      .finally(() => { cache.inflight = null; });
    return cache.inflight;
  }
  return { cache, refresh };
}

// One string per login, for "is this still the same account?". Fields that
// are absent compare as empty, so a login that gains an org id on a later
// read (an older CLI wrote none) counts as a change only when one was known.
export function accountKey(identity) {
  if (!isPlainObject(identity)) return '';
  const part = (v) => (typeof v === 'string' ? v.toLowerCase() : '');
  return [part(identity.id), part(identity.email), part(identity.org_id)].join('|');
}

// Drops the cached Claude lines when the login they were read under is not
// the current one (a re-login, a logout, a switch of organisation): until a
// fresh read lands, the box has no Claude reading rather than the previous
// account's numbers under the new account's name. Also clears the throttle
// so the next refresh runs at once. `cache.identityKey` is stamped by the
// refresh that filled the lines (accountKey of the login at read time);
// undefined means the cache was never filled. Returns true when it cleared.
export function reconcileLimitsIdentity(cache, identity) {
  if (!cache || cache.identityKey === undefined) return false;
  const key = accountKey(identity);
  if (cache.identityKey === key) return false;
  cache.lines = null;
  cache.fetchedAt = 0;
  cache.okAt = 0;
  cache.streamAt = 0;
  cache.attemptedAt = 0;
  cache.identityKey = undefined;
  return true;
}

// When to read the Claude meters outside spawn and stall refreshes.
// Each read boots a `claude` process, and a host that counts a
// running claude process as activity would never let an idle box sleep if
// the heartbeat kept reading, so an idle box does NOT read: clients grey a
// stale reading by its as_of instead.
//   - never while a read is in flight, and never inside `refreshMs` (the
//     5-minute floor) of the last attempt;
//   - after 30 minutes without a stream reading or fallback attempt while live;
//   - after 30 minutes without a successful /usage read while live, when the
//     cache holds a row the stream never carries (a per-model week): on a busy
//     box the stream keeps `fetchedAt` fresh, so that row would otherwise keep
//     an old number under a new as_of for hours;
//   - in the last `preResetWindowMs` before a known weekly reset, on every
//     heartbeat past the floor, but only when a session was live within
//     `recentActivityMs` (`lastActiveAt`), so the week's final reading is
//     taken minutes before the reset on a box that was just in use.
export const PRE_RESET_WINDOW_MS = 30 * 60 * 1000;
export const PRE_RESET_RECENT_ACTIVITY_MS = 60 * 60 * 1000;

// The earliest weekly reset (a `week…` line's resets_at) that falls in
// (now, now + windowMs], or null.
export function upcomingWeeklyReset(lines, now, windowMs = PRE_RESET_WINDOW_MS) {
  let best = null;
  for (const l of Array.isArray(lines) ? lines : []) {
    if (!isPlainObject(l) || typeof l.id !== 'string' || !l.id.startsWith('week')) continue;
    const at = typeof l.resets_at === 'string' ? Date.parse(l.resets_at) : NaN;
    if (!Number.isFinite(at) || at <= now || at > now + windowMs) continue;
    if (best === null || at < best) best = at;
  }
  return best;
}

// Rows only /usage reports; the session stream carries the other two.
const STREAMED_LIMIT_IDS = new Set(['session', 'week_all']);
const hasUsageOnlyRow = (lines) => (Array.isArray(lines) ? lines : [])
  .some((l) => isPlainObject(l) && typeof l.id === 'string' && !STREAMED_LIMIT_IDS.has(l.id));

export function claudeLimitsHeartbeatDue({
  cache, now, liveSessions = 0, lastActiveAt = 0, refreshMs,
  preResetWindowMs = PRE_RESET_WINDOW_MS, recentActivityMs = PRE_RESET_RECENT_ACTIVITY_MS,
}) {
  if (!cache || cache.inflight) return false;
  // attemptedAt is stamped when a read ENDS (it can take a minute), and the
  // heartbeat ticks every refreshMs: without a little slack every other tick
  // would fall just short of the floor. Reads still start >= refreshMs apart.
  const slack = Math.min(HEARTBEAT_SLACK_MS, refreshMs / 5);
  if (now - (cache.attemptedAt || 0) + slack < refreshMs) return false;
  if (liveSessions > 0 && now - Math.max(cache.streamAt || 0, cache.attemptedAt || 0) >= 30 * 60_000) return true;
  if (liveSessions > 0 && hasUsageOnlyRow(cache.lines) && now - (cache.okAt || 0) >= 30 * 60_000) return true;
  const recentlyActive = liveSessions > 0 || Number.isFinite(lastActiveAt) && lastActiveAt > 0 && now - lastActiveAt <= recentActivityMs;
  return recentlyActive && upcomingWeeklyReset(cache.lines, now, preResetWindowMs) !== null;
}
const HEARTBEAT_SLACK_MS = 60_000;

// How long shutdown waits for a fresh reading before its last report. The
// last report before a box sleeps is what every client sees until it wakes,
// so it should not carry hours-old numbers; but a stop must not hang on a
// slow `/usage` either. SHUTDOWN_LIMITS_WAIT_MS overrides; 0 turns it off.
//
// A restart never waits: the box is not going to sleep, and the new process
// reports again at boot. 'code-update' is a self-restart onto new code and
// 'heap' is a restart before the heap runs out (lib/heap-guard.js), and
// 'http' is POST /shutdown, which only restart.ps1 sends (Windows ends the
// process without any handler when the machine itself stops); restart.ps1
// gives the port 20 s before it kills the process tree, which would lose the
// last report and the outbox flush. A SIGTERM cannot tell a deploy restart
// from a stop, so its wait is capped at SHUTDOWN_LIMITS_WAIT_MAX_MS: well
// inside launchd's 20 s and systemd's 90 s before they kill the process.
export const DEFAULT_SHUTDOWN_LIMITS_WAIT_MS = 8_000;
export const SHUTDOWN_LIMITS_WAIT_MAX_MS = 8_000;
const RESTART_SHUTDOWN_SIGNALS = new Set(['code-update', 'http', 'heap']);
export function shutdownLimitsWaitMs(env = process.env, signal = null) {
  if (RESTART_SHUTDOWN_SIGNALS.has(signal)) return 0;
  const raw = String(env.SHUTDOWN_LIMITS_WAIT_MS ?? '').trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) ? Math.min(n, SHUTDOWN_LIMITS_WAIT_MAX_MS) : DEFAULT_SHUTDOWN_LIMITS_WAIT_MS;
}

// Coalesce only stream-triggered reports; other successful reports also
// acknowledge their values, avoiding duplicate reports after a heartbeat.
export function createStreamStatusDebouncer({ snapshot, publish, delayMs = 60_000 }) {
  let last;
  let timer;
  const key = () => JSON.stringify(snapshot());
  return {
    acknowledge() { last = key(); },
    changed() {
      if (timer || key() === last) return;
      timer = setTimeout(() => {
        timer = null;
        if (key() !== last) publish();
      }, delayMs);
      timer.unref?.();
    },
  };
}
export function codexStreamFresh(cache, now = Date.now()) {
  return !!cache.streamAt && now - cache.streamAt < 5 * 60_000;
}
