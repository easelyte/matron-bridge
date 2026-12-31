// A stand-in for `codex`: with an isolated thread as 0.180 behaves, or, from
// its version, without one as 0.177 does
// (scripts/probe-people-chat.mjs --codex checks the real one). `behaviour.json`
// next to it changes one thing at a time; it is read again at every step.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const dir = process.env.FAKE_CODEX_DIR ?? process.argv[2];
const argv = process.argv.slice(3);
const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'behaviour.json'), 'utf8'));
const note = entry => fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(entry) + '\n');
if (argv.includes('--version')) {
  console.log(`codex-cli ${read().version ?? '0.180.0'}`);
  process.exit(0);
}
const version = read().version ?? '0.180.0';
const isolates = Number(version.split('.')[1]) >= 179;
if (argv[0] === 'debug') {
  note({ debug: argv, env: process.env });
  console.log(read().catalog ?? JSON.stringify({ models: ['model-a', 'model-b'].map(slug => ({ slug, tool_mode: 'code_mode_only', multi_agent_version: 'v2', apply_patch_tool_type: 'freeform' })) }));
  process.exit(0);
}
const config = Object.fromEntries(argv.flatMap((arg, i) => arg === '-c' ? [argv[i + 1].split(/=(.*)/s).slice(0, 2)] : []));
const catalog = config.model_catalog_json && JSON.parse(fs.readFileSync(JSON.parse(config.model_catalog_json), 'utf8')).models;
const base = config.openai_base_url && JSON.parse(config.openai_base_url);
// A stand-in never leaves the machine: it only talks to a test's own server.
if (base && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname)) throw new Error('fake codex: the address must be local');
const signIn = path.join(process.env.CODEX_HOME, 'auth.json');
note({ start: process.pid, env: process.env, cwd: process.cwd(), argv, entries: Object.fromEntries(['HOME'].map(name => [name, fs.readdirSync(process.env[name])])) });
// A process of its own that would outlive it.
if (read().helper) note({ helper: spawn('sleep', ['300'], { stdio: 'ignore' }).pid });
const out = message => process.stdout.write(JSON.stringify(message) + '\n');
const waiting = new Map();
let nextId = 1000;
let threads = 0;
const thread = {};
// The sign-in of a self-check lives in memory only.
let handedIn = null;
// Skill files count once they have been listed, as in the real one.
let skills = [];
const listSkills = () => {
  const found = [path.join(process.env.CODEX_HOME, 'skills'), path.join(process.env.HOME, '.agents', 'skills')]
    .flatMap(folder => fs.existsSync(folder) ? fs.readdirSync(folder).map(name => ({ name, enabled: true, scope: 'user', path: path.join(folder, name, 'SKILL.md') })) : []);
  skills = [...found, ...(read().skills ?? [])];
  return { data: read().skillList ?? [{ cwd: process.cwd(), skills: read().hidesSkills ? [] : skills, errors: [] }] };
};
const ask = (method, params) => new Promise(resolve => { waiting.set(++nextId, resolve); out({ id: nextId, method, params }); });

async function runTurn(text) {
  const b = read();
  const threadId = thread.id;
  const item = value => { out({ method: 'item/started', params: { threadId, item: value } }); out({ method: 'item/completed', params: { threadId, item: value } }); };
  const end = (status, error = null) => out({ method: 'turn/completed', params: { threadId, turn: { id: 't', status, error } } });
  const { params } = thread;
  const names = params.dynamicTools.map(tool => tool.name);
  thread.input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  if (!isolates || b.loadsSkills) {
    if (isolates) listSkills();
    for (const { name, enabled, path: file } of skills) {
      if (enabled && text.includes(`$${name}`)) thread.input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `<skill>${file ? fs.readFileSync(file, 'utf8') : name}</skill>` }] });
    }
  }
  item({ type: 'userMessage', id: 'u' });
  if (b.item) item(b.item);
  if (b.note) out(b.note);
  if (b.request) await ask(b.request.method, { threadId, ...b.request.params });
  for (;;) {
    const functions = [...params.dynamicTools.filter(tool => tool.name !== b.withoutTool), ...(b.extraTool ? [{ name: b.extraTool }] : []), ...(b.chatgptTool && account()?.type === 'chatgpt' ? [{ name: b.chatgptTool }] : [])]
      .map(tool => ({ type: 'function', name: tool.name, parameters: tool.inputSchema }));
    // Without isolation the model's entry in the list decides what else it has.
    const entry = catalog?.find(({ slug }) => slug === params.model);
    if (!isolates && entry?.tool_mode !== 'direct') functions.push({ type: 'custom', name: 'exec' });
    if (!isolates && entry?.multi_agent_version !== 'disabled') functions.push({ type: 'function', name: 'spawn_agent' });
    const key = b.sends ?? handedIn ?? JSON.parse(fs.readFileSync(signIn, 'utf8')).apiKey ?? 'saved';
    const response = await fetch(`${base}/responses`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({
      model: params.model, input: [{ type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: functions }, ...(b.hostedTool ? [{ type: b.hostedTool }] : [])] }, ...thread.input],
    }) });
    if (!response.ok) {
      const status = response.status;
      end('failed', { message: 'secret detail', codexErrorInfo: status === 429 ? 'usageLimitExceeded' : { httpConnectionFailed: { httpStatusCode: status } } });
      return;
    }
    const items = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
      .filter(event => event.type === 'response.output_item.done').map(event => event.item);
    thread.input.push(...items);
    const calls = items.filter(entry => /call$/.test(entry.type));
    for (const call of calls) {
      let output = 'unsupported call';
      if (names.includes(call.name)) {
        item({ type: 'dynamicToolCall', id: call.call_id, tool: call.name, namespace: null });
        const reply = await ask('item/tool/call', { threadId, tool: call.name, namespace: null, arguments: JSON.parse(call.arguments) });
        output = reply.contentItems[0].text;
        if (read().exitAfterTool) process.exit(1);
      }
      thread.input.push({ type: 'function_call_output', call_id: call.call_id, output });
    }
    if (!calls.length) { item({ type: 'agentMessage', id: 'm', text: 'x' }); end('completed'); return; }
  }
}

