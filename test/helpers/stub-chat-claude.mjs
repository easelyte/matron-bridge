// A stand-in Claude CLI for the sessions behind people chats. It answers the
// check before a start (lib/people-chat-session-claude.js) as `check-mode`
// next to it says, and runs scripted turns: [[hold]] waits for a file named
// `release`, [[silent]] says nothing, [[error]] fails, [[background]] leaves
// a process running until a file named `background-done` appears, [[command]]
// runs a command that fails at `release` or is stopped, and [[refused]] ends as
// a turn does whose command auto mode could not check.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

export function chatMode(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'check-mode'), 'utf8')); } catch { return null; }
}

const flag = name => process.argv[process.argv.indexOf(name) + 1];

// Asks the first hook before a tool call, as the CLI does.
function guard(call) {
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
      const answer = mode.check === 'no-guard' ? null : await guard({ tool_name: 'Read', tool_input: { file_path: file }, cwd: process.cwd() });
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
      fs.appendFileSync(path.join(dir, 'heard'), JSON.stringify(text) + '\n');
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
      if (text.includes('[[background]]')) {
        spawn('/bin/sh', ['-c', `while [ ! -e '${path.join(dir, 'background-done')}' ]; do sleep 0.1; done`], { stdio: 'ignore' });
      }
      if (!text.includes('[[silent]]')) emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${text.split('\n')[0]}` }] } });
      if (text.includes('[[command]]')) {
        interrupted = false;
        const tool_use_id = `toolu_${process.pid}_${Date.now()}`;
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: tool_use_id, name: 'Bash', input: { command: 'make it' } }] } });
        while (!interrupted && !fs.existsSync(path.join(dir, 'release'))) await new Promise(resolve => setTimeout(resolve, 20));
        fs.rmSync(path.join(dir, 'release'), { force: true });
        const content = interrupted ? 'The tool use was rejected. This call was stopped while running. No permission prompt was involved.' : 'Exit code 2\nno such file';
        emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, is_error: true, content }] } });
        if (interrupted) return emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['stopped'] });
      }
      if (text.includes('[[refused]]')) {
        return emit({ type: 'result', subtype: 'success', is_error: true, permission_denials: [{ tool_name: 'Bash', auto_mode_unchecked: 'no_check_in_session' }], errors: ['not checked'] });
      }
      if (text.includes('[[hold]]')) await until('release');
      emit(text.includes('[[error]]') ? { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['it broke'] } : { type: 'result', subtype: 'success' });
    });
  }).on('close', () => process.exit(0));
}
