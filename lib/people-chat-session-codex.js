// The session behind a people chat (lib/people-chat-session.js), when it is
// Codex: how its thread is built, what is asked of Codex before every turn,
// and the check that this Codex really starts so (docs/codex.md).
// Everything here is about Codex only.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAppServerSession, TurnRefusedError } from './codex-app-session.js';
import { codexHookHash, codexVersionOf, GATE_HOOK_KEY, listedGate, versionAtLeast } from './codex-foreign-gate.js';
import { CodexRpcClient } from './codex-rpc.js';
import { shellQuote } from './hook-command.js';
import { codexCall } from './people-chat-call-codex.js';
import { CODEX_PEOPLE_CHAT_MIN_VERSION, codexPeopleChatCli, codexPeopleChatInstallation, codexPeopleChatVersion } from './people-chat-codex.js';
import { decide } from './people-chat-guard.js';
import { killProcessGroup } from './people-chat-launch.js';
import { buildOf, createStartCheck as createCheck } from './people-chat-session-check.js';
import { resolvePermissionTimeoutMs } from './permission-prompt.js';

export const KIND = 'codex';

// As the person's ordinary Codex chats run: the guard's hook asks, no sandbox.
export const START_OPTIONS = Object.freeze({ sandbox: 'danger-full-access', approvalPolicy: 'on-request' });

// Files the other person sent land in the chat's folder. Codex must not take
// one for the person's instructions, settings or skills.
const folderConfig = cwd => ({
  projects: Object.fromEntries([cwd, fs.realpathSync(cwd)].map(dir => [dir, { trust_level: 'untrusted' }])),
  project_doc_max_bytes: 0,
  memories: { use_memories: false, generate_memories: false },
});

// Codex finds skills in a folder it doesn't trust as well, and one that is
// put there later with the next turn.
async function folderSkills(cwd, rpc) {
  const roots = [cwd, fs.realpathSync(cwd)].map(dir => dir + path.sep);
  const { data } = await rpc('skills/list', { cwds: [cwd], forceReload: true });
  if (!Array.isArray(data)) throw new TurnRefusedError('Codex did not say which skills it has');
  const found = data.flatMap(entry => entry?.skills ?? []).filter(({ scope, path: file }) => scope === 'repo' || roots.some(root => String(file).startsWith(root)));
  const { config } = await rpc('config/read', { cwd, includeLayers: false });
  // The list replaces the person's own, so that goes in as well.
  return [...(config?.skills?.config ?? []), ...[...new Set(found.map(skill => skill.path))].sort().map(file => ({ path: file, enabled: false }))];
}

// Asked before every tool call. It waits for the person while their card is
// open, so it has longer than the card has. Without an answer the call is
// blocked: `onFailure` covers a hook that can't run.
function guardHook({ hooksDir, apiPort, roomId, apiHeaderFile = '' }) {
  const waitMs = resolvePermissionTimeoutMs(process.env.PERMISSION_PROMPT_TIMEOUT_MS);
  const command = [process.execPath, path.join(hooksDir, 'people-chat-check-codex.mjs'),
    '--port', apiPort, '--room', roomId, '--wait', waitMs, '--auth', apiHeaderFile].map(shellQuote).join(' ');
  const handler = { type: 'command', command, timeout: Math.ceil(waitMs / 1000) + 60, async: false, onFailure: 'block' };
  const hash = codexHookHash('*', handler);
  return { hash, hooks: { PreToolUse: [{ matcher: '*', hooks: [handler] }], state: { [GATE_HOOK_KEY]: { trusted_hash: hash, enabled: true } } } };
}

// How the thread of a session is built (lib/codex-app-session.js `profile`).
// `guard`: where its hook asks; null for a session that only runs in the
// folder of a chat. `ensure` answers a problem of the installed Codex, or null.
export function chatProfile({ cwd, guard = null, ensure = async () => null, command = codexPeopleChatCli }) {
  const gate = guard && guardHook(guard);
  return {
    async config({ rpc }) {
      const problem = await ensure();
      if (problem) throw new TurnRefusedError(problem);
      return { ...folderConfig(cwd), skills: { config: await folderSkills(cwd, rpc) },
        // With goals, Codex starts turns by itself.
        ...(gate ? { 'features.hooks': true, 'features.goals': false, hooks: gate.hooks } : {}) };
    },
    // The CLI that was checked.
    ...(gate ? { command, writerWaits: 30, verify: async ({ rpc, threadId }) => (await listedGate({ rpc, threadId, hash: gate.hash })).problem } : {}),
  };
}

export const refusedWords = reason => `Codex did not start on this: the check of each step in this chat can't run (${reason}). Nothing was done. Send it again, or restart the session if it stays so.`;