// A saved sign-in is a ChatGPT one unless it holds a key.
const account = () => {
  if (handedIn) return { type: 'chatgpt', email: 'self-check@example.com', planType: 'plus' };
  if (!fs.existsSync(signIn)) return null;
  if (JSON.parse(fs.readFileSync(signIn, 'utf8')).apiKey) return { type: 'apiKey' };
  return read().signedOut ? null : { type: 'chatgpt', email: 'alice@example.com', planType: 'plus' };
};

const handlers = {
  initialize: () => ({ userAgent: `matron_bridge/${read().running ?? read().version ?? '0.180.0'} (test)` }),
  'skills/list': params => { note({ skills: params }); return listSkills(); },
  'account/login/start': ({ type, apiKey, accessToken }) => {
    note({ login: type, ...(type === 'chatgptAuthTokens' ? { accessToken, base: config.chatgpt_base_url } : {}) });
    if (type === 'chatgptAuthTokens') { handedIn = accessToken; return { type }; }
    if (type === 'apiKey') { fs.writeFileSync(signIn, JSON.stringify({ apiKey }), { mode: 0o600 }); return { type }; }
    const finish = () => {
      if (read().signIn) { fs.writeFileSync(signIn, '{}', { mode: 0o600 }); }
      out({ method: 'account/login/completed', params: { loginId: 'l1', success: read().signIn === true, error: null } });
    };
    if (read().signIn != null) setTimeout(finish, 20);
    return { type, loginId: 'l1', verificationUrl: read().signInUrl ?? 'https://example.com/device', userCode: 'ABCD-1234' };
  },
  'account/read': () => ({ account: account() }),
  'config/read': () => ({ config: { sandbox_mode: config.sandbox_mode && JSON.parse(config.sandbox_mode), approval_policy: config.approval_policy && JSON.parse(config.approval_policy), ...read().loaded }, layers: read().layers ?? [
    { name: { type: 'sessionFlags' }, config }, { name: { type: 'user', file: path.join(process.env.CODEX_HOME, 'config.toml') }, config: {} },
    { name: { type: 'system', file: '/etc/codex/config.toml' }, config: {} }] }),
  'configRequirements/read': () => read().requirements === 'crashes' ? process.exit(1) : ({ requirements: read().requirements ?? null }),
  'model/list': () => ({ data: ['model-a', 'model-b'].map(model => ({ model, isDefault: model === (!catalog && read().accountModel || 'model-a') })), nextCursor: null, ...read().models }),
  'thread/start': params => {
    note({ thread: params });
    if (read().busyStarts > threads) { threads++; throw new Error('Session policy changed during startup; retry starting the thread'); }
    const texts = [params.baseInstructions, params.developerInstructions, ...(read().extraText ? [read().extraText === 'file' ? fs.readFileSync(path.join(process.env.CODEX_HOME, 'AGENTS.md'), 'utf8') : read().extraText] : [])];
    Object.assign(thread, { id: `th-${++threads}`, params, input: texts.map(text => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })) });
    const { thread: changed, ...top } = read().started ?? {};
    return { ...(isolates ? { isolatedDynamicTools: true } : {}), instructionSources: [], approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false },
      model: params.model, modelProvider: 'openai', thread: { id: thread.id, environments: [], ephemeral: true, path: null, forkedFromId: null, turns: [], ...changed }, ...top };
  },
  'hooks/list': () => ({ data: [{ hooks: read().hooks ?? [] }] }),
  'mcpServerStatus/list': () => ({ data: read().mcp ?? [] }),
  'turn/start': ({ input }) => { setImmediate(() => { void runTurn(input[0].text); }); return { turn: { id: 't' } }; },
};

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (!message.method) { waiting.get(message.id)?.(message.result ?? {}); waiting.delete(message.id); return; }
  if (message.id == null) return;
  try { out({ id: message.id, result: handlers[message.method](message.params) }); } catch (error) { out({ id: message.id, error: { code: -32600, message: error.message } }); }
}).on('close', () => process.exit(0));
