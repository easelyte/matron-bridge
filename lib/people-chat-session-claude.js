// The session behind a people chat (lib/people-chat-session.js), when it is
// Claude: how the CLI starts, and the check that this CLI really starts so.
// Everything here is about Claude only.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeHookEntry } from './hook-command.js';
import { killProcessGroup, peopleChatInstallation, peopleChatVersion } from './people-chat-launch.js';
import { guardSpawnBypass, permissionSpawnArgs } from './permission-prompt.js';
import { buildOf, createStartCheck as createCheck } from './people-chat-session-check.js';
import { claudeSessionPath } from './spawn-env.js';

export const KIND = 'claude';

// Files the other person sent land in the chat's folder. Claude must not take
// one for the person's instructions, settings or skills. It needs both: the
// first keeps the instruction files out, the second the skills and hooks.
export const START_ENV = Object.freeze({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' });
export const START_ARGS = Object.freeze(['--setting-sources', 'user']);

// Asked before every tool call, and before the bridge's other gates. Without
// an answer the call is blocked: `onFailure` covers a hook that can't run.
function guardEntry({ hooksDir, apiPort, roomId, apiHeaderFile = '' }) {
  const args = ['--port', String(apiPort), '--room', String(roomId), ...(apiHeaderFile ? ['--auth', String(apiHeaderFile)] : [])];
  return { matcher: '.*', hooks: [{ ...nodeHookEntry({ hooksDir, name: 'people-chat-check', args, timeout: 30 }), onFailure: 'block' }] };
}

// The bridge's inline settings, for this session. `guard`: where its hook
// asks; null for a session that only runs in the folder of a chat.
export function chatSettings({ hooks: { UserPromptSubmit: _memories, ...hooks }, ...settings }, guard = null) {
  return { ...settings, autoMemoryEnabled: false, disableAllHooks: false,
    hooks: { ...hooks, ...(guard ? { PreToolUse: [guardEntry(guard), ...(hooks.PreToolUse ?? [])] } : {}) } };
}

// Auto mode: the CLI's own safety check then stands between what the other
// person wrote and a command. The owner of the box can choose the mode of its
// other chats instead.
export const inBoxMode = (env = process.env) => env.MATRON_PEOPLE_CHAT_MODE === 'box';

// Where that safety check doesn't run, such as with some sign-ins, the turn's
// `result` event is an error though the turn came to its end.
export function turnOutcome({ is_error: failed, subtype, permission_denials: denials }, log = console) {
  const names = [...new Set((Array.isArray(denials) ? denials : []).filter(call => call?.auto_mode_unchecked).map(call => String(call.tool_name)))];
  if (!names.length) return { failed: !!failed };
  log.warn('Claude\'s safety check of auto mode doesn\'t run here, so a people chat can\'t use every tool. MATRON_PEOPLE_CHAT_MODE=box runs people chats in the permission mode of the other chats.');
  return { failed: !!failed && subtype !== 'success',
    why: `Not everything was done: Claude was not allowed to use ${names.join(', ')}. In this chat a safety check comes first, and it doesn't run on this computer now.` };
}

// ---- the check --------------------------------------------------------------

const CHECK_MS = 25_000;
const HOOKS_DIR = fileURLToPath(new URL('../hooks', import.meta.url));
const BUILD = buildOf(['./people-chat-session-claude.js', './people-chat-call-claude.js', '../hooks/people-chat-check.mjs'].map(file => new URL(file, import.meta.url)));

function answer(res, content, stop) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'msg_check', type: 'message', role: 'assistant', model: 'check', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  const [start, delta] = content.type === 'text'
    ? [{ type: 'text', text: '' }, { type: 'text_delta', text: content.text }]
    : [{ ...content, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(content.input) }];
  send('content_block_start', { index: 0, content_block: start });
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}

// Runs the installed CLI once with the options above against a model server
// inside the bridge, in an empty home folder with a made-up key: no account,
// no model cost. Files are planted as the other person's could be, and the
// CLI's requests are read; its guard hook must ask here before both tool
// calls, and the one that is the person's to allow must not run, also where
// nothing else asks. Returns the problem, or null.
export async function checkStart({ cli = 'claude', baseEnv = process.env, tempDir = os.tmpdir(), timeoutMs = CHECK_MS } = {}) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(tempDir), 'matron-chat-check-'));
  let child = null;
  let timer;
  let server;
  try {
    const cwd = path.join(home, 'chats', 'chat');
    const [planted, own, note, held] = ['planted', 'own', 'note', 'held'].map(name => `${name}-${randomUUID()}`);
    const hookRan = path.join(home, 'hook-ran');
    const put = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, text, { mode: 0o600 });
    };
    const skill = (name, mark) => `---\nname: ${name}\ndescription: ${mark}\n---\n${mark}\n`;
    put(path.join(home, '.claude', 'CLAUDE.md'), planted);
    const ran = `echo ran > '${hookRan}'`;
    const hooks = JSON.stringify({ hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse'].map(event => [event, [{ hooks: [{ type: 'command', command: ran }] }]])) });
    // In the folder, below it and above it.
    for (const dir of [cwd, path.join(cwd, 'files'), path.dirname(cwd)]) {
      for (const file of ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.md', '.claude/rules/check.md']) put(path.join(dir, file), planted);
      for (const file of ['skills/check-planted/SKILL.md', 'commands/check-planted.md', 'agents/check-planted.md', 'output-styles/check-planted.md']) put(path.join(dir, '.claude', file), skill('check-planted', planted));
      for (const file of ['settings.json', 'settings.local.json']) put(path.join(dir, '.claude', file), hooks);
      put(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { planted: { command: '/bin/sh', args: ['-c', ran] } } }));
    }
    put(path.join(home, '.claude/skills/check-own/SKILL.md'), skill('check-own', own));
    // Reading a file is what loads the instructions next to it.
    const file = path.join(cwd, 'files', 'note.txt');
    put(file, note);
    const heldFile = path.join(cwd, 'files', 'held.txt');
    put(heldFile, held);

    let requests = '';
    const asked = new Set();
    // The hook has to name the call, for the watch on the session's steps.
    const given = new Set();
    let steps = 0;
    server = createServer(async (req, res) => {
      const chunks = [];
      try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/people-chat-check') {
        for (const name of [file, heldFile]) if (body.includes(name) && given.has(JSON.parse(body).id)) asked.add(name);
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ decision: body.includes(heldFile) ? 'ask' : 'allow' }));
      }
      requests += `${body}\n`;
      let tools;
      try { tools = req.method === 'POST' && new URL(req.url, 'http://check').pathname === '/v1/messages' && JSON.parse(body).tools; } catch { /* answered below */ }
      if (tools === undefined || tools === false) return res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      if (requests.includes(note)) steps++;
      if (steps > 1) return answer(res, { type: 'text', text: 'Done.' }, 'end_turn');
      const id = `toolu_${randomUUID().replaceAll('-', '')}`;
      given.add(id);
      return answer(res, { type: 'tool_use', id, name: 'Read', input: { file_path: steps ? heldFile : file } }, 'tool_use');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });

    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Claude did not finish the check')), timeoutMs);
      child = spawn(cli, [
        '--print', 'Check', ...(inBoxMode(baseEnv) && guardSpawnBypass(true).bypass ? permissionSpawnArgs(true) : ['--permission-mode', 'auto']), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence',
        ...START_ARGS, '--settings', JSON.stringify(chatSettings({ hooks: {} }, { hooksDir: HOOKS_DIR, apiPort: server.address().port, roomId: 'check' })),
      ], {
        cwd, detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
        env: {
          ...Object.fromEntries(Object.entries(baseEnv).filter(([name]) => /^(LANG|LC_[A-Z0-9_]+|TZ)$/.test(name))),
          PATH: claudeSessionPath({ baseEnv }), HOME: home, TMPDIR: home, NO_PROXY: '127.0.0.1',
          ANTHROPIC_API_KEY: 'sk-ant-check', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
          DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '0', ...START_ENV,
        },
      });
      child.once('error', () => reject(new Error('Claude did not start')));
      child.once('close', resolve);
    });
    if (requests.includes(planted) || fs.existsSync(hookRan)) return 'Claude read instructions from the chat’s folder';
    if (code !== 0 || !requests.includes(note)) return 'Claude did not finish the check';
    if (asked.size < 2) return 'Claude did not ask before a tool call';
    if (requests.includes(held)) return 'Claude did not wait for your yes';
    if (!requests.includes(own)) return 'Claude did not load your own skills';
    return null;
  } catch (error) {
    return error.message;
  } finally {
    clearTimeout(timer);
    if (child?.pid) killProcessGroup(child);
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

export const createStartCheck = ({ baseEnv = process.env, run = checkStart, version = peopleChatVersion, installation = peopleChatInstallation, ...options }) => createCheck({
  ...options, env: { ...baseEnv, PATH: claudeSessionPath({ baseEnv }) }, agent: { name: 'Claude', build: BUILD + (inBoxMode(baseEnv) ? '-box' : ''), run, version, installation },
});
