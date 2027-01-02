#!/usr/bin/env node
// PreToolUse hook the bridge adds (inline --settings) to Claude sessions that
// use claude.ai connectors, on every `mcp__` call. Fail CLOSED: it denies
// anything that is not one of the bridge's own servers or a connector tool
// listed in the bridge's "connectors" config, and prints nothing for allowed
// calls so the other gates still run.
//
// Everything that can fail, including loading the bridge's own modules, runs
// inside one try: a hook that crashes at import time exits non-zero with no
// decision, which Claude Code treats as a non-blocking error and lets the call
// through. Any failure here prints the deny JSON and exits 2 (blocking).
//
// The policy is baked into the hook command at spawn (`--policy <base64url>`),
// never read from the environment. A connector call must also be allowed by the
// settings file (`--settings <path>`, lib/integration-settings.js) as it is now,
// so what the owner turns off stops in open chats at once. The session could
// edit that file, but the file can only take away from the baked policy.
// `--chosen`: this chat may use every per-chat service; `--chosen-services=<id,id>`:
// only these.
// Without `--settings` at all, the chat was started by a bridge from before that
// file, whose code was replaced under it: its baked policy alone counts, until the
// bridge starts again and ends the chat. This bridge always passes the flag.

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const { readFileSync } = await import('node:fs');
  const { decodeGatePolicy, splitMcpToolName } = await import('../lib/claudeai-connectors.js');
  const { connectorCallDecision } = await import('../lib/integration-settings.js');
  let toolName;
  try {
    toolName = JSON.parse(await readStdin())?.tool_name;
  } catch {
    return deny('The bridge could not read this tool call, so it was not allowed.');
  }
  if (!splitMcpToolName(toolName)) return null;
  const argv = process.argv.slice(2);
  const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const LIST = '--chosen-services=';
  const policy = (() => {
    try { return option('--policy') ? decodeGatePolicy(option('--policy')) : null; } catch { return null; }
  })();
  if (!policy) return deny('The bridge connector policy could not be read, so this MCP call was not allowed.');
  const verdict = connectorCallDecision(toolName, policy, {
    chosen: argv.includes('--chosen') || (argv.find((arg) => arg.startsWith(LIST)) ?? LIST).slice(LIST.length).split(',').filter(Boolean),
    readFile: argv.includes('--settings') ? () => readFileSync(option('--settings'), 'utf8') : null,
  });
  return verdict ? deny(verdict.reason) : null;
}

let output;
let failed = false;
try {
  output = await main();
} catch {
  failed = true;
}
if (failed) output = deny('The bridge connector gate failed, so this MCP call was not allowed.');
if (output) process.stdout.write(JSON.stringify(output));
if (failed) {
  process.stderr.write('The bridge connector gate failed, so this MCP call was not allowed.\n');
  process.exit(2);
}
process.exit(0);
