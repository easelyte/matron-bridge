import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { preferAsOomVictim, parseOomScoreAdj, DEFAULT_OOM_SCORE_ADJ } from '../lib/oom-victim.js';
import { CodexRpcClient } from '../lib/codex-rpc.js';
import { CodexAppServerSession } from '../lib/codex-app-session.js';
import { EventEmitter } from 'node:events';

// Session processes are the kernel's first choice when the machine runs out
// of memory, so one runaway command dies instead of the whole machine
// stalling and the bridge with it.

describe('parseOomScoreAdj', () => {
  it('takes 0 to 1000 and falls back on anything else', () => {
    expect(parseOomScoreAdj(undefined)).toBe(DEFAULT_OOM_SCORE_ADJ);
    expect(parseOomScoreAdj('')).toBe(DEFAULT_OOM_SCORE_ADJ);
    expect(parseOomScoreAdj('0')).toBe(0);
    expect(parseOomScoreAdj(' 300 ')).toBe(300);
    expect(parseOomScoreAdj('1000')).toBe(1000);
    expect(parseOomScoreAdj('1001')).toBe(DEFAULT_OOM_SCORE_ADJ);
    expect(parseOomScoreAdj('-5')).toBe(DEFAULT_OOM_SCORE_ADJ);
    expect(parseOomScoreAdj('high')).toBe(DEFAULT_OOM_SCORE_ADJ);
  });
});

describe('preferAsOomVictim', () => {
  const recorder = () => {
    const writes = [];
    return { writes, writeFileSync: (file, data) => { writes.push([file, data]); } };
  };

  it('writes the adjustment for the process on Linux', () => {
    const r = recorder();
    expect(preferAsOomVictim(4242, { platform: 'linux', writeFileSync: r.writeFileSync })).toBe(true);
    expect(r.writes).toEqual([['/proc/4242/oom_score_adj', String(DEFAULT_OOM_SCORE_ADJ)]]);
  });

  it('does nothing off Linux, without a pid, or switched off', () => {
    const r = recorder();
    expect(preferAsOomVictim(4242, { platform: 'darwin', writeFileSync: r.writeFileSync })).toBe(false);
    expect(preferAsOomVictim(4242, { platform: 'win32', writeFileSync: r.writeFileSync })).toBe(false);
    expect(preferAsOomVictim(undefined, { platform: 'linux', writeFileSync: r.writeFileSync })).toBe(false);
    expect(preferAsOomVictim(0, { platform: 'linux', writeFileSync: r.writeFileSync })).toBe(false);
    expect(preferAsOomVictim(4242, { platform: 'linux', adj: 0, writeFileSync: r.writeFileSync })).toBe(false);
    expect(r.writes).toEqual([]);
  });

  it('never throws: a process already gone is just false', () => {
    const gone = () => { throw Object.assign(new Error('no such process'), { code: 'ENOENT' }); };
    expect(preferAsOomVictim(4242, { platform: 'linux', writeFileSync: gone })).toBe(false);
  });

  const itOnLinux = process.platform === 'linux' ? it : it.skip;
  itOnLinux('really raises a child\'s score, and the child\'s own children inherit it', async () => {
    // The child waits for a line on stdin, then starts a grandchild that
    // prints its own adjustment.
    const child = spawn('sh', ['-c', 'read _; cat /proc/self/oom_score_adj'], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      expect(preferAsOomVictim(child.pid, { adj: 432 })).toBe(true);
      expect(fs.readFileSync(`/proc/${child.pid}/oom_score_adj`, 'utf8').trim()).toBe('432');
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stdin.end('go\n');
      await new Promise((resolve) => child.on('close', resolve));
      expect(out.trim()).toBe('432');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('wiring (index.js)', () => {
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

  it('marks every kind of agent process right after its spawn', () => {
    expect(index).toMatch(/const SESSION_OOM_SCORE_ADJ = parseOomScoreAdj\(process\.env\.MATRON_SESSION_OOM_SCORE_ADJ\)/);
    // Claude in print mode, Claude in a terminal, and Codex.
    expect(index).toMatch(/\}\);\n\n {2}markSessionProcess\(proc\.pid\);\n\n {2}const session = \{\n {4}agent: AGENT_CLAUDE,\n {4}proc,/);
    expect(index).toMatch(/markSessionProcess\(iv\.pty\?\.pid\);/);
    expect(index).toMatch(/codex\.on\('spawn', \(\{ child, args \}\) => \{\n {4}session\.proc = child;\n {4}markSessionProcess\(child\?\.pid\);/);
    // The Codex app server is started later, by its connection, which says
    // so in the spawn's own tick.
    expect(index).toMatch(/codex\.on\('server-spawn', child => markSessionProcess\(child\?\.pid\)\);/);
  });

  it('never marks the bridge itself', () => {
    expect(index).not.toMatch(/markSessionProcess\(process\.pid\)/);
    expect(index).not.toMatch(/preferAsOomVictim\(process\.pid/);
  });
});

describe('Codex app server', () => {
  const fakeChild = () => {
    const child = new EventEmitter();
    child.pid = 4321;
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.stdin = Object.assign(new EventEmitter(), { write() { return true; }, end() {} });
    child.kill = () => true;
    return child;
  };

  it('the connection announces its server in the same tick as the spawn', async () => {
    const child = fakeChild();
    const client = new CodexRpcClient({ spawnImpl: () => child, timeoutMs: 50 });
    const seen = [];
    client.on('spawn', c => seen.push(c.pid));
    const connecting = client.connect().catch(() => {});
    // Nothing has been awaited yet: the handshake has not answered.
    expect(seen).toEqual([4321]);
    client.close?.();
    await connecting;
  });

  it('the session passes it on as server-spawn', () => {
    const client = new EventEmitter();
    client.closed = false;
    const session = new CodexAppServerSession({ cwd: '/tmp', clientFactory: () => client });
    const seen = [];
    session.on('server-spawn', c => seen.push(c.pid));
    session.connection();
    client.emit('spawn', { pid: 77 });
    expect(seen).toEqual([77]);
  });
});
