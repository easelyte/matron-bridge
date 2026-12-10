// Only classified states and timestamps leave the login-health checks.
import { isLoginExpiredText } from './login-expiry.js';
import { isSidechainEvent } from './session-status.js';
import { SYNTHETIC_MODEL } from './stall-detector.js';

// Both print and interactive transcripts carry real API usage on assistant records.
// The Haiku login probe runs at most once per this interval: it is a real
// (if tiny) model call against the user's subscription.
export const CLAUDE_LOGIN_PROBE_MIN_MS = 4 * 60 * 60 * 1000;

export function claudeLoginConfirmed(event) {
  if (event?.type !== 'assistant' || isSidechainEvent(event) ||
      event.isApiErrorMessage === true || event.message?.model === SYNTHETIC_MODEL) return false;
  const usage = event.message?.usage;
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .some(key => Number.isFinite(usage?.[key]) && usage[key] > 0);
}

export function classifyClaudeAuthText(text) {
  if (typeof text !== 'string') return null;
  if (isLoginExpiredText(text)) return /^not logged in\b/i.test(text.trim()) ? 'logged_out' : 'expired';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (isLoginExpiredText(trimmed)) return /^not logged in\b/i.test(trimmed) ? 'logged_out' : 'expired';
  }
  return null;
}

export function classifyCodexAuthError(message) {
  if (typeof message !== 'string') return null;
  if (/\bauthentication required\b/i.test(message)) return 'logged_out';
  if (/\b401\b|\bUnauthorized\b|\brefresh token\b|\binvalid_grant\b|\bsign in again\b/i.test(message)) return 'expired';
  return null;
}

export function createLoginTracker({ now = Date.now } = {}) {
  let reading = null;
  let revision = 0;
  const listeners = new Set();
  function update(state, extra = {}) {
    revision++;
    const checked_at = now();
    const old = reading;
    const expires_at = Object.hasOwn(extra, 'expires_at') ? extra.expires_at : old?.expires_at;
    reading = { state, checked_at,
      ...(state !== 'ok' ? { since: old?.since ?? checked_at } : {}),
      ...(Number.isInteger(expires_at) ? { expires_at } : {}),
    };
    if (old?.state !== state) for (const fn of listeners) fn(state);
  }
  return {
    ok: extra => update('ok', extra),
    fail: (state, extra) => update(state, extra),
    revision: () => revision,
    snapshot: () => reading && { ...reading },
    onChange: fn => listeners.add(fn),
    clear: () => { revision++; reading = null; },
  };
}

export function buildLogins({ claude, codex }) {
  const c = claude?.snapshot();
  const x = codex?.snapshot();
  return c || x ? { ...(c ? { claude: c } : {}), ...(x ? { codex: x } : {}) } : null;
}

export function isClaudeSubscriptionBanner(raw) {
  return /You are currently using your subscription/i.test(raw);
}
