// Journal settings for every session. Notices default to true and the home
// zone is unknown until hello_ok, a settings push or GET /settings supplies it.
// Older journals may omit either field or lack the route altogether.
// Same discipline as lib/memory-lookup.js: never throws, never logs the token.

import { validZone } from './user-time.js';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULTS = Object.freeze({ notices: true, time_zone: null });

export function createUserSettings({
  baseUrl,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  log = console,
} = {}) {
  const base = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
  let notices = DEFAULTS.notices;
  let timeZone = DEFAULTS.time_zone;
  // Bumped by apply(): a GET already in flight when a pushed frame lands
  // carries an answer from before the frame, so it must not overwrite it.
  let noticesEpoch = 0;
  let zoneEpoch = 0;
  let warnedFailure = false;

  function warn(msg) {
    try { log.warn(msg); } catch { /* logging must never throw */ }
  }

  // A partial push can supersede just one field of a pending GET.
  function apply(settings, started = null) {
    if (!settings || typeof settings !== 'object') return false;
    let applied = false;
    if (typeof settings.notices === 'boolean' && (!started || started.notices === noticesEpoch)) {
      notices = settings.notices;
      noticesEpoch += 1;
      applied = true;
    }
    const zone = validZone(settings.time_zone);
    if ((zone || settings.time_zone === null) && (!started || started.zone === zoneEpoch)) {
      timeZone = zone;
      zoneEpoch += 1;
      applied = true;
    }
    return applied;
  }

  async function refresh() {
    if (!base) return snapshot();
    const startedAt = { notices: noticesEpoch, zone: zoneEpoch };
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch { /* best effort */ } }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchImpl(`${base}/settings`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      // A journal without the route has no such setting: the default stands.
      if (res.status === 404) return snapshot();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (apply(data, startedAt)) warnedFailure = false;
    } catch (e) {
      if (!warnedFailure) {
        warnedFailure = true;
        warn(`[settings] GET /settings failed (${e?.name === 'AbortError' ? 'timed out' : e?.message ?? 'unreachable'}) — keeping notices=${notices}`);
      }
    } finally {
      clearTimeout(timer);
    }
    return snapshot();
  }

  // hello_ok's settings, or null when that hello_ok carried none (an older
  // journal): then ask the route instead.
  function onHello(settings) {
    if (apply(settings)) return Promise.resolve(snapshot());
    return refresh();
  }

  function snapshot() {
    return { notices, time_zone: timeZone };
  }

  return { apply, onHello, refresh, snapshot, notices: () => notices, timeZone: () => timeZone };
}
