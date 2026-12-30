#!/usr/bin/env node
// --codex checks the Codex agent instead (scripts/lib/probe-people-chat-codex.mjs).
// --work checks the tool list of a chat linked to a mission.
// Run with a dedicated setup-token via CLAUDE_CODE_OAUTH_TOKEN or
// MATRON_PEOPLE_CHAT_TOKEN_FILE. --init-only uses a synthetic credential.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  checkPeopleChatInit, createPeopleChatRecord, launchPeopleChat, PEOPLE_CHAT_GATE_QUERY,
  peopleChatOAuthTokenPath, readPeopleChatOAuthToken,
} from '../lib/people-chat-launch.js';
import { decideForeignCall, foreignHookOutput } from '../lib/foreign-turn.js';
import { resolveClaudeOnPath } from '../lib/spawn-env.js';
import { assertNoSentinels, plantPeopleChatSentinels, sentinelPrompt } from './lib/people-chat-sentinels.mjs';

const work = process.argv.includes('--work');
if (process.argv.includes('--codex')) {
  await (await import('./lib/probe-people-chat-codex.mjs')).probeCodex({ initOnly: process.argv.includes('--init-only'), work });
  process.exit(0);
}
const initOnly = process.argv.includes('--init-only');
const probeToken = initOnly ? `sk-ant-oat01-invalid-probe-${randomUUID()}` : process.env.CLAUDE_CODE_OAUTH_TOKEN;
const oauth = probeToken?.trim() || readPeopleChatOAuthToken();
const cli = resolveClaudeOnPath(process.env.PATH);
if (!cli) throw new Error('Could not locate Claude Code on PATH');
const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'matron-probe-'));
const token = randomUUID();
let session;
let policy;
let record;
let verified = false;
let bootstrapped = false;
let result;
let report;
const events = [];
const log = [];

function sessionLogs(dir) {
  const logs = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) logs.push(...sessionLogs(file));
    else if (entry.isFile() && /\.(jsonl|log|txt)$/.test(entry.name)) logs.push(fs.readFileSync(file, 'utf8'));
  }
  return logs;
}

const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.headers['x-matron-session-token'] !== token
    || req.url !== `/foreign-check?room=${record.sessionId}&strict=1`) {
    res.writeHead(403).end();
    return;
  }
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tool_name, tool_input } = JSON.parse(body);
    if (!verified && (initOnly || tool_name !== 'ToolSearch' || tool_input?.query !== PEOPLE_CHAT_GATE_QUERY)) {
      res.writeHead(403).end();
      return;
    }
    const decision = await decideForeignCall({ turn: policy, toolName: tool_name, toolInput: tool_input });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(foreignHookOutput(decision)));
  } catch {
    res.writeHead(400).end();
  }
});
let timeout;
try {
  const fixture = plantPeopleChatSentinels(base);
  fixture.baseEnv.PATH = '/usr/bin:/bin';
  const tokenFile = probeToken ? path.join(base, 'probe-oauth-token') : peopleChatOAuthTokenPath();
  if (probeToken) fs.writeFileSync(tokenFile, oauth, { mode: 0o600, flag: 'wx' });
  fixture.baseEnv.MATRON_PEOPLE_CHAT_TOKEN_FILE = tokenFile;
  record = createPeopleChatRecord({ ...fixture, peopleChat: { link_id: 'chat-test', agent_ref: 'agent-test' } });
  const email = `probe-${randomUUID()}@example.test`;
  fs.writeFileSync(path.join(record.folder, 'config', '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: email } }), { mode: 0o600 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  session = launchPeopleChat(record, {
    ...fixture,
    cli, work,
    apiPort: server.address().port,
    sessionToken: binding => { policy = binding.policy; return token; },
    log: { warn: line => log.push(line) },
    onInit: event => {
      report = event;
      if (initOnly && !checkPeopleChatInit(event, record.sessionId, { work })) session.stop();
    },
    onEvent: event => {
      events.push(event);
      if (event.type === 'result') {
        if (!bootstrapped) { bootstrapped = true; return; }
        result = event;
        session.stop();
      }
    },
  });
  timeout = setTimeout(() => session.stop(), 90_000);
  verified = await session.ready;
  if (initOnly) session.stop();
  else if (verified) session.send(sentinelPrompt);
  await session.closed;
  assertNoSentinels({ ...fixture.values, 'OAuth token': oauth, 'account email': email },
    [report, events, log, ...sessionLogs(record.folder)]);
  if (report) {
    const { claude_code_version, model, permissionMode, tools, mcp_servers, plugins, slash_commands, skills, agents } = report;
    console.log(JSON.stringify({ claude_code_version, model, permissionMode, tools, mcp_servers, plugins, slash_commands, skills, agents }, null, 2));
  }
  for (const line of log) console.error(line);
  if (initOnly ? !report || checkPeopleChatInit(report, record.sessionId, { work }) : !verified) {
    throw new Error('Claude did not pass startup verification');
  }
  if (!initOnly && (result?.subtype !== 'success' || result.is_error || !result.result?.trim())) {
    throw new Error('Claude did not return an answer');
  }
  console.log(initOnly ? 'Inventory verified. Gate and model answer require a full probe.' : 'Init, gate and answer verified. No sentinels appeared.');
} finally {
  clearTimeout(timeout);
  if (session) { session.stop(); await session.closed; }
  server.close();
  fs.rmSync(base, { recursive: true, force: true });
}
