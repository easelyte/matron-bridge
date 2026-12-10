// Only classified states and timestamps leave the login-health checks.
export function classifyClaudeAuthText(text) {
  if (typeof text !== 'string') return null;
  if (/\bNot logged in\b/i.test(text)) return 'logged_out';
  if (/Failed to authenticate|OAuth session expired|OAuth token has expired|could not be refreshed|Invalid API key|Please run \/login\b|authentication_error|invalid_grant|\btoken\b[^\n.]{0,80}\brevoked\b/i.test(text)) return 'expired';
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
  const listeners = new Set();
  function update(state, extra = {}) {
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
    snapshot: () => reading && { ...reading },
    onChange: fn => listeners.add(fn),
    clear: () => { reading = null; },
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

// The subscription probe is a `claude -p` one-shot like /usage: it needs no MCP
// server, and loading them can leave stray processes (an xvfb-run browser MCP).
export const CLAUDE_SUBSCRIPTION_PROBE_ARGS = Object.freeze(['-p', '--model', 'haiku', 'Reply with the word OK.', '--output-format', 'text', '--strict-mcp-config']);
