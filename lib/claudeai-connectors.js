// claude.ai connectors in bridge Claude sessions: opt-in, allow-list only.
//
// The bridge spawns Claude with --strict-mcp-config, which also blocks the
// account's claude.ai connectors (Notion, Gmail, ...). A session that opts in
// drops that flag and instead fences MCP in two layers (both pinned in the
// inline `--settings`, which outranks the on-disk settings):
//
//   1. `deniedMcpServers` for every local server Claude would otherwise load
//      from ~/.claude.json or a .mcp.json (best effort: names found on disk).
//   2. A PreToolUse hook (hooks/connector-gate.mjs) on every `mcp__` call.
//      It is the enforcement layer, fail-closed: only the bridge's own
//      servers and the tools listed in the `connectors` config pass.
//
// Why a hook and not permission rules: deny always beats allow, so "allow
// these two tools" cannot be written as rules without first knowing every
// other tool name; `allowedMcpServers` cannot admit connectors by name at all
// (see the PR description). The hook sees each call and needs no discovery,
// so a tool a provider adds later stays off until it is listed.
//
// Claude only. Codex threads are not touched: Codex names its tools differently
// and maps apps by opaque ids, so this list cannot drive them (see the PR text).
//
// Config (mcp-config.json / mcp-config.local.json), keyed by the connector's
// name as claude.ai shows it:
//   "connectors": { "Notion": { "allow": ["notion-search", "notion-fetch"] } }

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The pseudo extra that switches the feature on for a session
// (`/start --connectors`, or BRIDGE_CLAUDEAI_CONNECTORS=1 for every session).
export const CONNECTORS_EXTRA = 'connectors';
export const CONNECTOR_SERVER_PREFIX = 'claude_ai_';

// Claude Code names a connector's MCP server from its display name
// "claude.ai <Name>": every character outside [A-Za-z0-9_-] becomes `_`, and
// for claude.ai names runs of `_` collapse and leading/trailing `_` are
// trimmed (read from the CLI's own normaliser, 2.1.326:
// "claude.ai Claude Docs" -> claude_ai_Claude_Docs, "claude.ai Foo (Bar)!"
// -> claude_ai_Foo_Bar). Accepts the bare name ("Notion"), the display form,
// or the server id.
export function connectorServerId(name) {
  const bare = String(name ?? '').trim().replace(/^claude(?:\.|_)ai[ _]+/i, '');
  return `claude.ai ${bare}`.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
}

// The id one connector has in reports and settings, whichever spelling is used.
export const serviceId = (name) => connectorServerId(name).slice(CONNECTOR_SERVER_PREFIX.length).toLowerCase();

// A service picked for one chat (New Chat) travels with the chat's other extras
// as `connectors:<service id>`, so it lasts as long as they do: restarts, resumes
// and model switches included.
const PICK_PREFIX = `${CONNECTORS_EXTRA}:`;
export const isServiceId = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,64}$/.test(value);
export const connectorPick = (id) => `${PICK_PREFIX}${id}`;
export const isConnectorPick = (extra) => typeof extra === 'string' && extra.startsWith(PICK_PREFIX);

// What a chat's extras choose: true for every per-chat service (the
// `--connectors` flag), else the ids of the picked ones.
export function chosenConnectors(extras) {
  if (extras.includes(CONNECTORS_EXTRA)) return true;
  return [...new Set(extras.filter(isConnectorPick).map((extra) => extra.slice(PICK_PREFIX.length)).filter(isServiceId))].sort();
}

// The extras of a chat that is restarted or resumed with `flags`, which replace
// its earlier flags. Picks are no flags: they stay. The apps turn browser tools on
// with `--browser` plus every extra the chat shows, and it shows `connectors` also
// when they are on by default or by picks. There it must not choose them all, also
// not when the picks were switched off since and the app shows an older state.
export function extrasWithFlags(flags, carried, { connectorsOn = false } = {}) {
  if (!flags.length) return carried;
  const repeated = (connectorsOn || carried.some(isConnectorPick)) && !carried.includes(CONNECTORS_EXTRA) && flags.includes('browser');
  return [...flags.filter((flag) => !(repeated && flag === CONNECTORS_EXTRA)), ...carried.filter(isConnectorPick)];
}

// MCP resources are read through three built-in tools that carry the server in
// their input, not in the tool name, so the `mcp__` gate never sees them.
// Connector sessions disallow all three (a repeated --disallowed-tools flag
// accumulates).
export const CONNECTOR_DISALLOWED_TOOLS = ['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool'];

