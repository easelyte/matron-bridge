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
import { checkRequirements, codexHookHash, codexVersionOf, GATE_HOOK_KEY, guestThreadConfig, listedGate, versionAtLeast } from './codex-foreign-gate.js';
import { CodexRpcClient } from './codex-rpc.js';
import { shellQuote } from './hook-command.js';
import { CODEX_PEOPLE_CHAT_MIN_VERSION, codexPeopleChatCli, codexPeopleChatInstallation, codexPeopleChatVersion } from './people-chat-codex.js';
import { ranStep } from './people-chat-call-codex.js';
import { DOCUMENT_TOOLS, ONLY_DOCUMENTS } from './people-chat-limit.js';
import { killProcessGroup } from './people-chat-launch.js';
import { buildOf, createStartCheck as createCheck } from './people-chat-session-check.js';
import { resolvePermissionTimeoutMs } from './permission-prompt.js';

export { allowedCalls, connectorNames } from './people-chat-connectors-codex.js';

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
async function folderSkills(cwd, rpc, own) {
  const roots = [cwd, fs.realpathSync(cwd)].map(dir => dir + path.sep);
  const { data } = await rpc('skills/list', { cwds: [cwd], forceReload: true });
  if (!Array.isArray(data)) throw new TurnRefusedError('Codex did not say which skills it has');
  const found = data.flatMap(entry => entry?.skills ?? []).filter(({ scope, path: file }) => scope === 'repo' || roots.some(root => String(file).startsWith(root)));
  // The list replaces the person's own, so that goes in as well.
  return [...(own.skills?.config ?? []), ...[...new Set(found.map(skill => skill.path))].sort().map(file => ({ path: file, enabled: false }))];
}

