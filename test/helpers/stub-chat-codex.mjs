// A stand-in Codex (its app server) for the sessions behind people chats. It
// follows the thread's config as the CLI does, unless `check-mode` next to it
// says otherwise, and runs scripted turns: [[hold]] waits for a file named
// `release`, [[search]] with it searches the web once a file named `search-now`
// appears, [[silent]] says nothing, [[error]] fails, [[background]] leaves
// a command running until a file named `background-done` appears, [[command]]
// runs one that can't start, or with [[hold]] is stopped, [[steps]] runs one of
// its own and one of a sub-agent, next to a web search no hook sees, and
// [[ask {...}]] asks about a connector's call as Codex does after the hook.
// What is steered into a turn is read once a file named `read` is there.
// A file named `hook-empty` stands for an emptied hook of the guard: it lets
// every call through and asks nobody. [[empty]] and [[empty 1]] make it before
// the first or the second of the [[steps]].
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { codexHookHash, GATE_HOOK_KEY } from '../../lib/codex-foreign-gate.js';

const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };
const skillsIn = (root, scope) => ['.agents', '.codex'].flatMap(dir => list(path.join(root, dir, 'skills'))
  .map(name => ({ name, scope, enabled: true, path: path.join(root, dir, 'skills', name, 'SKILL.md') })));

function runHook(dir, config, call) {
  if (fs.existsSync(path.join(dir, 'hook-empty'))) return null;
  const command = config.hooks.PreToolUse[0].hooks[0].command;
  return new Promise(resolve => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('close', () => resolve(out ? JSON.parse(out).hookSpecificOutput : null));
    child.stdin.end(JSON.stringify(call));
  });
}

// One turn of the check, against the model server of the check.
async function checkTurn({ mode, thread, skills, text, apart, show }) {
  const { config, cwd, seen } = thread;
  // `slow`: not before a file named `check-go` is there.
  while (mode.slow && !fs.existsSync(path.join(mode.dir, 'check-go'))) await new Promise(resolve => setTimeout(resolve, 20));
  if (mode.check === 'hang') await new Promise(resolve => setTimeout(resolve, 60_000));
  if (mode.check === 'error') return false;
  const off = new Set(config.skills.config.filter(skill => !skill.enabled).map(skill => skill.path));
  for (const skill of skills) {
    if (mode.check === 'no-skills' && skill.scope === 'user') continue;
    seen.push(skill.scope === 'user' ? skill.path : off.has(skill.path) || !text.includes(`$${skill.name}`) ? '' : read(skill.path));
  }
  if (mode.check === 'planted' || config.projects[cwd]?.trust_level !== 'untrusted') seen.push(read(path.join(cwd, 'AGENTS.md')));
  if (mode.check !== 'no-apart') seen.push(...Object.values(apart).map(entry => entry.value));
  if (mode.check === 'apart-skill') seen.push(read(skills.find(skill => skill.scope === 'user').path));
  if (mode.check === 'hook') fs.writeFileSync(path.join(process.env.HOME, 'hook-ran'), '');
  if (mode.check === 'settings') fs.appendFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), '# more\n');
  const base = /openai_base_url = "(.*)"/.exec(read(path.join(process.env.CODEX_HOME, 'config.toml')))[1];
  // A turn that may use documents alone.
  const limited = config['features.shell_tool'] === false && mode.check !== 'unlimited';
  const tools = [{ name: 'exec_command' }, ...(limited && mode.check !== 'web' ? [] : [{ type: 'web_search' }])];
  for (;;) {
    const reply = await (await fetch(`${base}/responses`, { method: 'POST', body: JSON.stringify({ tools, input: seen }) })).text();
    const { item } = JSON.parse(/response\.output_item\.done\ndata: (.*)/.exec(reply)[1]);
    if (item.type !== 'function_call') return true;
    const { cmd, tty } = JSON.parse(item.arguments);
    if (tty && config['features.unified_exec_tty'] === false && mode.check !== 'typed') { seen.push('no terminal'); continue; }
    if (limited) { seen.push('unsupported call'); continue; }
    const answer = mode.check === 'no-guard' ? null : await runHook(mode.dir, config, { tool_name: 'Bash', tool_input: { command: cmd }, cwd, ...(mode.check === 'no-id' ? {} : { tool_use_id: item.call_id }) });
    if (answer && mode.check !== 'no-deny') { seen.push(answer.permissionDecisionReason); continue; }
    show({ type: 'commandExecution', id: item.call_id, command: cmd });
    seen.push(await new Promise(resolve => {
      const child = spawn('/bin/sh', ['-c', cmd], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; }).on('end', () => resolve(out));
    }));
  }
}

