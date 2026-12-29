import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { probeConfinement, startBridge, supervise } from './helpers/bridge-process.js';
import { encodeProjectDir } from '../lib/transcript-dir.js';

it.each([
  { route: 'same-room resume', newRoom: false, level: 'auto' },
  { route: '!resume into a new room', newRoom: true, level: 'auto' },
  { route: '!resume into a new room', newRoom: true, level: 'medium' },
])('preserves persisted $level on $route', async ({ newRoom, level }) => {
  const bridge = await startBridge({ interactive: false });
  try {
    const sessionId = randomUUID();
    const sourceRoom = 'effort-source-room';
    const workdir = path.join(bridge.home, 'work');
    const config = path.join(bridge.home, '.claude');
    const project = path.join(config, 'projects', encodeProjectDir(workdir));
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(config, 'settings.json'), '{"effortLevel":"high"}');
    fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), JSON.stringify({
      type: 'user', sessionId, cwd: workdir, message: { role: 'user', content: 'Previous turn' },
    }) + '\n');
    const persistedFile = path.join(bridge.home, '.claude-matrix-sessions.json');
    fs.writeFileSync(persistedFile, JSON.stringify({
      [sourceRoom]: { sessionId, journalConvoId: sourceRoom, workdir, agent: 'claude', claudeEffort: level },
    }));

    if (newRoom) bridge.sendText('harness-control', `/resume --claude ${sessionId}`);
    else bridge.sendText(sourceRoom, 'Continue the previous turn');

    await expect.poll(async () => (await bridge.post('/sessions'))
      .find(session => session.alive && session.claudeSessionId === sessionId)?.roomId,
    { timeout: 8000, message: 'Claude resumed the persisted session' }).toEqual(expect.any(String));
    const roomId = (await bridge.post('/sessions')).find(session => session.claudeSessionId === sessionId).roomId;
    expect(roomId === sourceRoom).toBe(!newRoom);
    await expect.poll(() => bridge.frames.find(frame => frame.op === 'status' && frame.convo_id === sourceRoom)?.status?.effort)
      .toBe(level);
    await expect.poll(() => bridge.stubLaunches().find(launch => launch.args.includes(sessionId))?.args)
      .toEqual(expect.arrayContaining(['--resume', sessionId]));
    const { args } = bridge.stubLaunches().find(launch => launch.args.includes(sessionId));
    if (level === 'auto') expect(args).not.toContain('--effort');
    else expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', level]);
    await expect.poll(() => JSON.parse(fs.readFileSync(persistedFile, 'utf8'))[roomId]?.claudeEffort).toBe(level);
  } finally {
    await bridge.close();
  }
}, 20000);

it('requires a successful namespace launch even when bwrap version succeeds', () => {
  let status = 1;
  const run = vi.fn((command, args) => ({ status: args.includes('--version') ? 0 : status }));
  expect(probeConfinement(run)).toBe(false);
  status = null; // Missing binary, signal or timeout.
  expect(probeConfinement(run)).toBe(false);
  status = 0;
  expect(probeConfinement(run)).toBe(true);
  expect(run).toHaveBeenCalledWith('bwrap',
    ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', 'true'],
    { env: { PATH: process.env.PATH }, stdio: 'ignore', timeout: 1000 });
});

it.each([true, false])('keeps the literal /tmp sweep inert (confine=%s)', async confine => {
  const error = new Error('harness launch intercepted');
  let env;
  // Inspect the actual spawn options without booting a sweep, even on red.
  const launch = vi.spyOn(childProcess, 'spawn').mockImplementation((command, args, options) => {
    env = options.env;
    throw error;
  });
  try {
    await expect(startBridge({ confine })).rejects.toThrow(error.message);
    const ttl = Number.parseInt(env.MATRON_LIVE_OUTPUT_TTL, 10);
    expect(Number.isInteger(ttl)).toBe(true);
    expect(ttl).toBeGreaterThanOrEqual(31536000);
  } finally {
    launch.mockRestore();
  }
}, 15000);