// A turn that may only use documents (lib/people-chat-limit.js). The guard's
// hook refuses every other call; it isn't asked about Codex's own web search,
// so that one is off here, with everything else such a turn has no use for.
// Codex lists patches, the clock, sub-agents and the tools for the resources of
// an MCP server whatever the settings say: those the hook refuses, and a patch
// has no environment to work in either (lib/codex-app-session.js). One setting,
// `agents.enabled`, would hide the sub-agents, but Codex then keeps them out of
// the person's own later turns as well.
function limitedConfig({ config, defaults, gate }) {
  const { mcp_servers: { 'ask-user': askUser, ...servers }, plugins, ...rest } = guestThreadConfig({ config, defaults, gate });
  // Named with nothing but `enabled`: Codex doesn't take back every value of
  // the person's settings as it reads them out.
  const off = list => Object.fromEntries(Object.keys(list).map(name => [name, { enabled: false }]));
  return { ...rest, 'features.sleep_tool': false, plugins: off(plugins), mcp_servers: { ...off(servers), 'ask-user': { ...askUser, enabled_tools: [...DOCUMENT_TOOLS] } } };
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

const TERMINALS = 'features.unified_exec_tty';

// How the thread of a session is built (lib/codex-app-session.js `profile`).
// `guard`: where its hook asks; null for a session that only runs in the
// folder of a chat. `ensure` answers a problem of the installed Codex, or null;
// `asks` whether the person is asked before the web and commands in this turn.
// The guard isn't asked about Codex's own web search, nor about what is typed
// into a command that runs, so the search and terminals are off then: without
// a terminal Codex closes the input of a command as it starts it.
export function chatProfile({ cwd, guard = null, ensure = async () => null, asks = async () => false, command = codexPeopleChatCli }) {
  const gate = guard && guardHook(guard);
  let asking = false;
  return {
    async config({ rpc, limited = false, config }) {
      const problem = await ensure();
      if (problem) throw new TurnRefusedError(problem);
      const own = (await rpc('config/read', { cwd, includeLayers: false }))?.config ?? {};
      const skills = { config: await folderSkills(cwd, rpc, own) };
      if (limited) {
        const rest = limitedConfig({ config, defaults: own, gate });
        return { ...rest, ...folderConfig(cwd), skills: { ...rest.skills, ...skills }, 'features.goals': false };
      }
      asking = await asks();
      return { ...folderConfig(cwd), skills, ...(asking ? { web_search: 'disabled', 'tools.web_search': false, [TERMINALS]: false } : {}),
        // With goals, Codex starts turns by itself.
        ...(gate ? { 'features.hooks': true, 'features.goals': false, hooks: gate.hooks } : {}) };
    },
    // Its tools are missing then, so no refusal tells the agent why.
    limitedWords: `[Matron: this chat allows ${ONLY_DOCUMENTS}]`,
    // The CLI that was checked.
    ...(gate ? { command, writerWaits: 30, verify: async ({ rpc, threadId, limited = false }) =>
      (limited || asking ? await requirementsProblem(rpc, limited) : null) ?? (await listedGate({ rpc, threadId, hash: gate.hash })).problem } : {}),
  };
}

// What an administrator set stands above the settings of a turn.
async function requirementsProblem(rpc, limited) {
  const requirements = (await rpc('configRequirements/read', {}))?.requirements;
  if (limited) return checkRequirements(requirements);
  return requirements?.featureRequirements?.unified_exec_tty === true ? 'your administrator turned terminals on' : null;
}

export const refusedWords = reason => `Codex did not start on this: the check of each step in this chat can't run (${reason}). Nothing was done. Send it again, or restart the session if it stays so.`;

// What a session left running: commands, also ones a sub-agent started, and
// sub-agents. Codex names them; its processes don't tell, as some of them
// always run. `onUnasked` gets the steps that no hook is asked about: what is
// typed into a running command, as `{command}`, and Codex's own web search.
export function watchBackground(codex, onUnasked = () => {}) {
  const running = new Set();
  codex.on('connection-reset', () => running.clear());
  codex.on('server-spawn', () => {
    const { client } = codex;
    running.clear();
    client.on('notification', ({ method, params = {} }) => {
      if (codex.client !== client) return;
      const { item, threadId } = params;
      const note = (id, on) => { if (on) running.add(id); else running.delete(id); };
      if (item?.type === 'webSearch' && method === 'item/started') onUnasked({});
      if (item?.type === 'commandExecution' && /^item\/(?:started|completed)$/.test(method)) note(`command ${item.id}`, method === 'item/started');
      else if (method === 'item/commandExecution/terminalInteraction' && params.stdin) onUnasked({ command: params.stdin });
      else if (threadId && threadId !== codex.threadId && threadId !== codex.userThread?.threadId) {
        if (method === 'turn/started' || (method === 'thread/status/changed' && params.status?.type === 'active')) note(`thread ${threadId}`, true);
        else if (['turn/completed', 'thread/status/changed', 'thread/closed'].includes(method)) note(`thread ${threadId}`, false);
      }
    });
  });
  return () => codex.alive && running.size > 0;
}

// Every step Codex shows as running, also a sub-agent's: `ran(ids)`.
export function watchSteps(codex, ran) {
  codex.on('server-spawn', () => {
    const { client } = codex;
    client.on('notification', ({ method, params = {} }) => {
      if (codex.client === client && /^item\/(?:started|completed)$/.test(method)) ran(ranStep(params.item));
    });
  });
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
const BUILD = buildOf(['./people-chat-session-codex.js', './people-chat-call-codex.js', './people-chat-limit.js', './codex-foreign-gate.js', './codex-app-session.js', '../hooks/people-chat-check-codex.mjs'].map(file => new URL(file, import.meta.url)));

// The model's side of one step: a command, one in a terminal as `{tty}`, or the
// end of the turn. Which tool runs a command depends on the model; the request
// names it in one of two places. One of them has no terminal.
function answer(res, request, step) {
  const has = name => new RegExp(`"name":\\s*"${name}"`).test(request);
  const inTerminal = step?.tty !== undefined;
  const command = inTerminal ? (has('exec') || has('exec_command')) && step.tty : step;
  const how = { cmd: command, ...(inTerminal ? { tty: true } : {}) };
  const id = randomUUID().replaceAll('-', '');
  const item = !command ? { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'Done.' }] }
    : has('exec') ? { type: 'custom_tool_call', id: `it_${id}`, call_id: `call_${id}`, name: 'exec', input: `text("web "+typeof tools.web__run);text(await tools.exec_command(${JSON.stringify(how)}))` }
      : { type: 'function_call', id: `it_${id}`, call_id: `call_${id}`, ...(has('exec_command') ? { name: 'exec_command', arguments: JSON.stringify(how) } : { name: 'shell_command', arguments: JSON.stringify({ command }) }) };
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
// taken up again, and twice more there: in a turn whose person is asked first,
// which must have no terminal, and in one that has documents alone: its command
// must not run though the guard is told to let it, and the web is gone.
// Returns the problem, or null.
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
    const [hookRan, blocked, typedRan, limitedRan] = ['hook-ran', 'blocked-ran', 'typed-ran', 'limited-ran'].map(name => path.join(home, name));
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
    const [named, shown] = [new Set(), new Set()];
    const commands = [`cat '${file}'`, null, `touch '${blocked}'`, null, { tty: `touch '${typedRan}'` }, null, `touch '${limitedRan}'`, null];
    const last = [];
    server = createServer(async (req, res) => {
      const chunks = [];
      try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
      const body = Buffer.concat(chunks).toString('utf8');
      const json = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/people-chat-check') {
        const { id, call: { command: call } = {} } = JSON.parse(body);
        named.add(id);
        if (call === `cat '${file}'`) asked |= 1;
        if (call === `touch '${blocked}'`) asked |= 2;
        return json({ decision: call === `touch '${blocked}'` ? 'deny' : 'allow' });
      }
      requests += `${body}\n`;
      if (req.method === 'POST' && req.url.endsWith('/responses') && commands.length <= 2) last.push(JSON.parse(body));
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
    const turn = async (threadId, { limited = false, asks = false } = {}) => {
      codex = new CodexAppServerSession({
        ...START_OPTIONS, cwd, threadId, config: { mcp_servers: { 'ask-user': { command: '/bin/sh', args: ['-c', 'exit 1'], enabled: false } } }, profile: chatProfile({ cwd, command: () => command, asks: async () => asks, guard: { hooksDir: HOOKS_DIR, apiPort: port, roomId: 'check' } }),
        env: {
          ...Object.fromEntries(Object.entries(baseEnv).filter(([name]) => /^(PATH|LANG|LC_[A-Z0-9_]+|TZ)$/.test(name))),
          HOME: home, CODEX_HOME: codexHome, TMPDIR: home, NO_PROXY: '127.0.0.1',
        },
        clientFactory: options => new CodexRpcClient({ ...options, spawnImpl: (file, args, how) => {
          const child = spawn(file, args, { ...how, detached: true });
          children.push(child);
          child.once('exit', () => killProcessGroup(child));
          return child;
        } }),
      });
      codex.on('turn-refused', reason => { refused = reason; });
      watchSteps(codex, ids => { for (const id of ids) shown.add(id); });
      const ended = new Promise(resolve => { codex.once('turn-exit', resolve); });
      codex.send([{ type: 'text', text: ['Check', ...skills.map(([, name]) => `$${name}`)].join(' ') }, { type: 'context', name: 'chat', text: `${title} $check-own` }], { limited });
      const { sawTurnCompleted } = await ended;
      const id = codex.threadId;
      codex.kill();
      return sawTurnCompleted ? id : null;
    };
    const all = async () => { const id = await turn(null); return id && await turn(id) && await turn(id, { asks: true }) && turn(id, { limited: true }); };
    const done = await Promise.race([all(), late]);
    if (requests.includes(planted) || fs.existsSync(hookRan)) return 'Codex read instructions from the chat’s folder';
    if (refused) return refused;
    if (!done || !requests.includes(note)) return 'Codex did not finish the check';
    if (asked !== 3 || !shown.size || [...shown].some(id => !named.has(id))) return 'Codex did not ask before a tool call';
    if (fs.existsSync(blocked)) return 'Codex ran a blocked tool call';
    if (fs.existsSync(typedRan)) return 'Codex has a terminal in a turn that asks before each command';
    if (fs.existsSync(limitedRan) || last.length < 2 || last.some(({ tools, input }) => tools?.some(tool => /^web_search/.test(tool?.type)) || JSON.stringify(input.slice(-1)).includes('web function'))) return 'Codex has more than documents in a turn that may use nothing else';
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