// Normalise the `connectors` config block to { servers: {id: [tool, ...]},
// warnings }. Tools are bare names; a prefixed `mcp__...` name is dropped with
// a warning (it would never match, and silently ignoring it would read as
// "allowed").
export function parseConnectorPolicy(raw) {
  const servers = {};
  const warnings = [];
  if (raw === undefined || raw === null) return { servers, warnings };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { servers, warnings: ['"connectors" must be an object keyed by connector name; ignoring it'] };
  }
  for (const [name, entry] of Object.entries(raw)) {
    if (name.startsWith('_')) continue; // _comment keys
    const id = connectorServerId(name);
    if (id === 'claude_ai') { warnings.push(`connector "${name}" has no usable name; ignoring it`); continue; }
    const allow = entry && typeof entry === 'object' ? entry.allow : undefined;
    if (!Array.isArray(allow)) {
      warnings.push(`connector "${name}" has no "allow" list; none of its tools are enabled`);
      servers[id] = servers[id] || [];
      continue;
    }
    const tools = new Set(servers[id] || []);
    for (const t of allow) {
      const tool = typeof t === 'string' ? t.trim() : '';
      if (!tool || tool.startsWith('mcp__') || tool.includes('*')) {
        warnings.push(`connector "${name}": "${t}" is not a bare tool name; ignoring it`);
        continue;
      }
      tools.add(tool);
    }
    servers[id] = [...tools].sort();
  }
  return { servers, warnings };
}

// True when at least one connector lists at least one tool.
export function hasEnabledConnectors(policy) {
  return Object.values(policy?.servers || {}).some((tools) => tools.length > 0);
}

// Split `mcp__<server>__<tool>`; null for anything else.
export function splitMcpToolName(toolName) {
  if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const i = rest.indexOf('__');
  if (i <= 0 || i + 2 >= rest.length) return { server: rest, tool: '' };
  return { server: rest.slice(0, i), tool: rest.slice(i + 2) };
}

// The gate's verdict for one tool call. null = no opinion (the bridge's own
// servers, non-MCP tools, listed connector tools: other gates still apply).
// Otherwise { decision: 'deny', reason }.
export function connectorGateDecision(toolName, policy) {
  const parts = splitMcpToolName(toolName);
  if (!parts) return null;
  // Match the bridge's own servers by their full names (a configured name may
  // itself contain `__`). `mcp__ask-user__x__run` starts with `mcp__ask-user__`
  // but its remainder `x__run` contains `__`: Claude Code resolves that to a
  // server named `ask-user__x`, not to one of the bridge's tools, and the
  // bridge's own tools never contain `__`.
  const ownMatches = (policy?.own || []).filter((s) => toolName.startsWith(`mcp__${s}__`));
  if (ownMatches.length > 0) {
    if (ownMatches.some((s) => { const rest = toolName.slice(`mcp__${s}__`.length); return rest !== '' && !rest.includes('__'); })) return null;
    return { decision: 'deny', reason: `The bridge does not recognise ${toolName} as one of its own tools, so it was not allowed.` };
  }
  if ((policy?.own || []).includes(parts.server)) {
    return { decision: 'deny', reason: `The bridge does not recognise ${toolName} as one of its own tools, so it was not allowed.` };
  }
  const allowed = policy?.servers && Object.prototype.hasOwnProperty.call(policy.servers, parts.server)
    ? policy.servers[parts.server] : null;
  if (parts.server.startsWith(CONNECTOR_SERVER_PREFIX)) {
    if (allowed && parts.tool && allowed.includes(parts.tool)) return null;
    return { decision: 'deny', reason: `The bridge does not enable ${parts.server}${parts.tool ? `'s ${parts.tool}` : ''} for this session. Only connector tools listed in the bridge's "connectors" config are allowed.` };
  }
  return { decision: 'deny', reason: `The bridge does not enable the MCP server ${parts.server} in sessions that use claude.ai connectors. Only the bridge's own servers and listed connector tools are allowed.` };
}

// Server names Claude Code would load on its own from user and project
// config, found on disk. Best effort, used only to keep them from loading
// (the hook still blocks their calls). Reads the user-scope and per-project
// entries of ~/.claude.json and .mcp.json in the workdir and its parents.
export function discoverLocalMcpServerNames({ cwd, home = os.homedir(), readFile = (p) => fs.readFileSync(p, 'utf-8'), realpath = (p) => fs.realpathSync(p) } = {}) {
  const names = new Set();
  const read = (p) => { try { return JSON.parse(readFile(p)); } catch { return null; } };
  const take = (obj) => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) for (const n of Object.keys(obj)) names.add(n);
  };
  // Each directory under every spelling Claude Code might key it by: as
  // given, its real path (symlinked homes and checkouts on macOS), and the
  // forward-slash form (~/.claude.json keys on Windows).
  const dirs = [];
  const addDirs = (start) => {
    for (let d = start; d; ) {
      for (const form of [d, d.replace(/\\/g, '/')]) if (!dirs.includes(form)) dirs.push(form);
      const up = path.dirname(d);
      d = up === d ? null : up;
    }
  };
  if (cwd) {
    const abs = path.resolve(cwd);
    addDirs(abs);
    try {
      const real = realpath(abs);
      if (real && real !== abs) addDirs(real);
    } catch { /* not on disk */ }
  }
  const user = read(path.join(home, '.claude.json'));
  take(user?.mcpServers);
  for (const d of dirs) {
    take(user?.projects?.[d]?.mcpServers);
    take(read(path.join(d, '.mcp.json'))?.mcpServers);
  }
  return [...names].sort();
}

