import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import childProcess, { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { encodeProjectDir } from '../../lib/transcript-dir.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
export function probeConfinement(run = spawnSync) {
  return run('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', 'true'], {
    env: { PATH: process.env.PATH }, stdio: 'ignore', timeout: 1000,
  }).status === 0;
}
const bwrapAvailable = probeConfinement();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function supervise(launch, beforeRelaunch) {
  let stopped = false;
  const supervisor = {
    child: null, launches: 0, exits: [],
    restart() { stopped = false; start(); },
    stop(signal = 'SIGTERM') {
      stopped = true;
      const child = supervisor.child;
      if (child && child.exitCode == null && child.signalCode == null) child.kill(signal);
    },
  };
  function start() {
    const child = launch();
    supervisor.child = child;
    supervisor.launches++;
    child.once('exit', (code, signal) => {
      supervisor.exits.push({ code, signal });
      if (!stopped && code === 75) {
        if (beforeRelaunch) Promise.resolve(beforeRelaunch()).then(() => { if (!stopped) start(); });
        else start();
      }
    });
  }
  start();
  return supervisor;
}

async function waitFor(read, diagnostics = () => '', timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`bridge harness timed out: ${diagnostics()}`);
}

async function randomPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Run the actual entry point from a disposable source copy: startup writes
// generated MCP config beside index.js. Where available, bwrap adds a read-only
// filesystem view, private /tmp and PID namespace. Otherwise own a process group.
export async function startBridge({ confine = true, interactive = true, env: extraEnv = {}, beforeRelaunch,
  journalRequest, journalFeatures, journalHello = {}, localMcpConfig, claudeServers, claudeVersion = '2.1.400', postTimeoutMs = 1000, chatClaude = null, chatCodex = null, codexStub = null } = {}) {
  const confined = confine && bwrapAvailable;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-process-'));
  const checkout = path.join(home, 'bridge');
  const workdir = path.join(home, 'work');
  const readonly = path.join(home, 'readonly');
  const probeTarget = '/tmp/harness-readonly/probe';
  const repoProbeTarget = path.join(repo, `.harness-write-${path.basename(home)}`);
  const frames = [];
  let seq = 0;
  let journal;
  let supervisor;
  let output = '';
  const diagnostics = () => output.slice(-4000);
  async function close() {
    if (supervisor?.child) {
      const child = supervisor.child;
      supervisor.stop();
      if (child.exitCode == null && child.signalCode == null) {
        try {
          await waitFor(() => child.exitCode != null || child.signalCode != null, diagnostics, 4000);
        } catch {
          supervisor.stop('SIGKILL');
          await once(child, 'exit');
        }
      }
    }
    // The group may still contain children after the bridge itself has exited.
    if (!confined && supervisor?.child) supervisor.child.kill('SIGKILL');
    if (journal) {
      for (const socket of journal.clients) socket.terminate();
      await new Promise(resolve => journal.close(resolve));
    }
    // A broken confinement would leave the repo-side probe behind; always remove it.
    fs.rmSync(repoProbeTarget, { force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
  try {
    fs.mkdirSync(checkout);
    fs.mkdirSync(workdir);
    fs.mkdirSync(readonly);
    // The refused-write probe targets a HOME-owned fixture exposed read-only
    // outside HOME, so a confinement mutation can only write disposable data.
    fs.writeFileSync(path.join(home, 'probe.mjs'), `import fs from 'node:fs';
try { fs.writeFileSync(${JSON.stringify(probeTarget)}, 'probe'); }
catch (error) {
  if (error.code === 'EROFS') console.log('harness: outside HOME write refused');
  else throw error;
}
try { fs.writeFileSync(${JSON.stringify(repoProbeTarget)}, 'probe', { flag: 'wx' }); }
catch (error) {
  if (error.code === 'EROFS') console.log('harness: real repo write refused');
  else throw error;
}
`);
    fs.mkdirSync(path.join(home, 'bin'));
    // Only code/config inputs; never copy a live .env, overlay or HOME state.
    for (const name of ['index.js', 'package.json', 'package-lock.json', '.gitignore', 'mcp-config.json', 'lib', 'hooks', 'bin', 'scripts',
      'coordinator', 'BRIDGE_CLAUDE.md', 'BRIDGE_CODEX.md', 'BRIDGE_COORDINATOR.md', 'BRIDGE_NOTICES.md']) {
      fs.cpSync(path.join(repo, name), path.join(checkout, name), { recursive: true });
    }
    // This box's own overlay, when a test needs one.
    if (localMcpConfig) fs.writeFileSync(path.join(checkout, 'mcp-config.local.json'), JSON.stringify(localMcpConfig));
    const gitEnv = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
    for (const args of [['init'], ['add', '.'], ['-c', 'user.name=alice', '-c', 'user.email=alice',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'Disposable checkout']]) {
      const result = spawnSync('git', args, { cwd: checkout, env: gitEnv, encoding: 'utf8', timeout: 5000 });
      if (result.status !== 0) throw new Error('Cannot initialize disposable checkout');
    }
    // repairSpawnHelperOnce only adds spawn-helper exec bits, as npm ci's postinstall already does.
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(checkout, 'node_modules'), 'dir');
    fs.copyFileSync(path.join(repo, 'test/stub-claude.mjs'), path.join(home, 'stub-claude.mjs'));
    fs.writeFileSync(path.join(home, 'stub-claude.mjs'),
      fs.readFileSync(path.join(home, 'stub-claude.mjs'), 'utf8')
        .replace('function emit(event) {', 'function emit(event) { event.session_id = process.env.STUB_SESSION_ID;')
        .replace("process.stdout.write('> ');", `process.stdout.write(${JSON.stringify('❯ \n──────\n  ? for shortcuts')});`)
        .replace('function consume(text) {', `function consume(text) {
  if (text === '__crash__') process.exit(1);
  if (text === '__resume_failed__') {
    emit({ type: 'result', is_error: true, errors: ['No conversation found'] });
    setTimeout(() => process.exit(1), 500);
    return;
  }`));
    // Adapt the existing PTY stub to the transcript location the real bridge tails.
    const shim = `#!${process.execPath}\nimport fs from 'node:fs';
import path from 'node:path';
${claudeServers ? "if (process.argv.includes('--version')) { console.log('__VERSION__ (Claude Code)'); process.exit(0); }".replace('__VERSION__', claudeVersion) : ''}
fs.appendFileSync(process.env.HOME + '/stub-launches', JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n');
const { transcriptPathFor } = await import('../bridge/lib/transcript-dir.js');
const flag = process.argv.findIndex(arg => arg === '--session-id' || arg === '--resume');
if (flag < 0 || !process.argv[flag + 1]) process.exit(2);
process.env.STUB_SESSION_ID = process.argv[flag + 1];
process.env.TRANSCRIPT_PATH = transcriptPathFor(process.cwd(), process.argv[flag + 1]);
fs.mkdirSync(path.dirname(process.env.TRANSCRIPT_PATH), { recursive: true });
fs.appendFileSync(process.env.HOME + '/stub-starts', process.pid + '\\n');
if (process.argv.includes('--print')) {
  const { createInterface } = await import('node:readline');
  const emit = event => {
    event.session_id = process.env.STUB_SESSION_ID;
    fs.appendFileSync(process.env.TRANSCRIPT_PATH, JSON.stringify(event) + '\\n');
    console.log(JSON.stringify(event));
  };
  createInterface({ input: process.stdin }).on('line', line => {
    const servers = ${JSON.stringify(claudeServers ?? null)};
    if (servers) emit({ type: 'system', subtype: 'init', model: 'stub', tools: [], mcp_servers: servers });
    const event = JSON.parse(line);
    const text = Array.isArray(event.message.content)
      ? event.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : event.message.content;
    if (text === '__resume_failed__') {
      emit({ type: 'result', is_error: true, errors: ['No conversation found'] });
      setTimeout(() => process.exit(1), 500);
      return;
    }
    emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'echo: ' + text }] } });
    emit({ type: 'result', subtype: 'success' });
  });
} else {
await import('../stub-claude.mjs');
// An idle crash: the test creates crash-<pid> to make this exact child exit 1
// without a turn in flight, so the bridge sees no lost work to recover.
setInterval(() => { if (fs.existsSync(path.join(process.env.HOME, 'crash-' + process.pid))) process.exit(1); }, 25);
process.stdout.write('\\n? for shortcuts\\n');
}\n`;
    fs.writeFileSync(path.join(home, 'bin', 'claude'), shim, { mode: 0o755 });
    // Ahead of any installed `codex` on PATH.
    if (codexStub) fs.writeFileSync(path.join(home, 'bin', 'codex'), `#!${process.execPath}\n${codexStub}`, { mode: 0o755 });
    if (chatClaude) {
      // The stand-in for sessions behind people chats, with its state next to it.
      const helpers = path.join(checkout, 'test', 'helpers');
      fs.mkdirSync(helpers, { recursive: true });
      fs.copyFileSync(path.join(repo, 'test/helpers/stub-chat-claude.mjs'), path.join(helpers, 'stub-chat-claude.mjs'));
      fs.writeFileSync(path.join(home, 'check-mode'), JSON.stringify(chatClaude));
      if (chatClaude.real) {
        fs.copyFileSync(path.join(repo, 'ask-user.js'), path.join(checkout, 'ask-user.js'));
        fs.rmSync(path.join(home, 'bin', 'claude'));
        fs.symlinkSync(chatClaude.real, path.join(home, 'bin', 'claude'));
      } else fs.writeFileSync(path.join(home, 'bin', 'claude'), `#!${process.execPath}
import(${JSON.stringify(path.join(helpers, 'stub-chat-claude.mjs'))}).then(stub => stub.runChatClaude(${JSON.stringify(home)}));\n`, { mode: 0o755 });
    }
    if (chatCodex) {
      fs.writeFileSync(path.join(home, 'check-mode'), JSON.stringify(chatCodex));
      fs.copyFileSync(path.join(repo, 'ask-user.js'), path.join(checkout, 'ask-user.js'));
      if (chatCodex.real) fs.symlinkSync(chatCodex.real, path.join(home, 'bin', 'codex'));
      else fs.writeFileSync(path.join(home, 'bin', 'codex'), `#!${process.execPath}
import(${JSON.stringify(path.join(repo, 'test/helpers/stub-chat-codex.mjs'))}).then(stub => stub.runChatCodex(${JSON.stringify(home)}));\n`, { mode: 0o755 });
    }
    journal = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    // The bridge also asks the journal over HTTP (GET /me names the owner, and
    // user messages are held until it is known). ws answers every plain request
    // with 426, so serve that one route and keep 426 for the rest.
    journal._server.removeAllListeners('request');
    journal._server.on('request', (req, res) => {
      if (req.method === 'GET' && req.url === '/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ user: { name: 'harness' }, github: null }));
        return;
      }
      if (journalRequest?.(req, res)) return;
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required');
    });
    journal.on('connection', socket => {
      socket.on('message', data => {
        const frame = JSON.parse(data.toString());
        frames.push(frame);
        // A journal sends each saved event back. The bridge sends a released
        // queue card again after every frame that went out, until it reads that:
        // not reading for a moment gives it the time to.
        if ((chatClaude || chatCodex) && frame.op === 'publish' && (frame.type === 'prompt' || frame.payload?.kind === 'queued_release')) {
          frame.echoed = ++seq;
          socket.send(JSON.stringify({ kind: 'journal', seq, sender: 'agent:box', ts: Date.now(), convo_id: frame.convo_id, type: frame.type, payload: frame.payload }));
          if (frame.type === 'prompt_reply') { socket._socket.pause(); setTimeout(() => socket._socket.resume(), 100); }
        }
        if (frame.op === 'hello') {
          // As the journal does: the settings go only to a bridge that lists them.
          const { integrations_settings, ...rest } = journalHello;
          const { integrations_settings_v1, ...features } = journalFeatures ?? {};
          const listed = frame.features?.includes('integrations_settings_v1');
          socket.send(JSON.stringify({ kind: 'control', op: 'hello_ok', seq: 0, ...rest,
            features: journalFeatures && { ...features, ...(listed ? { integrations_settings_v1 } : {}) },
            ...(listed ? { integrations_settings } : {}) }));
        }
      });
    });
    await once(journal, 'listening');
    const port = await randomPort();
    const env = {
      HOME: home, TMPDIR: home, MATRON_BRIDGE_API_AUTH: 'off', XDG_CONFIG_HOME: path.join(home, '.config'),
      PATH: `${path.join(home, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      JOURNAL_WS_URL: `ws://127.0.0.1:${journal.address().port}/ws`,
      JOURNAL_TOKEN: 'harness-only', JOURNAL_CONTROL_CONVO_ID: 'harness-control',
      ALLOWED_USER_IDS: 'harness',
      DEFAULT_WORKDIR: workdir, MATRON_BRIDGE_API_PORT: String(port),
      MATRON_INTERACTIVE_MODE: interactive ? '1' : '0', MATRON_CODE_UPDATE_RESTART: '0',
      SESSION_IDLE_TIMEOUT_MS: '0', MATRON_KEEP_AWAKE: 'off', MATRON_CRASH_RECOVERY_PROMPT: '0',
      MATRON_LIVE_OUTPUT_TTL: '3153600000', // Keep startup's literal /tmp sweep inert in both modes.
      // No usage re-read at shutdown: it launches `claude -p /usage` (and the
      // Codex app server where one is installed), one-shots the respawn
      // counts would see and that can outlive the bridge in this HOME.
      SHUTDOWN_LIMITS_WAIT_MS: '0',
      ...extraEnv,
    };
    supervisor = supervise(() => {
      const child = confined ? childProcess.spawn('bwrap', ['--die-with-parent', '--unshare-pid', '--as-pid-1', '--info-fd', '3',
        '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
        '--tmpfs', '/tmp', '--bind', home, home, '--ro-bind', readonly, '/tmp/harness-readonly',
        '--chdir', checkout, process.execPath, '--import', path.join(home, 'probe.mjs'), 'index.js'],
      { cwd: checkout, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
        : childProcess.spawn(process.execPath, ['index.js'], {
          cwd: checkout, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      let info = '';
      let nodePid;
      const killWrapper = child.kill.bind(child);
      if (confined) child.stdio[3].on('data', data => {
        info += data;
        try { nodePid = JSON.parse(info)['child-pid']; } catch { /* incomplete frame */ }
      });
      child.kill = signal => {
        if (!confined) {
          if (!child.pid) return false;
          try { process.kill(-child.pid, signal); return true; } catch (error) {
            if (error.code !== 'ESRCH') throw error;
            return false;
          }
        }
        if (!nodePid) return killWrapper(signal);
        try { process.kill(nodePid, signal); return true; } catch { return false; }
      };
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      child.on('error', error => { output += error.message; });
      return child;
    }, beforeRelaunch);
    function postResponse(route, body = {}, headers = {}) {
      return fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body), signal: AbortSignal.timeout(postTimeoutMs),
      });
    }
    async function post(route, body, headers) {
      const response = await postResponse(route, body, headers);
      if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
      return response.json();
    }
    // With another journal (JOURNAL_WS_URL) the frames go there.
    await waitFor(() => (extraEnv.JOURNAL_WS_URL || frames.some(frame => frame.op === 'hello'))
      && output.includes(`Local API listening on 127.0.0.1:${port}`), diagnostics);
    function sendFrame(frame) {
      seq++;
      for (const socket of journal.clients) socket.send(JSON.stringify({
        kind: 'journal', seq, sender: 'user:harness', ts: Date.now(), ...frame,
      }));
      return seq;
    }
    function sendText(convoId, body) {
      sendFrame({ convo_id: convoId, type: 'text', payload: { body } });
    }
    let session;
    let requests = 0;
    return {
      // One request of the journal to the box, as its relay sends it.
      async rpc(method, params, from = 0) {
        const request_id = `rq_${++requests}`;
        for (const socket of journal.clients) socket.send(JSON.stringify({ kind: 'rpc', request: { request_id, from_device_id: from, method, params } }));
        return waitFor(() => frames.find(frame => frame.op === 'agent_response' && frame.request_id === request_id), diagnostics, 12_000);
      },
      dropConnections() { for (const socket of journal.clients) socket.terminate(); },
      sendControl(frame) { for (const socket of journal.clients) socket.send(JSON.stringify(frame)); },
      ready: true, confined, home, checkout, port, frames, supervisor, post, postResponse, sendText, sendFrame,
      transcript(id) {
        const file = path.join(home, '.claude', 'projects', encodeProjectDir(workdir), `${id}.jsonl`);
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
      },
      // The process behind a number a stand-in CLI wrote down, or null. With
      // confinement that number counts in the bridge's own PID namespace, so
      // outside it is nobody's or somebody else's: only one that runs this
      // HOME's own CLI is taken.
      processOf(pid) {
        if (process.platform !== 'linux') { try { process.kill(pid, 0); return pid; } catch { return null; } }
        return Number(fs.readdirSync('/proc').find(name => {
          if (!/^\d+$/.test(name)) return false;
          try {
            return fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').some(arg => arg.startsWith(path.join(home, 'bin') + path.sep))
              && Number(/^NSpid:.*\s(\d+)$/m.exec(fs.readFileSync(`/proc/${name}/status`, 'utf8'))[1]) === pid;
          } catch { return false; }
        })) || null;
      },
      crashIdle(pid) {
        fs.writeFileSync(path.join(home, 'crash-' + pid), '');
      },
      stubLaunches() {
        const log = path.join(home, 'stub-launches');
        return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
      },
      stubStarts() {
        const log = path.join(home, 'stub-starts');
        return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(Number) : [];
      },
      get output() { return output; },
      async startSession(command = '/start') {
        const existing = new Set((await post('/sessions')).map(s => s.claudeSessionId));
        sendText('harness-control', command);
        session = await waitFor(async () => (await post('/sessions')).find(s => s.alive && !existing.has(s.claudeSessionId)), diagnostics);
        return session;
      },
      async echo(text) {
        sendText(session.claudeSessionId, text);
        const transcript = path.join(home, '.claude', 'projects',
          encodeProjectDir(workdir), `${session.claudeSessionId}.jsonl`);
        const content = await waitFor(() => {
          if (!fs.existsSync(transcript)) return false;
          const content = fs.readFileSync(transcript, 'utf8');
          return content.includes(`echo: ${text}`) && content;
        }, diagnostics);
        if (interactive) await post('/turn-end', { session_id: session.claudeSessionId });
        await waitFor(async () => (await post('/sessions')).some(s => s.alive && !s.busy), diagnostics);
        return content;
      },
      async terminate() {
        const child = supervisor.child;
        supervisor.stop();
        await waitFor(() => child.exitCode != null || child.signalCode != null, diagnostics, 4000);
        return supervisor.exits.at(-1);
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