describe('fake bridge supervisor', () => {
  function fixture() {
    const children = [];
    const supervisor = supervise(() => {
      const child = new EventEmitter();
      child.kill = signal => child.emit('exit', null, signal);
      children.push(child);
      return child;
    });
    return { supervisor, children };
  }

  it('counts launches and relaunches on exit 75', () => {
    const { supervisor, children } = fixture();
    expect(supervisor.launches).toBe(1);
    children[0].emit('exit', 75, null);
    expect(supervisor.launches).toBe(2);
    expect(supervisor.child).toBe(children[1]);
    expect(supervisor.exits).toEqual([{ code: 75, signal: null }]);
    supervisor.stop();
  });

  it.each([0, 74, 76, 1, null])('does not relaunch on exit %s', code => {
    const { supervisor, children } = fixture();
    children[0].emit('exit', code, code === null ? 'SIGTERM' : null);
    expect(supervisor.exits).toHaveLength(1);
    expect(supervisor.launches).toBe(1);
    supervisor.stop();
  });

  it('stopping suppresses a pending exit-75 relaunch', () => {
    const { supervisor, children } = fixture();
    children[0].kill = () => {};
    supervisor.stop();
    children[0].emit('exit', 75, null);
    expect(supervisor.exits).toHaveLength(1);
    expect(supervisor.launches).toBe(1);
  });
});

function processTable(home) {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,stat='], {
    encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' },
  }).trim().split('\n').map(line => {
    const [pid, ppid, stat] = line.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), stat };
  });
}

it.each(['auto', 'fallback'])('boots, sees hello, starts a stub session and exits 0 on SIGTERM (%s)', async mode => {
  const fallback = mode === 'fallback';
  const originalCopy = fs.cpSync;
  // A child outside session bookkeeping must also die with the fallback group.
  const copy = fallback && vi.spyOn(fs, 'cpSync').mockImplementation((source, target, options) => {
    originalCopy(source, target, options);
    if (path.basename(source) === 'index.js') fs.appendFileSync(target, `
const { spawn: harnessSpawn } = await import('node:child_process');
harnessSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  env: process.env, stdio: 'ignore',
});
`);
  });
  let bridge;
  try {
    bridge = await startBridge({ confine: !fallback });
  } finally {
    if (copy) copy.mockRestore();
  }
  try {
    expect(bridge.ready).toBe(true);
    expect(fs.existsSync(path.join(bridge.checkout, '.git'))).toBe(true);
    if (fallback) {
      expect(bridge.supervisor.child.spawnargs[0]).toBe(process.execPath);
      expect(bridge.confined).toBe(false);
    }
    if (bridge.confined) {
      expect(bridge.output).toContain('harness: real repo write refused');
      expect(bridge.output).toContain('harness: outside HOME write refused');
      expect(bridge.supervisor.child.spawnargs).toContain('--unshare-pid');
      expect(bridge.supervisor.child.spawnargs).toContain('--ro-bind');
    }
    expect(bridge.port).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(bridge.checkout, '.mcp-config-generated.json'))).toBe(true);
    expect(bridge.frames.some(frame => frame.op === 'hello')).toBe(true);
    const session = await bridge.startSession();
    expect(session.alive).toBe(true);
    expect(session.workdir.startsWith(bridge.home)).toBe(true);
    expect(await bridge.echo('harness smoke')).toContain('echo: harness smoke');
    const descendants = new Set([bridge.supervisor.child.pid]);
    if (fallback) {
      const table = processTable(bridge.home);
      let size;
      do {
        size = descendants.size;
        for (const row of table) if (descendants.has(row.ppid)) descendants.add(row.pid);
      } while (descendants.size !== size);
      expect(descendants.size).toBeGreaterThan(2); // bridge, extra child, stub session
    }
    const exit = await bridge.terminate();
    expect(exit).toEqual({ code: 0, signal: null });
    expect(bridge.supervisor.launches).toBe(1);
    if (fallback) {
      await vi.waitFor(() => {
        const live = processTable(bridge.home).filter(row => descendants.has(row.pid) && !row.stat.startsWith('Z'));
        expect(live.map(row => row.pid)).toEqual([]);
      }, { timeout: 3000, interval: 50 });
    }
  } finally {
    // Test-owned group only; also clean up when testing a broken group-kill mutation.
    if (fallback && bridge.supervisor.child.spawnargs[0] === process.execPath) {
      try { process.kill(-bridge.supervisor.child.pid, 'SIGKILL'); } catch (error) {
        expect(error.code).toBe('ESRCH');
      }
    }
    await bridge.close();
    expect(fs.existsSync(bridge.home)).toBe(false);
  }
}, 20000);

// These faults affect only the disposable source copy, before any real boot.
it.each(['ENOENT', 'EACCES', 'EIO'])('refuses source-copy failure %s and cleans HOME', async code => {
  const error = Object.assign(new Error(`fixture ${code}`), { code });
  const homes = vi.spyOn(fs, 'mkdtempSync');
  const copy = vi.spyOn(fs, 'cpSync').mockImplementationOnce(() => { throw error; });
  try {
    await expect(startBridge()).rejects.toThrow(`fixture ${code}`);
    expect(fs.existsSync(homes.mock.results[0].value)).toBe(false);
  } finally {
    copy.mockRestore();
    homes.mockRestore();
  }
});