// Why a connectors session cannot run, from claude-managed-settings'
// managedHookPolicy(), or null. The allow list is enforced by an inline hook;
// if Claude Code's managed settings stop inline hooks from running, dropping
// strict mode would leave connector tools ungated, so the session stays strict.
// Claude Code applies a hook's `onFailure: "block"` from this release on; an
// older one lets a call through when the gate hook times out or cannot start.
export const MIN_CLAUDE_VERSION = '2.1.295';

// True when `versionText` (`claude --version` output, e.g. "2.1.326 (Claude
// Code)") names a release at or above `min`. Unreadable text is false.
export function claudeVersionAtLeast(versionText, min = MIN_CLAUDE_VERSION) {
  const parse = (v) => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '')); return m ? m.slice(1).map(Number) : null; };
  const have = parse(versionText);
  const need = parse(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i] > need[i];
  return true;
}

export function connectorsBlockedCode(hookPolicy, claudeVersionText) {
  if (!claudeVersionAtLeast(claudeVersionText)) return 'agent_too_old';
  if (!hookPolicy?.bridgeHooksRun) return 'hooks_off';
  return null;
}

export function connectorsBlockedReason(hookPolicy, claudeVersionText) {
  const code = connectorsBlockedCode(hookPolicy, claudeVersionText);
  if (code === 'agent_too_old') {
    return `claude.ai connectors are off for this session: they need Claude Code ${MIN_CLAUDE_VERSION} or newer (older releases let a tool call through when the allow-list hook fails), and the installed version is ${String(claudeVersionText ?? '').trim() || 'unreadable'}.`;
  }
  if (code === null) return null;
  return "claude.ai connectors are off for this session: Claude Code's managed settings stop the bridge's inline hooks from running (disableAllHooks or allowManagedHooksOnly), and the connector allow list is enforced by one.";
}

// The pieces a connectors session adds to its inline `--settings`.
//   own:        the bridge's own server names (generated mcp config)
//   policy:     parseConnectorPolicy(...).servers
//   localNames: discoverLocalMcpServerNames(...)
// Returns { deniedMcpServers, gateArgs }; gateArgs is the single `--policy`
// value for hooks/connector-gate.mjs.
export function connectorSettingsFragment({ own = [], policy = {}, localNames = [] } = {}) {
  const ownSet = new Set(own);
  // A local server named like a connector (`claude_ai_Notion`) is denied like
  // any other: deniedMcpServers matches the real connectors by display name
  // ("claude.ai Notion"), so this cannot switch one off, and leaving it out
  // would let a local server borrow a connector's allow list.
  const denied = localNames.filter((n) => !ownSet.has(n));
  // A local server literally named "claude.ai Notion" is denied under the same
  // name the real connector answers to, so the connector goes with it.
  const warnings = denied
    .filter((n) => /^claude\.ai /i.test(n))
    .map((n) => `a local MCP server is named "${n}", the same as a claude.ai connector; denying it also blocks that connector`);
  return {
    deniedMcpServers: denied.map((serverName) => ({ serverName })),
    // The hook sees the server name as Claude Code builds it into the tool name:
    // every character outside [A-Za-z0-9_-] becomes `_` (a server `team.docs` is
    // called `mcp__team_docs__<tool>`).
    gatePolicy: { own: [...new Set([...ownSet].map((n) => n.replace(/[^A-Za-z0-9_-]/g, '_')))].sort(), servers: policy },
    warnings,
  };
}

// Encode/decode the policy for the hook's command line (one shell-safe token).
export function encodeGatePolicy(policy) {
  return Buffer.from(JSON.stringify(policy), 'utf-8').toString('base64url');
}
export function decodeGatePolicy(token) {
  return JSON.parse(Buffer.from(String(token), 'base64url').toString('utf-8'));
}

// The bridge's own servers stay fully loaded under tool search: `alwaysLoad`
// is Claude Code's per-server switch for that. Applied only to connector
// sessions' generated config; the default config is untouched.
export function withAlwaysLoad(config, names) {
  const want = new Set(names);
  const servers = {};
  for (const [name, srv] of Object.entries(config?.mcpServers || {})) {
    servers[name] = want.has(name) && srv && typeof srv === 'object' ? { ...srv, alwaysLoad: true } : srv;
  }
  return { ...config, mcpServers: servers };
}