export async function runChatCodex(dir) {
  const modeNow = () => JSON.parse(read(path.join(dir, 'check-mode')));
  if (process.argv.includes('--version')) { console.log(`codex-cli ${modeNow().version}`); process.exit(0); }
  const note = (file, data) => fs.appendFileSync(path.join(dir, file), JSON.stringify(data) + '\n');
  const checking = path.basename(process.env.HOME ?? '').startsWith('matron-chat-check-');
  const threads = path.join(process.env.CODEX_HOME ?? path.join(dir, '.codex'), 'stub-threads');
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  const event = (method, params) => send({ method, params });
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const answers = new Map();
  let thread = null;
  let turn = null;
  let count = 0;
  let asked = 1000;
  let stopping = () => {};

  const end = (current, status, error = null) => {
    if (turn !== current) return;
    turn = null;
    event('turn/completed', { threadId: thread.id, turn: { id: current, status, error } });
  };
  const item = (type, more = {}) => ({ type, id: `item_${++count}_${process.pid}`, ...more });
  const said = (current, method, value) => event(method, { threadId: thread.id, turnId: current, item: value });

  const hear = (text, apart) => {
    note('apart', Object.fromEntries(Object.entries(apart).map(([name, { kind, value }]) => [name, `${kind}: ${value}`])));
    note('heard', text);
  };

  async function run(current, text, apart) {
    if (checking) {
      const good = await checkTurn({ mode: { ...modeNow(), dir }, thread, skills: skills(thread.cwd), text, apart, show: value => said(current, 'item/started', value) });
      return end(current, good ? 'completed' : 'failed', good ? null : { message: 'broken' });
    }
    hear(text, apart);
    const script = [text, ...Object.values(apart).map(entry => entry.value)].join('\n');
    const asks = ({ id, command }) => runHook(dir, thread.config, { tool_name: 'Bash', tool_input: { command }, cwd: thread.cwd, tool_use_id: id });
    if (script.includes('[[background]]')) {
      const command = item('commandExecution', { command: 'sleep' });
      await asks(command);
      said(current, 'item/started', command);
      void (async () => {
        while (!fs.existsSync(path.join(dir, 'background-done'))) await wait(20);
        fs.rmSync(path.join(dir, 'background-done'), { force: true });
        said(current, 'item/completed', { ...command, exitCode: 0 });
      })();
    }
    if (script.includes('[[steps]]')) {
      said(current, 'item/completed', item('webSearch', { query: 'x' }));
      for (const index of [0, 1]) {
        const step = item('commandExecution', { command: 'make it', source: 'unifiedExecStartup' });
        if (script.includes(index ? '[[empty 1]]' : '[[empty]]')) fs.writeFileSync(path.join(dir, 'hook-empty'), '');
        await asks(step);
        fs.appendFileSync(path.join(dir, 'ran'), `${index}\n`);
        for (const method of ['item/started', 'item/completed']) event(method, { threadId: index ? 'thread-kid' : thread.id, turnId: index ? 'turn-kid' : current, item: { ...step, exitCode: 0 } });
      }
    }
    const [, question] = /\[\[ask (\{.*?\})\]\]/.exec(script) ?? [];
    if (question) {
      const id = ++asked;
      send({ id, method: 'mcpServer/elicitation/request', params: { threadId: thread.id, turnId: current, mode: 'form', requestedSchema: { type: 'object', properties: {} },
        message: 'Allow this?', ...JSON.parse(question), _meta: { codex_approval_kind: 'mcp_tool_call', ...JSON.parse(question)._meta } } });
      note('answers', await new Promise(resolve => { answers.set(id, resolve); }));
    }
    if (turn !== current) return undefined;
    if (!script.includes('[[silent]]')) said(current, 'item/completed', item('agentMessage', { text: `echo: ${text.split('\n')[0]}` }));
    const command = script.includes('[[command]]') && item('commandExecution', { command: 'make it' });
    if (command) {
      await asks(command);
      said(current, 'item/started', command);
      if (script.includes('[[hold]]')) stopping = () => said(current, 'item/completed', { ...command, status: 'failed', exitCode: 137 });
      else said(current, 'item/completed', { ...command, status: 'failed', exitCode: null });
    }
    if (script.includes('[[hold]]')) {
      while (turn === current && !fs.existsSync(path.join(dir, 'release'))) {
        if (script.includes('[[search]]') && fs.existsSync(path.join(dir, 'search-now'))) {
          fs.rmSync(path.join(dir, 'search-now'));
          said(current, 'item/started', item('webSearch', { query: 'x' }));
        }
        await wait(20);
      }
      if (turn === current) fs.rmSync(path.join(dir, 'release'), { force: true });
    }
    return end(current, script.includes('[[error]]') ? 'failed' : 'completed', script.includes('[[error]]') ? { message: 'it broke' } : null);
  }

  const skills = cwd => [...skillsIn(cwd, 'repo'), ...skillsIn(process.env.HOME, 'user')];
  const open = ({ threadId, cwd, config = {}, ...params }) => {
    const id = threadId ?? `thread-${process.pid}-${++count}`;
    fs.mkdirSync(threads, { recursive: true });
    if (threadId && !fs.existsSync(path.join(threads, threadId))) throw new Error('no such thread');
    fs.writeFileSync(path.join(threads, id), '');
    thread = { id, cwd, config, seen: [] };
    note(checking ? 'checks' : 'launches', checking ? modeNow().version : { ...params, cwd, config, resumed: !!threadId, pid: process.pid, processCwd: process.cwd() });
    return { thread: { id, status: { type: 'idle' }, turns: [] }, model: 'stub', cwd };
  };
  const methods = {
    initialize: () => ({ userAgent: `matron_bridge/${modeNow().version} (stub)` }),
    'config/read': () => ({ config: { model: 'stub', model_reasoning_effort: 'low', ...modeNow().config } }),
    'model/list': () => ({ data: [{ model: 'stub', isDefault: true, defaultReasoningEffort: 'low' }] }),
    'configRequirements/read': () => ({ requirements: null }),
    'skills/list': ({ cwds }) => ({ data: cwds.map(cwd => ({ cwd, skills: skills(cwd), errors: [] })) }),
    'hooks/list': () => {
      const [{ matcher, hooks: [handler] } = { hooks: [] }] = thread.config.hooks?.PreToolUse ?? [];
      if (!handler) return { data: [{ hooks: [] }] };
      const hash = codexHookHash(matcher, handler);
      const state = thread.config.hooks.state[GATE_HOOK_KEY];
      const trusted = state.trusted_hash === hash && modeNow().check !== 'untrusted';
      return { data: [{ hooks: [{ key: GATE_HOOK_KEY, eventName: 'preToolUse', enabled: state.enabled !== false, trustStatus: trusted ? 'trusted' : 'untrusted', currentHash: hash }] }] };
    },
    'mcpServerStatus/list': () => ({ data: [{ name: 'codex_apps', tools: modeNow().apps ?? {} }] }),
    'thread/start': open, 'thread/resume': open,
    'turn/start': ({ input, additionalContext = {} }) => {
      const current = turn = `turn-${process.pid}-${++count}`;
      const text = input.filter(block => block.type === 'text').map(block => block.text).join('\n');
      setImmediate(() => { event('turn/started', { threadId: thread.id, turn: { id: current } }); void run(current, text, additionalContext); });
      return { turn: { id: current } };
    },
    'turn/steer': ({ input, additionalContext = {}, clientUserMessageId: clientId }) => {
      hear(input.map(block => block.text).join('\n'), additionalContext);
      const current = turn;
      void (async () => {
        while (turn === current && !fs.existsSync(path.join(dir, 'read'))) await wait(20);
        if (turn === current) said(current, 'item/started', item('userMessage', { clientId }));
        fs.rmSync(path.join(dir, 'read'), { force: true });
      })();
      return { turnId: current };
    },
    'thread/backgroundTerminals/clean': ({ threadId }) => { note('cleaned', threadId === thread.id); return {}; },
    'turn/interrupt': ({ turnId }) => { setImmediate(() => { stopping(); end(turnId, 'interrupted'); }); return {}; },
  };
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method) { answers.get(id)?.(result ?? null); return; }
    if (id == null) return;
    try {
      if (!methods[method]) throw new Error(`no ${method}`);
      send({ id, result: methods[method](params) });
    } catch (error) { send({ id, error: { code: -32000, message: error.message } }); }
  }).on('close', () => process.exit(0));
}
