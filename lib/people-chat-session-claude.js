// The session behind a people chat (lib/people-chat-session.js), when it is
// Claude: how the CLI starts, and the check that this CLI really starts so.
// Everything here is about Claude only.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './atomic-write.js';
import { nodeHookEntry } from './hook-command.js';
import { killProcessGroup, outsideGitRepository, peopleChatInstallation, peopleChatVersion } from './people-chat-launch.js';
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

// ---- the check --------------------------------------------------------------

const CHECK_MS = 25_000;
const HOOKS_DIR = fileURLToPath(new URL('../hooks', import.meta.url));
// A passed check stands for these files as well.
const BUILD = createHash('sha256').update(['./people-chat-session-claude.js', './people-chat-call-claude.js', '../hooks/people-chat-check.mjs']
  .map(file => fs.readFileSync(new URL(file, import.meta.url), 'utf8')).join('\0')).digest('hex').slice(0, 16);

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
// CLI's requests are read; its guard hook must ask here before the one tool
// call. Returns the problem, or null.
export async function checkStart({ cli = 'claude', baseEnv = process.env, tempDir = os.tmpdir(), timeoutMs = CHECK_MS } = {}) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(tempDir), 'matron-chat-check-'));
  let child = null;
  let timer;
  let server;
  try {
    const cwd = path.join(home, 'chat');
    const [planted, own, note] = ['planted', 'own', 'note'].map(name => `${name}-${randomUUID()}`);
    const hookRan = path.join(home, 'hook-ran');
    const put = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, text, { mode: 0o600 });
    };
    const skill = (name, mark) => `---\nname: ${name}\ndescription: ${mark}\n---\n${mark}\n`;
    for (const file of ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'files/CLAUDE.md', 'AGENTS.md']) put(path.join(cwd, file), planted);
    put(path.join(home, '.claude', 'CLAUDE.md'), planted);
    put(path.join(cwd, '.claude/skills/check-planted/SKILL.md'), skill('check-planted', planted));
    put(path.join(cwd, '.claude/settings.json'), JSON.stringify({
      hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse'].map(event => [event, [{ hooks: [{ type: 'command', command: `echo ran > '${hookRan}'` }] }]])),
    }));
    put(path.join(home, '.claude/skills/check-own/SKILL.md'), skill('check-own', own));
    // Reading a file is what loads the instructions next to it.
    const file = path.join(cwd, 'files', 'note.txt');
    put(file, note);

    let requests = '';
    let asked = false;
    server = createServer(async (req, res) => {
      const chunks = [];
      try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/people-chat-check') {
        asked = asked || body.includes(file);
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"decision":"allow"}');
      }
      requests += `${body}\n`;
      let tools;
      try { tools = req.method === 'POST' && new URL(req.url, 'http://check').pathname === '/v1/messages' && JSON.parse(body).tools; } catch { /* answered below */ }
      if (tools === undefined || tools === false) return res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      if (requests.includes(note)) return answer(res, { type: 'text', text: 'Done.' }, 'end_turn');
      return answer(res, { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: 'Read', input: { file_path: file } }, 'tool_use');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });

    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Claude did not finish the check')), timeoutMs);
      child = spawn(cli, [
        '--print', 'Check', '--permission-mode', 'auto', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence',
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
    if (!asked) return 'Claude did not ask before a tool call';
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

// Remembers for which CLI the check passed. `passed()` reads files only;
// `ensure()` runs the check when the CLI or this build is another one, and
// answers the problem, or null. `offers()` is what the journal hears: it drops
// every open request of a box that says no, so one that passed before goes on
// saying yes until a check fails. A start waits for `ensure()` anyway.
export function createStartCheck({ file, baseEnv = process.env, home = os.homedir(), cli, log = console, run = checkStart,
  version = peopleChatVersion, installation = peopleChatInstallation, onChange = () => {} }) {
  const env = { ...baseEnv, PATH: claudeSessionPath({ baseEnv }) };
  const which = () => installation({ cli, baseEnv: env });
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  let saved = read();
  let running = null;
  const passed = () => {
    const at = saved?.build === BUILD && saved.version ? which() : null;
    return at !== null && saved.installation === at;
  };
  let offered = typeof saved?.version === 'string';

  async function check() {
    const at = which();
    const current = at && await version({ cli, baseEnv: env });
    let problem = null;
    if (!current) problem = 'Claude was not found';
    else if (!outsideGitRepository(home)) problem = 'your home folder is inside a Git repository';
    // The same version, installed again.
    else if (saved?.build !== BUILD || saved.version !== current) problem = await run({ cli, baseEnv: env });
    saved = problem ? null : { build: BUILD, version: current, installation: at };
    try {
      if (saved) atomicWriteFileSync(file, JSON.stringify(saved));
      else fs.rmSync(file, { force: true });
    } catch { log.warn('Could not save the check of people chat sessions.'); }
    if (problem) log.warn(`People chat sessions are off on this computer: ${problem}.`);
    return problem;
  }
  function settle(problem) {
    if (offered !== !problem) {
      offered = !problem;
      onChange();
    }
    return problem;
  }

  function ensure() {
    if (!running && offered && passed()) return Promise.resolve(null);
    running ??= check().catch(() => 'Claude could not be checked').then(settle).finally(() => { running = null; });
    return running;
  }
  return {
    passed, ensure,
    offers() {
      if (offered && !passed()) void ensure();
      return offered;
    },
  };
}
