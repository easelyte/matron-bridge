#!/usr/bin/env node
// PreToolUse hook of Codex behind a people chat, on every tool: asks the
// bridge (POST /people-chat-check) whether the call goes on, is the person's
// to allow, or is blocked. Codex can't ask the person after a hook, so this
// one shows the card itself (POST /permission-request) and holds the call
// until it is answered. Prints nothing when the call goes on. No answer blocks
// it. Port, room, wait and token file are baked into the command (never env).
import { setTimeout as delay } from 'node:timers/promises';
import { readApiHeaderFile } from '../lib/api-header-file.js';
import { isDocsTool } from '../lib/docs-tools.js';
import { codexCall, toolName } from '../lib/people-chat-call-codex.js';
import { readStdinText, warnIfNoApiHeaderFile } from './hook-util.mjs';

const REQUEST_MS = 10_000;
const POLL_MS = 1000;
const deny = reason => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
const BROKEN = 'The bridge could not check this call for the people chat, so it is blocked. Try again.';

const value = name => { const at = process.argv.indexOf(name); return at < 0 ? '' : process.argv[at + 1]; };
const port = Number(value('--port'));

async function ask(path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...readApiHeaderFile(value('--auth')) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(REQUEST_MS),
  });
  if (res.status === 401) warnIfNoApiHeaderFile(value('--auth'));
  return res.ok ? res.json() : res.status === 404 && !body ? { answered: true, message: 'Your user stopped this.' } : null;
}

async function main() {
  const raw = JSON.parse(await readStdinText());
  const call = codexCall(raw);
  if (!call || !Number.isInteger(port) || port < 1 || port > 65535) return deny(BROKEN);
  const roomId = value('--room');
  const { decision, reason } = await ask('/people-chat-check', { roomId, id: raw.tool_use_id, call }) ?? {};
  if (decision === 'allow') return null;
  if (decision !== 'ask') return deny((decision === 'deny' && reason) || BROKEN);
  const name = toolName(raw.tool_name);
  // A document goes by its title on the card: its text isn't sent.
  const input = isDocsTool(name) ? { doc_id: raw.tool_input?.doc_id } : raw.tool_input ?? {};
  const card = await ask('/permission-request', { roomId, toolName: name, input, toolUseId: raw.tool_use_id });
  if (card?.behavior === 'allow') return null;
  if (typeof card?.requestId !== 'string') return deny(card?.message || BROKEN);
  for (const until = Date.now() + Number(value('--wait')); Date.now() < until;) {
    await delay(POLL_MS);
    let state = null;
    try { state = await ask(`/permission-request/${card.requestId}`); } catch { /* asked again */ }
    if (state?.answered) return state.behavior === 'allow' ? null : deny(state.message || 'Your user said no to this in Matron.');
  }
  return deny('Your user did not answer the question about this in time. Go on without it.');
}

let out;
try { out = await main(); } catch { out = deny(BROKEN); }
if (out) process.stdout.write(JSON.stringify(out));
process.exit(0);
