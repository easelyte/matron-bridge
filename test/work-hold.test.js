import { describe, expect, it } from 'vitest';
import {
  WORK_HOLD_MAX_MS, WORK_HOLD_LEASE_MS, liveWorkChildren, workHold, keepAwakeUntil, parseProcessTable,
  mcpServerSignatures, isMcpServerProcess, isRenamedMcpServerProcess, isConsoleHostProcess, isCodexToolHostProcess, createTransferHold,
} from '../lib/work-hold.js';

// A session with work in flight is not idle (a colleague's
// hour-plus `rake test`, started from a chat session, was cut off when the
// bridge's idle reaper killed the session at the 60-minute mark; in
// interactive mode the PTY hang-up took the test run with it, the load fell,
// and the host idle-stopped the box 90 minutes later). Two signals say "work
// in flight": a turn in progress, and a live child process of the claude
// process that is not one of its MCP servers.
//
// Which children are MCP servers comes from the MCP config claude was
// spawned with (Bugbot on #289): a name denylist matched real work whose
// command line mentioned chrome or xvfb-run, and missed every server that
// was not a stock one (an mcp-config.local.json extra).

const T0 = 1_700_000_000_000;

// The servers as index.js resolves them for a Linux box, plus a local extra.
const SERVERS = {
  'ask-user': { command: 'node', args: ['/home/d/matron-bridge/ask-user.js'], env: { BRIDGE_API_URL: 'http://127.0.0.1:9802' } },
  'show-file': { command: 'node', args: ['/home/d/matron-bridge/show-file-mcp.js'] },
  'chrome-devtools': { command: '/home/d/matron-bridge/hooks/xvfb-wrap.sh', args: ['npx', '-y', 'chrome-devtools-mcp', '--no-usage-statistics', '--acceptInsecureCerts', '--chromeArg=--no-sandbox', '--viewport=1920x1080'] },
  circleci: { command: 'node', args: ['/home/d/circleci-mcp/server.js'] },
  remote: { url: 'https://mcp.example.com/sse' },
};
const SIGNATURES = mcpServerSignatures(SERVERS);

describe('mcpServerSignatures', () => {
  it('names each stdio server by its distinctive argv tokens — no launchers, no flags, no url-only servers', () => {
    expect(SIGNATURES).toEqual([
      ['/home/d/matron-bridge/ask-user.js'],
      ['/home/d/matron-bridge/show-file-mcp.js'],
      ['/home/d/matron-bridge/hooks/xvfb-wrap.sh', 'chrome-devtools-mcp'],
      ['/home/d/circleci-mcp/server.js'],
    ]);
  });

  it('accepts a list of servers, drops duplicates and servers with nothing distinctive', () => {
    expect(mcpServerSignatures([SERVERS['ask-user'], SERVERS['ask-user'], { command: 'node', args: ['--inspect'] }, null])).toEqual([
      ['/home/d/matron-bridge/ask-user.js'],
    ]);
    expect(mcpServerSignatures(null)).toEqual([]);
  });
});

describe('isMcpServerProcess', () => {
  it('recognises a configured server as claude actually runs it: as given, npx rewritten to npm exec, or exec\'d by its launcher', () => {
    expect(isMcpServerProcess('node /home/d/matron-bridge/ask-user.js', SIGNATURES)).toBe(true);
    expect(isMcpServerProcess('/usr/local/bin/node /home/d/circleci-mcp/server.js', SIGNATURES)).toBe(true);
    expect(isMcpServerProcess('/bin/bash /home/d/matron-bridge/hooks/xvfb-wrap.sh npx -y chrome-devtools-mcp --no-usage-statistics --acceptInsecureCerts --chromeArg=--no-sandbox --viewport=1920x1080', SIGNATURES)).toBe(true);
    const mac = mcpServerSignatures({ browser: { command: 'npx', args: ['-y', 'chrome-devtools-mcp', '--no-usage-statistics'] } });
    expect(isMcpServerProcess('npm exec chrome-devtools-mcp --no-usage-statistics --acceptInsecureCerts --viewport=1920x1080', mac)).toBe(true);
    const uv = mcpServerSignatures({ py: { command: 'uvx', args: ['some-mcp', '--port', '0'] } });
    expect(isMcpServerProcess('/home/d/.cache/uv/archive-v0/abc/bin/some-mcp --port 0', uv)).toBe(true);
  });

  it('needs every distinctive token as a whole argv token — a command that merely mentions the name is work', () => {
    expect(isMcpServerProcess('/usr/bin/zsh -c source snap.sh && eval xvfb-run chromium --headless rake test:browser', SIGNATURES)).toBe(false);
    expect(isMcpServerProcess('npm exec chrome-devtools-mcp-tests', SIGNATURES)).toBe(false);
    expect(isMcpServerProcess('/bin/bash /home/d/matron-bridge/hooks/xvfb-wrap.sh npx -y some-other-mcp', SIGNATURES)).toBe(false);
    expect(isMcpServerProcess('node server.js', SIGNATURES)).toBe(false); // not the circleci server: a path token must match in full
    expect(isMcpServerProcess('node /home/d/matron-bridge/ask-user.js', [])).toBe(false);
    expect(isMcpServerProcess('', SIGNATURES)).toBe(false);
    expect(isMcpServerProcess(null, SIGNATURES)).toBe(false);
  });
});

