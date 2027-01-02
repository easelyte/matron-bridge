// Child-process environments for bridge-spawned agent sessions.
//
// These used to be object literals inline in index.js, which is an entrypoint
// with no exports, so "what does the child actually get" could only be tested
// by pinning how the literal was spelled. The builders return the env as data
// so tests can assert on the result instead.
//
// Credential scoping lives in lib/journal-cred-scope.js. Sessions reach
// journal search through the bridge-local read proxy
// (lib/journal-read-proxy.js), authenticated by a header file named in
// MATRON_JOURNAL_PROXY_HEADER_FILE, so:
//   - Claude sessions (print + interactive): stripJournalCreds, no journal
//     token, no bridge-only secrets; the user's provider keys are kept.
//   - Codex sessions, on either transport: stripJournalCreds, keeping the
//     provider keys. The legacy exec transport has no Matron MCP tools; it
//     reaches the tracker through the bridge's loopback routes over curl,
//     with the same per-session header file the tools use.
// A session's subagents and tools inherit its env, so this is what keeps the
// token away from them too. It reduces ambient exposure; it is not an OS
// boundary (a same-uid child that knows where the token file lives can still
// read it).
//
// MATRON_CONVO_ID names the session's journal conversation (not the
// bridge-internal room key in BRIDGE_ROOM_ID), so a command the agent runs
// can tell which conversation it was run from. It is a label, not a
// credential: on an ordinary box the agent can set it to anything, so a
// tool may use it to sort or mark results, never to allow or refuse.
// The bridge's own copy, if any, is never passed on.

// Set MATRON_CONVO_ID on a child env, or drop it when the id is not known.
function withConvoId(env, convoId) {
  delete env.MATRON_CONVO_ID;
  if (typeof convoId === 'string' && convoId) env.MATRON_CONVO_ID = convoId;
  return env;
}

import { peopleChatWorkEnabled } from './people-chat-work.js';
import { toolRoleFor } from './tool-roles.js';
import fs from 'node:fs';
import path from 'node:path';
import { stripJournalCreds } from './journal-cred-scope.js';
import { bashTimeoutEnv } from './bash-timeout-env.js';
import { realNodePath } from './named-node.js';

// Prepend the directory of the node binary running the bridge to PATH (once).
// The ask-user MCP server and the matron-tee Bash hook both resolve `node` via
// PATH; when the bridge is launched non-interactively (e.g. launchd) nvm hasn't
// loaded and PATH lacks the node bin dir. Under a macOS named node copy
// (bin/run-named-node) callers pass the real node (realNodePath), since the
// copy's own directory holds no `node`.
// `delimiter` is `:` on POSIX and `;` on Windows (path.delimiter); injectable
// so both shapes are unit-testable on one platform.
export function pathWithNodeBin(existingPath, execPath = process.execPath, delimiter = path.delimiter) {
  const nodeBinDir = path.dirname(execPath);
  const current = existingPath || '';
  return current.split(delimiter).includes(nodeBinDir) ? current : `${nodeBinDir}${delimiter}${current}`;
}

// The PATH a Claude session child gets (shared with buildClaudeSpawnEnv, so a
// probe that resolves `claude` sees the same binary the session will run).
export function claudeSessionPath({ baseEnv = process.env, execPath = process.execPath, platform = process.platform, pathDelimiter = path.delimiter } = {}) {
  return pathWithNodeBin(baseEnv.PATH, realNodePath({ execPath, env: baseEnv, platform }), pathDelimiter);
}

// The `claude` a session would launch, resolved against the session PATH.
// A relative or empty PATH entry ahead of the first hit resolves against each
// session's own workdir, so no single answer holds for every session: null
// ("cannot verify") then, as when nothing is found.
//
// On Windows the session runs spawn('claude') without a shell, and libuv's
// search_path (src/win/process.c) resolves a bare name (no path separator or
// drive colon) by looking in the child's working directory (options.cwd)
// first, then each PATH entry. In every directory a name without an extension
// is tried as .com, then .exe; a .cmd/.bat shim is never found. The probe
// mirrors that, so `cwd` is required there: without it the answer could
// differ per session, and null ("cannot verify") is returned. POSIX execvp
// does not search the cwd, so `cwd` is ignored off Windows.
//
// libuv only searches the cwd when NeedCurrentDirectoryForExePathW says so,
// which is false once NoDefaultCurrentDirectoryInExePath is set (any value) in
// the spawning process's own environment, i.e. the bridge's. `hostEnv` is that
// environment; its names are case-insensitive on Windows.
export function windowsSkipsCwdSearch(hostEnv = process.env) {
  return Object.keys(hostEnv || {}).some((k) => k.toLowerCase() === 'nodefaultcurrentdirectoryinexepath');
}