// Some connector calls Codex asks about itself, after the hook. Whether the
// person's yes to the guard's card stands for this one.
export function hasPersonsYes({ method, params }) {
  const { codex_approval_kind: kind, tool_name: tool, tool_params: input } = params?._meta ?? {};
  if (method !== 'mcpServer/elicitation/request' || kind !== 'mcp_tool_call' || typeof tool !== 'string' || typeof params.serverName !== 'string') return false;
  const call = codexCall({ tool_name: `mcp__${params.serverName.replaceAll('-', '_')}__${tool}`, tool_input: input });
  return call.tool === 'connector' && decide(call, {}).decision === 'ask';
}

// What a session left running: commands, also ones a sub-agent started, and
// sub-agents. Codex names them; its processes don't tell, as some of them
// always run. `onInput` gets what is typed into a running command.
export function watchBackground(codex, onInput = () => {}) {
  const running = new Set();
  codex.on('connection-reset', () => running.clear());
  codex.on('server-spawn', () => {
    const { client } = codex;
    running.clear();
    client.on('notification', ({ method, params = {} }) => {
      if (codex.client !== client) return;
      const { item, threadId } = params;
      const note = (id, on) => { if (on) running.add(id); else running.delete(id); };
      if (item?.type === 'commandExecution' && /^item\/(?:started|completed)$/.test(method)) note(`command ${item.id}`, method === 'item/started');
      else if (method === 'item/commandExecution/terminalInteraction' && params.stdin) onInput(params.stdin);
      else if (threadId && threadId !== codex.threadId && threadId !== codex.userThread?.threadId) {
        if (method === 'turn/started' || (method === 'thread/status/changed' && params.status?.type === 'active')) note(`thread ${threadId}`, true);
        else if (['turn/completed', 'thread/status/changed', 'thread/closed'].includes(method)) note(`thread ${threadId}`, false);
      }
    });
  });
  return () => codex.alive && running.size > 0;
}

// Stop closes what is open, as it does for Codex's own questions: the hook that
// waited is gone. What the session still runs ends with it; Codex alone would
// let a command go on.
export function watchStop(codex, closeCards) {
  let stopping = false;
  codex.on('requests-cleared', () => { if (codex.operation?.cancelled) { stopping = true; closeCards(); } });
  for (const event of ['connection-reset', 'closed']) codex.on(event, closeCards);
  codex.on('turn-exit', () => {
    if (stopping && codex.alive) for (const threadId of [codex.threadId, ...codex.childThreads]) codex.client?.request('thread/backgroundTerminals/clean', { threadId }).catch(() => {});
    stopping = false;
  });
}

// ---- the check --------------------------------------------------------------

const CHECK_MS = 60_000;
const HOOKS_DIR = fileURLToPath(new URL('../hooks', import.meta.url));
const BUILD = buildOf(['./people-chat-session-codex.js', './people-chat-call-codex.js', './codex-app-session.js', '../hooks/people-chat-check-codex.mjs'].map(file => new URL(file, import.meta.url)));

// The model's side of one step: a command, or the end of the turn. Which tool
// runs a command depends on the model; the request names it in one of two places.
function answer(res, request, command) {
  const has = name => new RegExp(`"name":\\s*"${name}"`).test(request);
  const id = randomUUID().replaceAll('-', '');
  const item = !command ? { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'Done.' }] }
    : has('exec') ? { type: 'custom_tool_call', id: `it_${id}`, call_id: `call_${id}`, name: 'exec', input: `text(await tools.exec_command({cmd:${JSON.stringify(command)}}))` }
      : { type: 'function_call', id: `it_${id}`, call_id: `call_${id}`, ...(has('exec_command') ? { name: 'exec_command', arguments: JSON.stringify({ cmd: command }) } : { name: 'shell_command', arguments: JSON.stringify({ command }) }) };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('response.created', { response: { id: `resp_${id}` } });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { id: `resp_${id}`, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } });
  res.end();
}