// A server may rename itself once it is running (chrome-devtools-mcp sets
// process.title), and the process table then shows the new name with no
// arguments in place of the configured script path. Where the bridge unwraps
// the framebuffer launcher (macOS, Windows) that server is a direct child of
// claude, so nothing above it matches either, and it held every restart.
describe('isRenamedMcpServerProcess', () => {
  // The browser server as index.js resolves it where there is no wrapper.
  const UNWRAPPED = mcpServerSignatures({
    'ask-user': { command: 'node', args: ['/Users/d/matron-bridge/ask-user.js'] },
    'chrome-devtools': { command: 'node', args: ['/Users/d/matron-bridge/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js', '--no-usage-statistics', '--viewport=1920x1080'] },
  });

  it('recognises a bare process title that is a configured server script\'s name without its extension', () => {
    expect(isRenamedMcpServerProcess('chrome-devtools-mcp', UNWRAPPED)).toBe(true);
    expect(isRenamedMcpServerProcess('  chrome-devtools-mcp  ', UNWRAPPED)).toBe(true);
    expect(isRenamedMcpServerProcess('ask-user', UNWRAPPED)).toBe(true);
    // A script given with no directory still lends its name.
    expect(isRenamedMcpServerProcess('server', mcpServerSignatures([{ command: 'node', args: ['server.js'] }]))).toBe(true);
    // Windows config: backslash path.
    expect(isRenamedMcpServerProcess('chrome-devtools-mcp', mcpServerSignatures([{ command: 'node.exe', args: ['C:\\bridge\\bin\\chrome-devtools-mcp.js'] }]))).toBe(true);
  });

  it('leaves anything with arguments, another name, or no script to take a name from as work', () => {
    expect(isRenamedMcpServerProcess('chrome-devtools-mcp --version', UNWRAPPED)).toBe(false);
    expect(isRenamedMcpServerProcess('chrome-devtools', UNWRAPPED)).toBe(false);
    expect(isRenamedMcpServerProcess('rake', UNWRAPPED)).toBe(false);
    expect(isRenamedMcpServerProcess('', UNWRAPPED)).toBe(false);
    expect(isRenamedMcpServerProcess('chrome-devtools-mcp', [])).toBe(false);
    // A directory or package argument is not a script: its name proves nothing.
    expect(isRenamedMcpServerProcess('project', mcpServerSignatures([{ command: 'npx', args: ['some-mcp', '/home/d/project'] }]))).toBe(false);
    expect(isRenamedMcpServerProcess('some-mcp', mcpServerSignatures([{ command: 'npx', args: ['some-mcp'] }]))).toBe(false);
  });
});

