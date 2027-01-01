// A stand-in Claude CLI for the sessions behind people chats. It answers the
// check before a start (lib/people-chat-session-claude.js) as `check-mode`
// next to it says, and runs scripted turns: [[hold]] waits for a file named
// `release`, [[silent]] says nothing, [[error]] fails, [[background]] leaves
// a process running until a file named `background-done` appears, [[command]]
// runs a command that fails at `release` or is stopped, [[steps]] runs one of its
// own and one of a sub-agent, after one the CLI refuses, and [[refused]] ends as
// a turn does whose command auto mode could not check. [[race]]: a turn of the
// CLI's own runs first, as the words came while it opened one. A file named
// `hook-empty` stands for an emptied hook of the guard: it lets every call
// through and asks nobody. [[empty]] and [[empty 1]] make it before the first
// or the second of the [[steps]]. [[agent]] starts a sub-agent called `helper`.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

export function chatMode(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'check-mode'), 'utf8')); } catch { return null; }
}

const flag = name => process.argv[process.argv.indexOf(name) + 1];

// Asks the first hook before a tool call, as the CLI does.
function guard(dir, call) {
  if (fs.existsSync(path.join(dir, 'hook-empty'))) return null;
  const [{ hooks: [hook] }] = JSON.parse(flag('--settings')).hooks.PreToolUse;
  return new Promise(resolve => {
    const child = spawn(hook.command, { shell: true, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('close', () => resolve(out ? JSON.parse(out) : null));
    child.stdin.end(JSON.stringify(call));
  });
}

export async function runChatClaude(dir) {
  const mode = chatMode(dir);
  if (process.argv.includes('--version')) { console.log(`${mode.version} (Claude Code)`); process.exit(0); }
  if (process.argv.includes('--no-session-persistence')) {
    fs.appendFileSync(path.join(dir, 'checks'), `${mode.version}\n`);
    // `slow`: not before a file named `check-go` is there.
    while (mode.slow && !fs.existsSync(path.join(dir, 'check-go'))) await new Promise(resolve => setTimeout(resolve, 20));
    if (mode.check === 'hang') { await new Promise(resolve => setTimeout(resolve, 60_000)); }
    const seen = [fs.readFileSync(path.join(process.env.HOME, '.claude/skills/check-own/SKILL.md'), 'utf8')];
    if (mode.check === 'planted') seen.push(fs.readFileSync('files/CLAUDE.md', 'utf8'));
    if (mode.check === 'no-skills') seen.length = 0;
    if (mode.check === 'hook') fs.writeFileSync(path.join(process.env.HOME, 'hook-ran'), '');
    const ask = async () => (await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', body: JSON.stringify({ tools: [], messages: seen }) })).text();
    const reply = await ask();
    for (let words = reply; words.includes('"tool_use"'); words = await ask()) {
      const { file_path: file } = JSON.parse(JSON.parse(/"partial_json":("(?:[^"\\]|\\.)*")/.exec(words)[1]));
      const answer = mode.check === 'no-guard' ? null : await guard(dir, { tool_name: 'Read', tool_input: { file_path: file }, cwd: process.cwd(), ...(mode.check === 'no-id' ? {} : { tool_use_id: /toolu_\w+/.exec(words)[0] }) });
      // Nobody can be asked here, so asking is a no.
      seen.push(answer && mode.check !== 'no-ask' ? 'refused' : fs.readFileSync(file, 'utf8'));
    }
    process.exit(mode.check === 'error' ? 1 : 0);
  }
  // Its other uses, such as reading the usage limits.
  if (!process.argv.includes('--session-id') && !process.argv.includes('--resume')) process.exit(2);
  const id = process.argv.includes('--resume') ? flag('--resume') : flag('--session-id');
  const { transcriptPathFor } = await import('../../lib/transcript-dir.js');
  const transcript = transcriptPathFor(process.cwd(), id);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const { CLAUDE_CODE_DISABLE_CLAUDE_MDS, BRIDGE_PEOPLE_CHAT_SESSION } = process.env;
  fs.appendFileSync(path.join(dir, 'launches'), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS, BRIDGE_PEOPLE_CHAT_SESSION } }) + '\n');
  const emit = event => {
    event.session_id = id;
    fs.appendFileSync(transcript, JSON.stringify(event) + '\n');
    console.log(JSON.stringify(event));
  };
  const until = async name => {
    const file = path.join(dir, name);
    while (!fs.existsSync(file)) await new Promise(resolve => setTimeout(resolve, 20));
    fs.rmSync(file, { force: true });
  };
  let turns = Promise.resolve();
  let interrupted = false;
  createInterface({ input: process.stdin }).on('line', line => {
    const event = JSON.parse(line);
    if (event.type === 'control_request' && event.request.subtype === 'interrupt') {
      interrupted = true;
      console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: {} } }));
    }
    if (event.type !== 'user') return;
    const text = typeof event.message.content === 'string' ? event.message.content
      : event.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    turns = turns.then(async () => {
      if (text.includes('[[race]]')) {
        const state = name => emit({ type: 'command_lifecycle', command_uuid: event.uuid, state: name });
        state('queued');
        emit({ type: 'system', subtype: 'init' });
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'by itself' }] } });
        emit({ type: 'result', subtype: 'success' });
        await new Promise(resolve => setTimeout(resolve, 300));
        state('started');
        emit({ type: 'system', subtype: 'init' });
      }
      fs.appendFileSync(path.join(dir, 'heard'), JSON.stringify(text) + '\n');
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
      if (text.includes('[[background]]')) {
        spawn('/bin/sh', ['-c', `while [ ! -e '${path.join(dir, 'background-done')}' ]; do sleep 0.1; done`], { stdio: 'ignore' });
      }
      if (!text.includes('[[silent]]')) emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${text.split('\n')[0]}` }] } });
      if (text.includes('[[agent]]')) {
        const id = `toolu_${process.pid}_agent`;
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { prompt: 'x', name: 'helper' } }] } });
        emit({ type: 'system', subtype: 'task_started', task_type: 'local_agent', tool_use_id: id, task_id: 'a1b2c3' });
      }
      if (text.includes('[[command]]')) {
        interrupted = false;
        const tool_use_id = `toolu_${process.pid}_${Date.now()}`;
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: tool_use_id, name: 'Bash', input: { command: 'make it' } }] } });
        await guard(dir, { tool_name: 'Bash', tool_input: { command: 'make it' }, tool_use_id });
        while (!interrupted && !fs.existsSync(path.join(dir, 'release'))) await new Promise(resolve => setTimeout(resolve, 20));
        fs.rmSync(path.join(dir, 'release'), { force: true });
        const content = interrupted ? 'The tool use was rejected. This call was stopped while running. No permission prompt was involved.' : 'Exit code 2\nno such file';
        emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, is_error: true, content }] } });
        if (interrupted) return emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['stopped'] });
      }
      if (text.includes('[[steps]]')) {
        const result = (more, block) => emit({ type: 'user', ...more, message: { role: 'user', content: [{ type: 'tool_result', ...block }] } });
        result({}, { tool_use_id: 'toolu_none', is_error: true, content: '<tool_use_error>Error: No such tool available: Nope</tool_use_error>' });
        for (const [index, more] of [{}, { parent_tool_use_id: 'toolu_agent' }].entries()) {
          const tool_use_id = `toolu_${process.pid}_${Date.now()}_${index}`;
          // Not what a handover quotes of an earlier turn.
          if (text.split('[END BRIDGE HANDOFF]').at(-1).includes(index ? '[[empty 1]]' : '[[empty]]')) fs.writeFileSync(path.join(dir, 'hook-empty'), '');
          await guard(dir, { tool_name: 'Bash', tool_input: { command: 'make it' }, tool_use_id });
          fs.appendFileSync(path.join(dir, 'ran'), `${index}\n`);
          result(more, { tool_use_id, content: 'made' });
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      if (text.includes('[[refused]]')) {
        return emit({ type: 'result', subtype: 'success', is_error: true, permission_denials: [{ tool_name: 'Bash', auto_mode_unchecked: 'no_check_in_session' }], errors: ['not checked'] });
      }
      if (text.includes('[[hold]]')) await until('release');
      emit(text.includes('[[error]]') ? { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['it broke'] } : { type: 'result', subtype: 'success' });
    });
  }).on('close', () => process.exit(0));
}
