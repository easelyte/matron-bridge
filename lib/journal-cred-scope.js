// Credential scoping for bridge-spawned child processes.
//
// Three kinds of bridge secret reach children through `...process.env` today:
//
//   - HMAC_SECRET signs the viewer's file / secret / sensitive-data links. Only
//     the bridge process (index.js, lib/viewer-tokens.js) and the viewer (which
//     loads the same .env itself) use it. No child needs it: the show-file MCP
//     server carries its own per-session SHOW_FILE_TOKEN. Yet every Claude and
//     Codex session inherited it, and anything those sessions start inherits it
//     in turn; a dev server run inside a session can persist its environment to
//     disk (e.g. a bundler's on-disk cache). Anyone holding it can mint viewer
//     links for any path the viewer serves. Stripped from EVERY child.
//
//   - JOURNAL_TOKEN / JOURNAL_TOKEN_FILE is the bridge's agent credential for
//     the journal. It reads every conversation the user has (search, transcript
//     reads, roster), not just this box's. Sessions reach journal search
//     through the bridge-local read proxy (lib/journal-read-proxy.js), so
//     Claude sessions and app-server Codex sessions do not get it (see
//     lib/spawn-env.js). Only the legacy exec Codex transport keeps it, for
//     BRIDGE_CODEX.md's /items HTTP fallback. Children that run a fixed,
//     journal-free job (the `claude -p /usage` one-shot, the codex app-server
//     account reader, ffmpeg/ffprobe, whisper-cli, the sleep command, `ps`)
//     never get it.
//
//   - OPENAI_API_KEY / GEMINI_API_KEY are the summary-model keys (conversation
//     titles and TOC summaries run in the bridge process). Fixed-job children
//     never use them, so stripJournalCreds removes them too. Agent sessions
//     keep them: they are the user's own provider keys, and Codex can
//     authenticate with OPENAI_API_KEY (docs/codex.md), so the codex account
//     reader keeps them as well (keepProviderKeys).
//
//   - MATRON_WAKE_TOKEN guards the loopback /wake route. Only the bridge
//     checks it. Stripped from every child like HMAC_SECRET.
//
// On top of those named secrets, the bridge's own configuration is passed on
// by ALLOWLIST. The bridge's environment is two things mixed together: the
// environment it was started in (the user's login or service environment:
// their PATH, their tool keys, whatever their shell exports) and the keys the
// bridge's .env file set at boot. The first is the user's and passes as it
// always did. The second is bridge configuration, and a key that came from
// .env reaches a child only when childEnvAllows() says a child needs it: the
// usual system variables, the coding agents' own settings (ANTHROPIC_*,
// CLAUDE_*, CODEX_*, OPENAI_*, MCP_*, ...), and the few bridge settings the
// bridge's own child-side scripts read (MCP servers, hooks, the Codex shim).
// The bridge tells this module which keys .env set (setBridgeConfigKeys, at
// boot); with none registered, as in tests, only the named secrets go.
//
// Escape hatch: MATRON_CHILD_ENV_PASS="NAME1,NAME2" (in .env or the service
// environment) passes those .env keys on as well, for an operator who keeps a
// tool's variable in the bridge's .env. It never passes the named secrets
// above, and is itself not passed on.
//
// This stops accidental spread. It is not an OS boundary: a same-uid child
// that goes looking can still read the bridge's .env or token file.
//
// Non-credential journal settings (JOURNAL_WS_URL, JOURNAL_CONTROL_CONVO_ID,
// JOURNAL_CURSOR_FILE) are bridge configuration: set in .env they stay with
// the bridge, except JOURNAL_WS_URL on the legacy exec Codex transport.
//
// Both helpers fail SAFE, never open:
//   - they own the copy, so they never mutate the caller's object; in
//     particular they can be handed `process.env` directly without clobbering
//     the bridge's own credentials;
//   - a missing argument defaults to a sanitized copy of `process.env`, never
//     an inherited full environment (Node treats `env: undefined` as "inherit
//     everything", so a helper that passed undefined through would silently
//     restore the secrets);
//   - an explicitly invalid (non-object, non-nullish) argument throws.

// The dedicated summariser key never belongs in agent child environments.
export const BRIDGE_ONLY_SECRET_KEYS = ['HMAC_SECRET', 'SUMMARY_ANTHROPIC_API_KEY', 'MATRON_WAKE_TOKEN'];

export const CHILD_ENV_PASS_VAR = 'MATRON_CHILD_ENV_PASS';

// .env keys a child may still get, by exact name (compared upper-cased, so
// Windows' `Path` and lower-case proxy variables match too).
const CHILD_ENV_ALLOWED_NAMES = new Set([
  // System
  'PATH', 'PATHEXT', 'HOME', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE',
  'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'EDITOR', 'VISUAL', 'PAGER',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'HOMEDRIVE', 'HOMEPATH',
  // Coding agents and the tools they drive
  'GITHUB_TOKEN', 'MAX_THINKING_TOKENS', 'MAX_MCP_OUTPUT_TOKENS', 'USE_BUILTIN_RIPGREP', 'IS_SANDBOX',
  'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'CLOUD_ML_REGION', 'RUST_LOG',
  // Provider keys: kept or stripped by keepProviderKeys, not by this list.
  'OPENAI_API_KEY', 'GEMINI_API_KEY',
  // Bridge settings read child-side: the ask-user MCP server and permission
  // prompt, the Bash output hook, the browser extra's display wrapper, the
  // Codex shim, the named-node launcher.
  'PERMISSION_PROMPT_TIMEOUT_MS', 'MATRON_LIVE_OUTPUT_MAX_BYTES', 'XVFB_WRAP_XVFB_BIN',
  'MATRON_CODEX_REAL_BIN', 'MATRON_CODEX_LABEL', 'MATRON_CODEX_MAX_RUN_MS',
  'MATRON_NAMED_NODE', 'MATRON_NAMED_NODE_DIR', 'MATRON_NAMED_NODE_FORCE', 'NODE_BIN',
  // Set per session by the bridge anyway; listed so a fixed-job child that
  // only inherits them still finds the bridge.
  'MATRON_BRIDGE_API_PORT', 'BRIDGE_API_URL',
]);
// .env keys a child may still get, by prefix: the agents' own settings.
const CHILD_ENV_ALLOWED_PREFIXES = [
  'LC_', 'XDG_', 'ANTHROPIC_', 'CLAUDE_', 'CODEX_', 'OPENAI_', 'MCP_', 'ENABLE_', 'DISABLE_',
  'BASH_', 'AWS_', 'VERTEX_', 'GH_',
];

