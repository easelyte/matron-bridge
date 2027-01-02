import path from 'node:path';
import { buildMcpServers } from './mcp-config.js';
import { realNodePath } from './named-node.js';

// BRIDGE_CODEX.md marks the part only the legacy exec transport needs with
// these two lines. App-server sessions do not get that part; no session gets
// the marker lines. A prompt without the pair passes through unchanged.
const LEGACY_ONLY = /<!-- legacy-exec-only:start -->\r?\n([\s\S]*?)<!-- legacy-exec-only:end -->(?:\r?\n|$)/;
export function codexBridgeInstructions(prompt, appServer) {
  return prompt.replace(LEGACY_ONLY, (_all, legacy) => (appServer ? '' : legacy));
}

// `toolRole`: the session's BRIDGE_TOOL_ROLE for ask-user (lib/tool-roles.js),
// or null to leave the full tool list.
//
// `chatWork`: offer chat_work_answer (lib/chat-work.js).
//
// `peopleChat`: the tools of a session behind a people chat.
//
// `secrets`: the store from lib/mcp-secrets.js. codexMcpPlan also reports
// `skipped` (extras left out for a missing secret).
export function codexMcpConfig(opts = {}) {
  return codexMcpPlan(opts).config;
}

export function codexMcpPlan({ baseConfig, extras = [], bridgeDir, roomId, apiPort, showFileToken, apiHeaderFile = '', toolRole = null, chatWork = false, peopleChat = false,
  nodePath = process.execPath, platform = process.platform, secrets = null } = {}) {
  const { config, skipped } = buildMcpServers({ baseConfig, extras, platform, askUserBaseDir: bridgeDir, execPath: nodePath, secrets });
  const servers = {};
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (server.command) {
      servers[name] = { command: server.command === 'node' ? nodePath : server.command,
        args: server.args || [], env: { ...(server.env || {}) },
        tool_timeout_sec: 600, enabled: true };
    } else if (server.url) servers[name] = { url: server.url, http_headers: server.headers || {}, enabled: true };
  }
  for (const name of ['ask-user', 'show-file']) {
    if (!servers[name]) continue;
    if (name === 'show-file' && !showFileToken) { delete servers[name]; continue; }
    // Remote entries have no subprocess environment. Never send local room
    // capabilities or viewer tokens to a configured HTTP server.
    if (!servers[name].command) continue;
    Object.assign(servers[name].env, { BRIDGE_ROOM_ID: roomId,
      BRIDGE_API_URL: `http://127.0.0.1:${apiPort}`, MATRON_BRIDGE_API_PORT: String(apiPort),
      MATRON_BRIDGE_API_HEADER_FILE: apiHeaderFile,
      PATH: `${path.dirname(realNodePath({ execPath: nodePath, platform }))}:${process.env.PATH || ''}` });
    if (name === 'show-file') {
      servers[name].env.SHOW_FILE_TOKEN = showFileToken;
    }
    // Codex asks for approval of every MCP tool call through an elicitation
    // the journal cannot render. The bridge's own local servers are trusted;
    // user-added servers keep Codex's default approval behaviour.
    servers[name].default_tools_approval_mode = 'approve';
    if (name === 'ask-user' && toolRole) servers[name].env.BRIDGE_TOOL_ROLE = toolRole;
    if (name === 'ask-user' && chatWork) servers[name].env.BRIDGE_CHAT_WORK = '1';
    if (name === 'ask-user' && peopleChat) servers[name].env.BRIDGE_PEOPLE_CHAT_SESSION = '1';
    if (name === 'ask-user' && peopleChat?.sendsFiles) servers[name].env.BRIDGE_PEOPLE_CHAT_FILES = '1';
  }
  // Claude's auto-permission shim must not bypass native Codex approvals.
  if (servers['ask-user']) servers['ask-user'].disabled_tools = ['permission_request'];
  return { config: { mcp_servers: servers }, skipped };
}