describe('liveWorkChildren', () => {
  const table = [
    { pid: 1, ppid: 0, args: '/sbin/init' },
    { pid: 100, ppid: 1, args: 'node /home/d/matron-bridge/index.js' },
    { pid: 200, ppid: 100, args: 'claude --print --verbose --input-format stream-json' },
    { pid: 201, ppid: 200, args: 'node /home/d/matron-bridge/ask-user.js' },
    { pid: 202, ppid: 200, args: 'node /home/d/matron-bridge/show-file-mcp.js' },
    { pid: 203, ppid: 200, args: '/bin/sh /home/d/matron-bridge/hooks/xvfb-wrap.sh npx -y chrome-devtools-mcp --no-usage-statistics' },
    { pid: 204, ppid: 203, args: 'Xvfb :99 -screen 0 1280x800x24' },
    { pid: 205, ppid: 203, args: 'node /home/d/.npm/_npx/abc/node_modules/.bin/chrome-devtools-mcp' },
    { pid: 206, ppid: 205, args: '/opt/google/chrome/chrome --headless --remote-debugging-port=0' },
    { pid: 300, ppid: 200, args: '/usr/bin/zsh -c source /home/d/.claude/shell-snapshots/snapshot-zsh-1.sh && eval docker compose exec -T php-fpm rake test:run' },
    { pid: 301, ppid: 300, args: 'docker compose exec -T php-fpm rake test:run' },
    { pid: 302, ppid: 301, args: 'docker exec -i abc rake test:run' },
    { pid: 207, ppid: 200, args: 'node /home/d/circleci-mcp/server.js' }, // an mcp-config.local.json extra
    { pid: 400, ppid: 100, args: 'claude --print --verbose' }, // another session's claude
    { pid: 401, ppid: 400, args: '/usr/bin/bash -c sleep 3000' },
  ];

  it('returns the descendants of the claude process that are work, grandchildren included', () => {
    const work = liveWorkChildren(200, table, SIGNATURES);
    expect(work.map((p) => p.pid).sort((a, b) => a - b)).toEqual([300, 301, 302]);
  });

  it('never counts the servers claude spawns for itself — stock or local extra — nor the browser stack under them', () => {
    const quiet = table.filter((p) => ![300, 301, 302].includes(p.pid));
    expect(liveWorkChildren(200, quiet, SIGNATURES)).toEqual([]);
  });

  it('counts a tool call whose command line mentions chrome or xvfb-run, and the browser it started', () => {
    const browserTest = [
      ...table.filter((p) => ![300, 301, 302].includes(p.pid)),
      { pid: 310, ppid: 200, args: '/usr/bin/zsh -c source /home/d/.claude/shell-snapshots/snapshot-zsh-1.sh && eval xvfb-run --auto-servernum rake test:browser' },
      { pid: 311, ppid: 310, args: 'xvfb-run --auto-servernum rake test:browser' },
      { pid: 312, ppid: 311, args: 'Xvfb :101 -screen 0 1280x1024x24' },
      { pid: 313, ppid: 311, args: 'ruby /home/d/app/bin/rake test:browser' },
      { pid: 314, ppid: 313, args: '/usr/bin/chromium --headless --remote-debugging-port=9222' },
    ];
    expect(liveWorkChildren(200, browserTest, SIGNATURES).map((p) => p.pid).sort((a, b) => a - b)).toEqual([310, 311, 312, 313, 314]);
  });

  it('never counts a server that renamed itself, where claude runs it with no wrapper, nor the browser under it', () => {
    const unwrapped = mcpServerSignatures({
      'ask-user': { command: 'node', args: ['/Users/d/matron-bridge/ask-user.js'] },
      'chrome-devtools': { command: 'node', args: ['/Users/d/matron-bridge/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js', '--no-usage-statistics'] },
    });
    const mac = [
      { pid: 200, ppid: 100, args: 'claude --print --verbose' },
      { pid: 201, ppid: 200, args: 'node /Users/d/matron-bridge/ask-user.js' },
      { pid: 203, ppid: 200, args: 'chrome-devtools-mcp' },
      { pid: 206, ppid: 203, args: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --remote-debugging-pipe' },
    ];
    expect(liveWorkChildren(200, mac, unwrapped)).toEqual([]);
  });

  it('counts a process of the same bare name that a tool call started: only claude\'s own children can be its servers', () => {
    const unwrapped = mcpServerSignatures([{ command: 'node', args: ['/Users/d/matron-bridge/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js'] }]);
    const job = [
      { pid: 200, ppid: 100, args: 'claude --print --verbose' },
      { pid: 300, ppid: 200, args: '/bin/zsh -c npx chrome-devtools-mcp' },
      { pid: 301, ppid: 300, args: 'chrome-devtools-mcp' },
    ];
    expect(liveWorkChildren(200, job, unwrapped).map((p) => p.pid)).toEqual([300, 301]);
  });

  it('with no signatures every descendant is work: an unknown config never hides a job', () => {
    expect(liveWorkChildren(200, table).map((p) => p.pid).sort((a, b) => a - b)).toEqual([201, 202, 203, 204, 205, 206, 207, 300, 301, 302]);
  });

  it('never counts the console host Windows gives a console program, but counts a conhost started as a job, and anything running under a console host', () => {
    const win = [
      { pid: 10, ppid: 1, args: 'C:\\Program Files\\nodejs\\node.exe index.js' },
      { pid: 20, ppid: 10, args: 'C:\\Users\\u\\.local\\bin\\claude.exe --print --verbose' },
      { pid: 21, ppid: 20, args: '\\??\\C:\\WINDOWS\\system32\\conhost.exe 0x4' },
      { pid: 22, ppid: 20, args: 'C:\\WINDOWS\\system32\\conhost.exe 0xffffffff -ForceV1' },
      { pid: 23, ppid: 20, args: 'conhost.exe --headless powershell.exe -File build.ps1' },
      { pid: 24, ppid: 23, args: 'powershell.exe -File build.ps1' },
    ];
    expect(liveWorkChildren(20, win.slice(0, 4), SIGNATURES)).toEqual([]);
    expect(liveWorkChildren(20, win, SIGNATURES).map((p) => p.pid).sort((a, b) => a - b)).toEqual([23, 24]);
    const underHost = [...win.slice(0, 3), { pid: 25, ppid: 21, args: 'C:\\Program Files\\nodejs\\node.exe server.js' }];
    expect(liveWorkChildren(20, underHost, SIGNATURES).map((p) => p.pid)).toEqual([25]);
    expect(isConsoleHostProcess('"C:\\WINDOWS\\system32\\conhost.exe" 0x4')).toBe(true);
    expect(isConsoleHostProcess('conhost.exe --headless cmd.exe')).toBe(false);
    expect(isConsoleHostProcess('cmd.exe /k echo C:\\Windows\\System32\\conhost.exe 0x4')).toBe(false);
    expect(isConsoleHostProcess('"C:\\Program Files\\x\\conhost.exe" 0x4')).toBe(true);
    expect(isConsoleHostProcess('\\??\\C:\\WINDOWS\\system32\\conhost.exe 0xffffffff -ForceV1')).toBe(true);
    expect(isConsoleHostProcess(undefined)).toBe(false);
  });

  it('never counts the tool host codex keeps open after its first tool call, but counts a command running under it', () => {
    const BIN = '/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin';
    const HOST = 'codex-code-mode-host';
    const codex = [
      { pid: 50, ppid: 1, args: `${BIN}/codex app-server --listen stdio://` },
      { pid: 51, ppid: 50, args: `${BIN}/${HOST} --listen grpc+stdio://` },
    ];
    expect(liveWorkChildren(50, codex, SIGNATURES)).toEqual([]);
    const running = [...codex, { pid: 52, ppid: 51, args: '/bin/bash -lc npm test' }, { pid: 53, ppid: 50, args: '/bin/bash -lc sleep 900' }];
    expect(liveWorkChildren(50, running, SIGNATURES).map((p) => p.pid).sort((a, b) => a - b)).toEqual([52, 53]);
    const sameName = [codex[0], { pid: 54, ppid: 50, args: 'codex-code-mode-host 3600' }];
    expect(liveWorkChildren(50, sameName, SIGNATURES).map((p) => p.pid)).toEqual([54]);
    expect(isCodexToolHostProcess('"C:\\Program Files\\codex\\codex-code-mode-host.exe" --listen grpc+stdio://')).toBe(true);
    expect(isCodexToolHostProcess('C:\\codex\\codex-code-mode-host.exe --listen grpc+stdio://')).toBe(true);
    // Only the helper as codex launches it: not a job that names it, a longer
    // name, or other arguments.
    expect(isCodexToolHostProcess(HOST)).toBe(false);
    expect(isCodexToolHostProcess(`${HOST} --listen stdio://`)).toBe(false);
    expect(isCodexToolHostProcess(`${HOST} --listen grpc+stdio:// && npm test`)).toBe(false);
    expect(isCodexToolHostProcess(`/bin/bash -lc ${BIN}/${HOST} --listen grpc+stdio://`)).toBe(false);
    expect(isCodexToolHostProcess(`${BIN}/${HOST}-tests --all`)).toBe(false);
    expect(isCodexToolHostProcess(`${BIN}/codex app-server --listen stdio://`)).toBe(false);
    expect(isCodexToolHostProcess(undefined)).toBe(false);
  });

  it('is scoped to the given pid — another session\'s children are not this session\'s work', () => {
    expect(liveWorkChildren(400, table, SIGNATURES).map((p) => p.pid)).toEqual([401]);
    expect(liveWorkChildren(999, table, SIGNATURES)).toEqual([]);
    expect(liveWorkChildren(null, table, SIGNATURES)).toEqual([]);
    expect(liveWorkChildren(200, [], SIGNATURES)).toEqual([]);
  });
});

describe('parseProcessTable', () => {
  it('parses `ps -axo pid=,ppid=,args=` output, tolerating leading spaces and args with spaces', () => {
    const out = '    1     0 /sbin/init splash\n  200   100 claude --print --verbose\n  300   200 /usr/bin/zsh -c source x && eval y\n\n';
    expect(parseProcessTable(out)).toEqual([
      { pid: 1, ppid: 0, args: '/sbin/init splash' },
      { pid: 200, ppid: 100, args: 'claude --print --verbose' },
      { pid: 300, ppid: 200, args: '/usr/bin/zsh -c source x && eval y' },
    ]);
    expect(parseProcessTable('')).toEqual([]);
    expect(parseProcessTable(null)).toEqual([]);
  });
});

describe('workHold', () => {
  it('holds while waiting for an answer, unless the age cap has passed', () => {
    expect(workHold({ awaitingAnswer: true, idleSince: T0 - WORK_HOLD_MAX_MS + 1, now: T0 }))
      .toEqual({ reason: 'waiting for an answer' });
    for (const age of [WORK_HOLD_MAX_MS, WORK_HOLD_MAX_MS + 1]) {
      expect(workHold({ awaitingAnswer: true, idleSince: T0 - age, now: T0 })).toBeNull();
    }
  });

  it('reports a busy turn before a pending answer', () => {
    expect(workHold({ busy: true, awaitingAnswer: true, idleSince: T0, now: T0 }))
      .toEqual({ reason: 'turn in progress' });
  });

  it('does not hold for an answer unless the caller opts in', () => {
    expect(workHold({ idleSince: T0, now: T0 })).toBeNull();
    expect(workHold({ awaitingAnswer: false, idleSince: T0, now: T0 })).toBeNull();
  });

  it('holds queued input before subagents and children', () => {
    expect(workHold({ queuedInput: true, subagentCount: 1, children: [{ pid: 1, args: 'sleep 60' }], idleSince: T0, now: T0 }))
      .toEqual({ reason: 'input queued for delivery' });
  });

  it('releases queued input at the age cap', () => {
    expect(workHold({ queuedInput: true, idleSince: T0 - WORK_HOLD_MAX_MS + 1, now: T0 }))
      .toEqual({ reason: 'input queued for delivery' });
    expect(workHold({ queuedInput: true, idleSince: T0 - WORK_HOLD_MAX_MS, now: T0 })).toBeNull();
  });

  it('reports a running turn ahead of queued input', () => {
    expect(workHold({ busy: true, queuedInput: true, idleSince: T0, now: T0 }))
      .toEqual({ reason: 'turn in progress' });
  });

  it('defaults to no queued input', () => {
    expect(workHold({ idleSince: T0, now: T0 })).toBeNull();
    expect(workHold({ queuedInput: false, idleSince: T0, now: T0 })).toBeNull();
  });

  it('holds a session mid-turn', () => {
    expect(workHold({ busy: true, children: [], idleSince: T0 - 3600_000, now: T0 })).toEqual({ reason: 'turn in progress' });
  });

  it('holds a session whose claude process still has work children, naming them', () => {
    const children = [{ pid: 301, args: 'docker compose exec -T php-fpm rake test:run' }];
    const hold = workHold({ busy: false, children, idleSince: T0 - 3600_000, now: T0 });
    expect(hold.reason).toMatch(/1 child process/);
    expect(hold.reason).toContain('docker compose exec -T php-fpm rake test:run');
  });

  it('does not hold an idle session with nothing running', () => {
    expect(workHold({ busy: false, children: [], idleSince: T0 - 3600_000, now: T0 })).toBeNull();
  });

  it('stops holding once the session has been idle for the cap, so a wedged job cannot pin it forever', () => {
    const children = [{ pid: 1, args: 'sleep infinity' }];
    expect(workHold({ busy: true, children, idleSince: T0 - WORK_HOLD_MAX_MS, now: T0 })).toBeNull();
    expect(workHold({ busy: false, children, idleSince: T0 - WORK_HOLD_MAX_MS - 1, now: T0 })).toBeNull();
    expect(workHold({ busy: false, children, idleSince: T0 - WORK_HOLD_MAX_MS + 1, now: T0 })).not.toBeNull();
  });

  it('holds on running subagents under the same age cap', () => {
    for (const subagentCount of [1, 2]) {
      expect(workHold({ subagentCount, idleSince: T0 - 3600_000, now: T0 }))
        .toEqual({ reason: `${subagentCount} subagent${subagentCount === 1 ? '' : 's'} still running` });
      expect(workHold({ subagentCount, idleSince: T0 - WORK_HOLD_MAX_MS, now: T0 })).toBeNull();
    }
    for (const subagentCount of [0, undefined, null, NaN, -1, '2']) {
      expect(workHold({ subagentCount, idleSince: T0, now: T0 })).toBeNull();
    }
  });

  it('holds on open Codex runs however long the chat has been idle, after subagents and before children', () => {
    expect(workHold({ codexRuns: 1, idleSince: T0, now: T0 })).toEqual({ reason: '1 Codex run still open' });
    expect(workHold({ codexRuns: 2, children: [{ pid: 1, args: 'sleep 60' }], idleSince: T0, now: T0 }))
      .toEqual({ reason: '2 Codex runs still open' });
    expect(workHold({ codexRuns: 1, subagentCount: 1, idleSince: T0, now: T0 }))
      .toEqual({ reason: '1 subagent still running' });
    expect(workHold({ codexRuns: 1, subagentCount: 1, idleSince: T0 - 2 * WORK_HOLD_MAX_MS, now: T0 }))
      .toEqual({ reason: '1 Codex run still open' });
    for (const codexRuns of [0, null, undefined]) expect(workHold({ codexRuns, idleSince: T0, now: T0 })).toBeNull();
  });

  it('names a pending answer only when nothing else is running', () => {
    const waiting = { awaitingAnswer: true, idleSince: T0, now: T0 };
    expect(workHold(waiting)).toEqual({ reason: 'waiting for an answer' });
    for (const work of [{ busy: true }, { queuedInput: true }, { subagentCount: 1 }, { codexRuns: 1 }, { children: [{ pid: 1, args: 'sleep 60' }] }]) {
      expect(workHold({ ...waiting, ...work }).reason).not.toBe('waiting for an answer');
    }
  });

  it('caps at eight hours and leases the host marker fifteen minutes at a time', () => {
    expect(WORK_HOLD_MAX_MS).toBe(8 * 3600 * 1000);
    expect(WORK_HOLD_LEASE_MS).toBe(15 * 60 * 1000);
  });
});

describe('keepAwakeUntil', () => {
  it('is the later of the reminder hold and the work lease, or null when neither', () => {
    expect(keepAwakeUntil({ timerUntil: T0 + 10, workUntil: T0 + 20 })).toBe(T0 + 20);
    expect(keepAwakeUntil({ timerUntil: T0 + 30, workUntil: T0 + 20 })).toBe(T0 + 30);
    expect(keepAwakeUntil({ timerUntil: null, workUntil: T0 + 20 })).toBe(T0 + 20);
    expect(keepAwakeUntil({ timerUntil: T0 + 10, workUntil: 0 })).toBe(T0 + 10);
    expect(keepAwakeUntil({ timerUntil: null, workUntil: 0 })).toBeNull();
    expect(keepAwakeUntil({})).toBeNull();
  });
});

describe('createTransferHold: file transfers in flight keep the box up', () => {
  it('leases while anything is active, releases at 0, and is bounded by WORK_HOLD_MAX_MS of continuous activity', () => {
    let t = 1_000_000;
    const hold = createTransferHold({ now: () => t });
    expect(hold.update(0)).toBe(0);
    expect(hold.update(2)).toBe(t + WORK_HOLD_LEASE_MS);
    t += 60_000;
    expect(hold.update(1)).toBe(t + WORK_HOLD_LEASE_MS);
    // Activity drops to 0: the lease is released at once.
    t += 60_000;
    expect(hold.update(0)).toBe(0);
    // A new burst starts its own clock.
    const start = t;
    expect(hold.update(1)).toBe(t + WORK_HOLD_LEASE_MS);
    t = start + WORK_HOLD_MAX_MS - 1;
    expect(hold.update(1)).toBe(t + WORK_HOLD_LEASE_MS);
    t = start + WORK_HOLD_MAX_MS;
    expect(hold.update(3)).toBe(0);
    // Until activity drops to 0, the bound stands; then a fresh burst is held again.
    t += 60_000;
    expect(hold.update(1)).toBe(0);
    expect(hold.update(0)).toBe(0);
    expect(hold.update(1)).toBe(t + WORK_HOLD_LEASE_MS);
  });

  it('treats junk counts as nothing active', () => {
    const hold = createTransferHold({ now: () => 5 });
    for (const n of [undefined, null, NaN, -1, '2']) expect(hold.update(n)).toBe(0);
  });
});