it('refuses boot timeout and cleans HOME', async () => {
  let resolved;
  const originalCopy = fs.cpSync;
  const homes = vi.spyOn(fs, 'mkdtempSync');
  const copy = vi.spyOn(fs, 'cpSync').mockImplementation((source, target, options) => {
    if (path.basename(source) === 'index.js') {
      fs.writeFileSync(target, "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);\n");
    } else {
      originalCopy(source, target, options);
    }
  });
  try {
    await expect(startBridge().then(bridge => { resolved = bridge; return bridge; })).rejects.toThrow('bridge harness timed out:');
    expect(fs.existsSync(homes.mock.results[0].value)).toBe(false);
  } finally {
    await resolved?.close();
    copy.mockRestore();
    homes.mockRestore();
  }
}, 15000);

it('counts a rejected launch before argument validation', async () => {
  const bridge = await startBridge({ confine: false });
  try {
    const result = spawnSync(path.join(bridge.home, 'bin/claude'), ['--harness-invalid'], {
      cwd: path.join(bridge.home, 'work'),
      env: { HOME: bridge.home, PATH: '/usr/bin:/bin' }, timeout: 2000,
    });
    expect(result.status).toBe(2);
    expect(bridge.stubLaunches().filter(launch => launch.args.includes('--harness-invalid'))).toHaveLength(1);
    expect(bridge.stubStarts()).toEqual([]);
  } finally {
    await bridge.close();
  }
}, 15000);

it.each([true, false])('counts and starts resumed launches within the crash budget (interactive=%s)', async interactive => {
  const bridge = await startBridge({ confine: false, interactive });
  try {
    const session = await bridge.startSession();
    await bridge.echo('before crash');
    const launches = () => bridge.stubLaunches().filter(launch => launch.args.includes(session.claudeSessionId));
    expect(launches()).toHaveLength(1);
    // restartCount 0, 1 and 2 restart; 3 exhausts the existing budget.
    for (let count = 0; count < 3; count++) {
      const child = launches().at(-1);
      expect(bridge.stubStarts()).toContain(child.pid);
      // node-pty reports signal exits as 0; use a nonzero stub exit for PTY.
      // An idle crash: a crash mid-turn also starts a recovery turn, which this
      // test is not about.
      if (interactive) bridge.crashIdle(child.pid);
      else process.kill(child.pid, 'SIGKILL'); // Only the fixture's recorded child.
      await vi.waitFor(() => {
        expect(launches()).toHaveLength(count + 2);
        const resumed = launches().at(-1);
        expect(resumed.args).toContain('--resume');
        expect(resumed.args[resumed.args.indexOf('--resume') + 1]).toBe(session.claudeSessionId);
        expect(bridge.stubStarts()).toContain(resumed.pid);
      }, { timeout: 4000, interval: 50 });
      expect(await bridge.echo(`after crash ${count}`)).toContain(`echo: after crash ${count}`);
    }
    if (interactive) bridge.sendText(session.claudeSessionId, '__crash__');
    else process.kill(launches().at(-1).pid, 'SIGKILL');
    await vi.waitFor(async () => {
      expect((await bridge.post('/sessions')).some(s => s.alive)).toBe(false);
    }, { timeout: 4000, interval: 50 });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(launches()).toHaveLength(4);
    expect(bridge.supervisor.launches).toBe(1);
  } finally {
    await bridge.close();
  }
}, 20000);

it.each([true, false])('does not restart after a resume failure (interactive=%s)', async interactive => {
  const bridge = await startBridge({ confine: false, interactive });
  try {
    const session = await bridge.startSession();
    await bridge.echo('before resume failure');
    const launches = () => bridge.stubLaunches().filter(launch => launch.args.includes(session.claudeSessionId));
    bridge.sendText(session.claudeSessionId, '__resume_failed__');
    await vi.waitFor(() => {
      expect(bridge.output).toContain('session not found, clearing stale ID');
    }, { timeout: 4000, interval: 50 });
    await vi.waitFor(async () => {
      expect((await bridge.post('/sessions')).some(s => s.alive)).toBe(false);
    }, { timeout: 4000, interval: 50 });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(launches()).toHaveLength(1);
  } finally {
    await bridge.close();
  }
}, 15000);