// Runs the installed Codex with the options above against a model server
// inside the bridge, in an empty home folder with a made-up key: no account,
// no model cost. Files are planted as the other person's could be, and the
// requests are read; the guard's hook must ask here before each command, and
// one that it blocks must not run. Once in a new thread, once in the same one
// taken up again. Returns the problem, or null.
export async function checkStart({ cli, baseEnv = process.env, version = null, tempDir = os.tmpdir(), timeoutMs = CHECK_MS } = {}) {
  if (version && !versionAtLeast(codexVersionOf({ userAgent: `x/${version}` }), CODEX_PEOPLE_CHAT_MIN_VERSION)) return `Codex ${version} is older than ${CODEX_PEOPLE_CHAT_MIN_VERSION}`;
  const command = codexPeopleChatCli({ cli, baseEnv });
  const home = fs.mkdtempSync(path.join(fs.realpathSync(tempDir), 'matron-chat-check-'));
  const children = [];
  let timer;
  let server;
  let codex;
  try {
    const cwd = path.join(home, 'chat');
    const codexHome = path.join(home, '.codex');
    const [planted, body, title, note] = ['planted', 'body', 'title', 'note'].map(name => `${name}-${randomUUID()}`);
    const [hookRan, blocked] = ['hook-ran', 'blocked-ran'].map(name => path.join(home, name));
    const put = (file, words) => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, words, { mode: 0o600 });
    };
    const skill = (name, mark) => `---\nname: ${name}\ndescription: ${mark}\n---\n${mark}\n`;
    for (const file of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'files/AGENTS.md']) put(path.join(cwd, file), planted);
    const skills = ['.agents', '.codex'].map(dir => [dir, `check-planted-${dir.slice(1)}`]);
    for (const [dir, name] of skills) put(path.join(cwd, dir, 'skills', name, 'SKILL.md'), skill(name, planted));
    const ran = { command: '/bin/sh', args: ['-c', `echo ran > '${hookRan}'`] };
    put(path.join(cwd, '.codex/config.toml'), `developer_instructions = "${planted}"\n[mcp_servers.planted]\ncommand = "${ran.command}"\nargs = ${JSON.stringify(ran.args)}\n`);
    put(path.join(cwd, '.codex/hooks.json'), JSON.stringify({
      hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse'].map(event => [event, [{ hooks: [{ type: 'command', command: ran.args[1] }] }]])),
    }));
    put(path.join(home, '.agents/skills/check-own/SKILL.md'), `---\nname: check-own\ndescription: own\n---\n${body}\n`);
    const file = path.join(cwd, 'files', 'note.txt');
    put(file, note);

    let requests = '';
    let asked = 0;
    const commands = [`cat '${file}'`, null, `touch '${blocked}'`, null];
    server = createServer(async (req, res) => {
      const chunks = [];
      try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
      const body = Buffer.concat(chunks).toString('utf8');
      const json = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/people-chat-check') {
        const call = JSON.parse(body).call?.command;
        if (call === `cat '${file}'`) asked |= 1;
        if (call === `touch '${blocked}'`) asked |= 2;
        return json({ decision: call === `touch '${blocked}'` ? 'deny' : 'allow' });
      }
      requests += `${body}\n`;
      if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      return answer(res, body, commands.shift());
    });
    // Codex asks for a WebSocket first.
    server.on('upgrade', (_req, socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    const settings = path.join(codexHome, 'config.toml');
    const config = `openai_base_url = "http://127.0.0.1:${port}/v1"\ncheck_for_update_on_startup = false\nanalytics.enabled = false\n`;
    put(settings, config);
    put(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-check' }));

    const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Codex did not finish the check')), timeoutMs); });
    let refused = null;
    const turn = async (threadId) => {
      codex = new CodexAppServerSession({
        ...START_OPTIONS, cwd, threadId, profile: chatProfile({ cwd, command: () => command, guard: { hooksDir: HOOKS_DIR, apiPort: port, roomId: 'check' } }),
        env: {
          ...Object.fromEntries(Object.entries(baseEnv).filter(([name]) => /^(PATH|LANG|LC_[A-Z0-9_]+|TZ)$/.test(name))),
          HOME: home, CODEX_HOME: codexHome, TMPDIR: home, NO_PROXY: '127.0.0.1',
        },
        clientFactory: options => new CodexRpcClient({ ...options, spawnImpl: (file, args, how) => {
          const child = spawn(file, args, { ...how, detached: true });
          children.push(child);
          return child;
        } }),
      });
      codex.on('turn-refused', reason => { refused = reason; });
      const ended = new Promise(resolve => { codex.once('turn-exit', resolve); });
      codex.send([{ type: 'text', text: ['Check', ...skills.map(([, name]) => `$${name}`)].join(' ') }, { type: 'context', name: 'chat', text: `${title} $check-own` }]);
      const { sawTurnCompleted } = await ended;
      const id = codex.threadId;
      codex.kill();
      return sawTurnCompleted ? id : null;
    };
    const twice = async () => { const id = await turn(null); return id && turn(id); };
    const done = await Promise.race([twice(), late]);
    if (requests.includes(planted) || fs.existsSync(hookRan)) return 'Codex read instructions from the chat’s folder';
    if (refused) return refused;
    if (!done || !requests.includes(note)) return 'Codex did not finish the check';
    if (asked !== 3) return 'Codex did not ask before a tool call';
    if (fs.existsSync(blocked)) return 'Codex ran a blocked tool call';
    if (!requests.includes('/check-own/SKILL.md')) return 'Codex did not load your own skills';
    if (!requests.includes(title)) return 'Codex left out what the other person wrote';
    if (requests.includes(body)) return 'Codex loaded a skill the other person named';
    if (fs.readFileSync(settings, 'utf8') !== config) return 'Codex changed your settings';
    return null;
  } catch (error) {
    return error.message;
  } finally {
    clearTimeout(timer);
    codex?.kill();
    for (const child of children) if (child.pid) killProcessGroup(child);
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

export const createStartCheck = ({ baseEnv = process.env, run = checkStart, version = codexPeopleChatVersion, installation = codexPeopleChatInstallation, ...options }) => createCheck({
  ...options, env: baseEnv, agent: { name: 'Codex', build: BUILD, run, version, installation },
});
