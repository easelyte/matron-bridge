#!/usr/bin/env node
// The foreign-turn gate (lib/foreign-turn.js) as a Codex PreToolUse hook, for
// a turn another person started on a Codex session (lib/codex-foreign-gate.js).
// The bridge adds it to that turn's thread only, with `onFailure: "block"`, so
// a hook that crashes or times out blocks the call too.
//
// Two layers, both closed by default:
//   1. a tool-name allowlist: only the Matron room, tracker and foreign_*
//      tools the Claude gate can allow (foreignAllowedToolNames). Everything
//      else (shell, apply_patch, subagents, image and resource tools, other
//      MCP servers, ChatGPT apps, tools this version has not heard of) is
//      denied here without asking the bridge;
//   2. the bridge's own decision for the call's arguments (POST
//      /foreign-check, strict: no foreign turn on record means deny).
// There is no flag-file fallback: a bridge that cannot be reached denies.
//
// Usage (baked into the thread's config by the bridge):
//   node codex-foreign-gate.mjs --port <port> --room <room> --auth <token file>
import { readApiHeaderFile } from '../lib/api-header-file.js';
import { foreignAllowedToolNames, bridgeToolName } from '../lib/foreign-turn.js';
import { readStdinText, warnIfNoApiHeaderFile } from './hook-util.mjs';

const deny = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});
const DENY_UNCONFIRMED = deny('This turn was started by another person and the Matron bridge could not confirm this call is allowed, so it is blocked. Reply in the room with agent_chat_send, or ask your user with foreign_action_request.');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === '--port') out.port = argv[i + 1];
    if (argv[i] === '--room') out.room = argv[i + 1];
    if (argv[i] === '--auth') out.auth = argv[i + 1];
  }
  return out;
}

// The hook's answer: null lets the call go on (to Codex's own permission
// flow), an object is a deny to print.
export async function decide({ input, argv = [], fetchImpl = fetch, allowed = foreignAllowedToolNames() } = {}) {
  let parsed;
  try { parsed = JSON.parse(input); } catch { return DENY_UNCONFIRMED; }
  const toolName = bridgeToolName(parsed?.tool_name);
  if (!toolName || !allowed.has(toolName)) {
    return deny(`Not allowed in a turn another person started: ${typeof parsed?.tool_name === 'string' ? parsed.tool_name : 'that tool'} is not available here. Reply in the room with agent_chat_send; to tell your own user, use foreign_notice.`);
  }
  const { port, room, auth } = parseArgs(argv);
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || !room) return DENY_UNCONFIRMED;
  try {
    // The token file's header goes only to the bridge on this machine: the
    // host is the literal 127.0.0.1 and the port is the validated number the
    // bridge baked into this command (--port). Nothing in the hook input
    // (stdin: tool_name, tool_input) can change either.
    const res = await fetchImpl(`http://127.0.0.1:${portNum}/foreign-check?room=${encodeURIComponent(room)}&strict=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...readApiHeaderFile(auth) },
      body: JSON.stringify({ ...parsed, tool_name: toolName }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      if (res.status === 401) warnIfNoApiHeaderFile(auth);
      return DENY_UNCONFIRMED;
    }
    const data = await res.json();
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0) return null;
    return data?.hookSpecificOutput?.permissionDecision === 'deny' ? data : DENY_UNCONFIRMED;
  } catch {
    return DENY_UNCONFIRMED;
  }
}

// Run as a hook (not when imported by a test).
if (process.argv[1]?.endsWith('codex-foreign-gate.mjs')) {
  let output;
  try { output = await decide({ input: await readStdinText(), argv: process.argv.slice(2) }); } catch { output = DENY_UNCONFIRMED; }
  if (output) process.stdout.write(JSON.stringify(output));
  process.exit(0);
}