export function resolveClaudeOnPath(sessionPath, { platform = process.platform, delimiter = path.delimiter, cwd, hostEnv = process.env } = {}) {
  const win = platform === 'win32';
  const exts = win ? ['.com', '.exe'] : [''];
  const dirs = String(sessionPath || '').split(delimiter);
  if (win && !windowsSkipsCwdSearch(hostEnv)) {
    if (typeof cwd !== 'string' || !cwd) return null;
    dirs.unshift(path.resolve(cwd));
  }
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) return null;
    for (const ext of exts) {
      const candidate = path.join(dir, `claude${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) { fs.accessSync(candidate, fs.constants.X_OK); return candidate; }
      } catch { /* not here */ }
    }
  }
  return null;
}

// `claude --version` for the binary a session would launch: resolved with the
// session PATH (see claudeSessionPath) and the session's working directory
// (searched first on Windows), journal credentials stripped. '' when it cannot
// be resolved or read, which callers treat as unverifiable.
export function readClaudeVersion({ baseEnv = process.env, execPath = process.execPath, platform = process.platform, pathDelimiter = path.delimiter, cwd, hostEnv = process.env, exec } = {}) {
  const sessionPath = claudeSessionPath({ baseEnv, execPath, platform, pathDelimiter });
  const bin = resolveClaudeOnPath(sessionPath, { platform, delimiter: pathDelimiter, cwd, hostEnv });
  if (!bin) return '';
  try {
    return exec(bin, ['--version'], {
      encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      env: { ...stripJournalCreds(baseEnv), PATH: sessionPath },
    });
  } catch {
    return '';
  }
}

// Env for a Claude session child: the stream-json --print session and the
// interactive (PTY) session get the same shape.
export function buildClaudeSpawnEnv({
  baseEnv = process.env,
  execPath = process.execPath,
  roomId,
  convoId,
  apiPort,
  journalProxyHeaderFile,
  apiHeaderFile,
  pluginCacheDir,
  showBashOutput,
  showFileToken,
  coordinator,
  roleKnown,
  claudeaiConnectors = false,
  peopleChat = false,
  pathDelimiter = path.delimiter,
  platform = process.platform,
} = {}) {
  if (baseEnv === null || typeof baseEnv !== 'object') {
    throw new TypeError('buildClaudeSpawnEnv: baseEnv must be an object');
  }
  const env = {
    ...stripJournalCreds(baseEnv, { keepProviderKeys: true }),
    PATH: claudeSessionPath({ baseEnv, execPath, platform, pathDelimiter }),
    CLAUDECODE: '',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
    // Raise the Bash-tool timeout floor above the 2-min built-in default so long
    // Codex reviews / test suites in bridge sessions aren't SIGTERM'd mid-run.
    // Operator-overridable via BASH_DEFAULT_TIMEOUT_MS / BASH_MAX_TIMEOUT_MS in
    // the bridge env (read from baseEnv inside the helper; explicit wins).
    ...bashTimeoutEnv(baseEnv),
    BRIDGE_ROOM_ID: roomId,
    MATRON_BRIDGE_API_PORT: String(apiPort),
    // Path of the 0600 file holding the read-proxy capability header. The
    // capability value itself never goes into the env or argv.
    MATRON_JOURNAL_PROXY_HEADER_FILE: journalProxyHeaderFile || '',
    // Path of the 0600 file holding this session's loopback API token header
    // (lib/api-auth.js). Like the proxy capability, never the value itself.
    MATRON_BRIDGE_API_HEADER_FILE: apiHeaderFile || '',
    // Env is fixed at spawn time; toggling the flag later requires
    // !restart to take effect.
    MATRON_BASH_TEE_ENABLED: showBashOutput ? '1' : '0',
    CLAUDE_CODE_PLUGIN_CACHE_DIR: pluginCacheDir,
    // Load every MCP tool up front instead of letting Claude Code defer
    // them behind ToolSearch. With deferral on, the item_* tools (and the
    // rest of ask-user) reach the model only as names in a reminder, and a
    // tool that needs a schema lookup before its first call is a tool the
    // model reaches for last: a fleet survey on 2026-09-09 found not one
    // item_* call on any box other than the one whose sessions were
    // steered to them by hand, while questions went out as prose. The
    // cost is a larger (cached) tool prefix per request. Values: `false`
    // loads everything; `auto:N` defers past N% of context. Operators can
    // set it in the bridge's `.env` like any other setting (dotenv loads
    // that with `override: true` at startup, so `.env` beats the service
    // environment — the same rule as for every other bridge setting), and
    // whatever `process.env` holds by now wins over the default.
    // A session with claude.ai connectors cannot afford the load-everything
    // default (two connectors add ~98k tokens per request without deferral),
    // so it forces deferral on whatever the operator set; the bridge's own
    // servers stay loaded via `alwaysLoad` (lib/claudeai-connectors.js).
    ENABLE_TOOL_SEARCH: claudeaiConnectors ? 'true' : (baseEnv.ENABLE_TOOL_SEARCH ?? 'false'),
    // No MCP_TOOL_TIMEOUT default here. #254 briefly injected a 10-minute
    // backstop so a wedged MCP server couldn't hang a turn forever, but a
    // hard kill also cut off legitimately long calls (long builds, big test
    // runs, patient subagents). The slow-tool notices in index.js make a hung
    // call visible instead and leave the cancel decision with the user. An
    // operator who wants the hard cap can still set MCP_TOOL_TIMEOUT in the
    // bridge's own env; it passes through.
  };
  // The show-file token is per session: never inherit one from the bridge env.
  delete env.SHOW_FILE_TOKEN;
  if (showFileToken) env.SHOW_FILE_TOKEN = showFileToken;
  // Roles are per session (lib/tool-roles.js). Unknown journal state keeps
  // the full tool list; BRIDGE_TOOL_FILTER=0 turns the filter off.
  delete env.BRIDGE_TOOL_ROLE;
  const toolRole = toolRoleFor({ baseEnv, coordinator, roleKnown });
  if (toolRole) env.BRIDGE_TOOL_ROLE = toolRole;
  // Offers chat_work_answer (lib/chat-work.js).
  delete env.BRIDGE_CHAT_WORK;
  // The session behind a people chat has tools of its own instead.
  delete env.BRIDGE_PEOPLE_CHAT_SESSION;
  delete env.BRIDGE_PEOPLE_CHAT_FILES;
  if (peopleChat?.sendsFiles) env.BRIDGE_PEOPLE_CHAT_FILES = '1';
  if (peopleChat) env.BRIDGE_PEOPLE_CHAT_SESSION = '1';
  else if (peopleChatWorkEnabled(baseEnv)) env.BRIDGE_CHAT_WORK = '1';
  return withConvoId(env, convoId);
}

// Env for a Codex session child (app-server or legacy exec transport).
//
// Neither transport gets the journal token. App-server sessions use the
// ask-user MCP tools (item_*, mission_*) for the tracker; the legacy exec
// transport has no Matron MCP tools and calls the same bridge loopback routes
// over curl (BRIDGE_CODEX.md), authenticated by MATRON_BRIDGE_API_HEADER_FILE.
// Both use the read proxy for search.
export function buildCodexSpawnEnv({
  baseEnv = process.env,
  roomId,
  convoId,
  apiPort,
  journalProxyHeaderFile,
  apiHeaderFile,
} = {}) {
  if (baseEnv === null || typeof baseEnv !== 'object') {
    throw new TypeError('buildCodexSpawnEnv: baseEnv must be an object');
  }
  return withConvoId({
    ...stripJournalCreds(baseEnv, { keepProviderKeys: true }),
    BRIDGE_ROOM_ID: roomId,
    MATRON_BRIDGE_API_PORT: String(apiPort),
    MATRON_JOURNAL_PROXY_HEADER_FILE: journalProxyHeaderFile || '',
    MATRON_BRIDGE_API_HEADER_FILE: apiHeaderFile || '',
  }, convoId);
}
