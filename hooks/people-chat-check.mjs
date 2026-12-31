#!/usr/bin/env node
// PreToolUse hook of Claude behind a people chat, on every tool: asks the
// bridge (POST /people-chat-check) whether the call goes on, is the person's
// to allow, or is blocked. Prints nothing when it goes on, so every other gate
// still decides. No answer from the bridge blocks the call. Port, room and
// token file are baked into the command (never env).
import { readApiHeaderFile } from '../lib/api-header-file.js';
import { claudeCall } from '../lib/people-chat-call-claude.js';
import { readStdinText, warnIfNoApiHeaderFile } from './hook-util.mjs';

const WAIT_MS = 10_000;
const output = (permissionDecision, permissionDecisionReason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } });
const DENY = output('deny', 'The bridge could not check this call for the people chat, so it is blocked. Try again.');

const value = name => { const at = process.argv.indexOf(name); return at < 0 ? '' : process.argv[at + 1]; };

async function main() {
  const raw = JSON.parse(await readStdinText());
  const call = claudeCall(raw);
  const port = Number(value('--port'));
  if (!call || !Number.isInteger(port) || port < 1 || port > 65535) return DENY;
  const res = await fetch(`http://127.0.0.1:${port}/people-chat-check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...readApiHeaderFile(value('--auth')) },
    body: JSON.stringify({ roomId: value('--room'), id: raw.tool_use_id, call }), signal: AbortSignal.timeout(WAIT_MS),
  });
  if (res.status === 401) warnIfNoApiHeaderFile(value('--auth'));
  const { decision, reason } = (res.ok && await res.json()) || {};
  if (decision === 'allow') return null;
  return decision === 'ask' ? output('ask', 'Your user decides about this in Matron.') : decision === 'deny' && reason ? output('deny', reason) : DENY;
}

let out;
try { out = await main(); } catch { out = DENY; }
if (out) process.stdout.write(JSON.stringify(out));
process.exit(0);