// Whether a key that came from the bridge's .env may reach a child.
export function childEnvAllows(name) {
  if (typeof name !== 'string' || !name) return false;
  const n = name.toUpperCase();
  return CHILD_ENV_ALLOWED_NAMES.has(n) || CHILD_ENV_ALLOWED_PREFIXES.some((p) => n.startsWith(p));
}

let bridgeConfigKeys = new Set();
// The keys the bridge's .env set at boot (index.js). Called once at startup;
// a later call replaces the set.
export function setBridgeConfigKeys(keys) {
  bridgeConfigKeys = new Set(Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : []);
}

// The names MATRON_CHILD_ENV_PASS lists (comma- or space-separated).
function passList(env) {
  const raw = env?.[CHILD_ENV_PASS_VAR];
  if (typeof raw !== 'string') return new Set();
  return new Set(raw.split(/[\s,]+/).map((n) => n.trim().toUpperCase()).filter((n) => /^[A-Z_][A-Z0-9_]*$/.test(n)));
}

// Drop, from a copy the caller owns, every .env key no child needs.
function dropBridgeConfig(out, env, configKeys) {
  const keys = configKeys instanceof Set ? configKeys : new Set(Array.isArray(configKeys) ? configKeys : []);
  const pass = passList(env);
  for (const key of keys) {
    if (!Object.hasOwn(out, key)) continue;
    if (childEnvAllows(key) || pass.has(key.toUpperCase())) continue;
    delete out[key];
  }
  delete out[CHILD_ENV_PASS_VAR];
  return out;
}

export const JOURNAL_CHILD_STRIPPED_KEYS = ['JOURNAL_TOKEN', 'JOURNAL_TOKEN_FILE'];

export const PROVIDER_API_KEYS = ['OPENAI_API_KEY', 'GEMINI_API_KEY'];

// A COPY of `env` without the bridge-only secrets and without the bridge
// configuration no child needs (see the allowlist above). For the legacy
// exec Codex transport, which keeps the journal token its /items fallback
// relies on, and the journal URL it builds that fallback's address from.
// `configKeys` overrides the registered .env keys (tests).
export function stripBridgeOnlySecrets(env = process.env, { configKeys = bridgeConfigKeys } = {}) {
  if (env !== null && typeof env !== 'object') {
    throw new TypeError('stripBridgeOnlySecrets: env must be an object');
  }
  const out = { ...env };
  const keep = Object.fromEntries(['JOURNAL_TOKEN', 'JOURNAL_TOKEN_FILE', 'JOURNAL_WS_URL']
    .filter((k) => Object.hasOwn(out, k)).map((k) => [k, out[k]]));
  dropBridgeConfig(out, env ?? {}, configKeys);
  Object.assign(out, keep);
  for (const key of BRIDGE_ONLY_SECRET_KEYS) delete out[key];
  return out;
}

// A COPY of `env` without the journal credential, the bridge-only secrets and
// (unless keepProviderKeys) the summary-model provider keys. For every other
// child spawn; agent sessions and the codex account reader pass
// keepProviderKeys.
export function stripJournalCreds(env = process.env, { keepProviderKeys = false, configKeys = bridgeConfigKeys } = {}) {
  if (env !== null && typeof env !== 'object') {
    throw new TypeError('stripJournalCreds: env must be an object');
  }
  const out = stripBridgeOnlySecrets(env ?? {}, { configKeys });
  for (const key of JOURNAL_CHILD_STRIPPED_KEYS) delete out[key];
  // The journal URL is kept above only for the legacy exec transport's
  // fallback; from .env it is bridge configuration like any other.
  if (configKeys instanceof Set ? configKeys.has('JOURNAL_WS_URL') : Array.isArray(configKeys) && configKeys.includes('JOURNAL_WS_URL')) delete out.JOURNAL_WS_URL;
  if (!keepProviderKeys) for (const key of PROVIDER_API_KEYS) delete out[key];
  return out;
}

// The one way to build a child's environment: `base` (default process.env)
// scoped as above, then `extra` on top (the variables the bridge sets for
// this child on purpose). keepJournalToken is for the legacy exec Codex
// transport only.
export function childEnv(extra = {}, { baseEnv = process.env, keepProviderKeys = false, keepJournalToken = false, configKeys = bridgeConfigKeys } = {}) {
  const scoped = keepJournalToken
    ? stripBridgeOnlySecrets(baseEnv ?? {}, { configKeys })
    : stripJournalCreds(baseEnv ?? {}, { keepProviderKeys, configKeys });
  return { ...scoped, ...(extra && typeof extra === 'object' ? extra : {}) };
}
