import { describe, it, expect } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { stallCheck, parseStallMs, SLEEP_GAP_FACTOR, DEFAULT_STALL_MS } from '../lib/stall-watchdog.js';

const CHECK = 5_000;
const STALL = 120_000;

function runChecks(beats, { start = 0, step = CHECK } = {}) {
  let state = null;
  let t = start;
  const out = [];
  for (const beat of beats) {
    const r = stallCheck(state, { beat, now: t, checkMs: CHECK, stallMs: STALL });
    state = r.state;
    out.push(r.kill);
    t += step;
  }
  return out;
}

describe('stallCheck', () => {
  it('never kills while the heartbeat moves', () => {
    const beats = Array.from({ length: 200 }, (_, i) => i * 5);
    expect(runChecks(beats).some(Boolean)).toBe(false);
  });

  it('kills once the heartbeat has stood still for the stall time', () => {
    const n = STALL / CHECK;
    const kills = runChecks([1, ...Array(n + 1).fill(2)]);
    expect(kills.slice(0, n)).not.toContain(true);
    expect(kills.at(-1)).toBe(true);
  });

  it('starts counting again when the heartbeat moves', () => {
    const half = STALL / CHECK / 2;
    const beats = [...Array(half + 2).fill(1), ...Array(half + 2).fill(2)];
    expect(runChecks(beats).some(Boolean)).toBe(false);
  });

  it('treats a check that comes far too late as a sleeping machine, not a stall', () => {
    // Both threads froze for an hour; on waking the heartbeat has not moved
    // yet because the main thread has not run either.
    let r = stallCheck(null, { beat: 7, now: 0, checkMs: CHECK, stallMs: STALL });
    r = stallCheck(r.state, { beat: 7, now: CHECK, checkMs: CHECK, stallMs: STALL });
    r = stallCheck(r.state, { beat: 7, now: CHECK + 3_600_000, checkMs: CHECK, stallMs: STALL });
    expect(r.kill).toBe(false);
    // The count restarts from the wake-up.
    r = stallCheck(r.state, { beat: 7, now: CHECK + 3_600_000 + CHECK, checkMs: CHECK, stallMs: STALL });
    expect(r.kill).toBe(false);
    expect(SLEEP_GAP_FACTOR).toBeGreaterThan(1);
  });

  it('parses the setting: 0 turns it off, short values are raised to a minute', () => {
    expect(parseStallMs(undefined)).toBe(DEFAULT_STALL_MS);
    expect(parseStallMs('')).toBe(DEFAULT_STALL_MS);
    expect(parseStallMs('0')).toBe(0);
    expect(parseStallMs('300000')).toBe(300_000);
    expect(parseStallMs('50')).toBe(60_000);
    expect(parseStallMs('15000')).toBe(60_000);
    expect(parseStallMs('2m')).toBe(DEFAULT_STALL_MS);
  });
});

// A real process: the worker must see a blocked main thread and kill it,
// and must leave a healthy one alone.
function runChild(body) {
  const lib = pathToFileURL(path.resolve('lib/stall-watchdog.js')).href;
  const script = `import { startStallWatchdog } from ${JSON.stringify(lib)};
startStallWatchdog({ stallMs: 1500, checkMs: 100, beatMs: 50 });
${body}`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe('startStallWatchdog in a real process', () => {
  it('kills a process whose main thread is stuck', async () => {
    const r = await runChild(`setTimeout(() => { const t = Date.now(); while (Date.now() - t < 20000) { /* stuck */ } console.log('survived'); }, 300);`);
    expect(r.stdout).not.toContain('survived');
    expect(r.stderr).toContain('[stall-watchdog] the main thread has run no JavaScript');
    if (process.platform !== 'win32') expect(r.signal).toBe('SIGKILL');
    else expect(r.code).not.toBe(0);
  }, 15_000);

  // stderr a pipe nobody reads: the main thread blocks writing to it, and
  // the watchdog's own log line cannot get through either. The kill must
  // not wait for the line.
  it.skipIf(process.platform !== 'linux')('kills a stuck process even when its stderr pipe is full', async () => {
    const lib = pathToFileURL(path.resolve('lib/stall-watchdog.js')).href;
    const script = `import fs from 'node:fs';
import { startStallWatchdog } from ${JSON.stringify(lib)};
startStallWatchdog({ stallMs: 1500, checkMs: 100, beatMs: 50 });
// Starting the worker leaves fd 2 non-blocking, where a full pipe fails
// fast; set it back to blocking, the case where a write waits for ever.
process.stderr._handle.setBlocking(true);
setTimeout(() => { fs.writeSync(2, Buffer.alloc(4 * 1024 * 1024, 120)); console.log('survived'); }, 300);`;
    // A FIFO this test holds open and never reads (O_RDWR opens a FIFO
    // without waiting for a writer on Linux): the pipe fills and stays full.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-fifo-'));
    const fifo = path.join(dir, 'stderr');
    execFileSync('mkfifo', [fifo]);
    const fd = fs.openSync(fifo, fs.constants.O_RDWR);
    try {
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', fd] });
        let stdout = '';
        child.stdout.on('data', (d) => { stdout += d; });
        const timer = setTimeout(() => child.kill('SIGTERM'), 10_000);
        child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout }); });
      });
      expect(r.stdout).not.toContain('survived');
      expect(r.signal).toBe('SIGKILL');
    } finally {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('leaves a healthy process alone, and does not keep it alive', async () => {
    const r = await runChild(`const iv = setInterval(() => {}, 50); setTimeout(() => { clearInterval(iv); console.log('done'); }, 2500);`);
    expect(r.stdout).toContain('done');
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('stall-watchdog');
  }, 15_000);
});

describe('stallCheck pause', () => {
  it('does not count a pause (a heap snapshot being written) as a stall', () => {
    let r = stallCheck(null, { beat: 1, now: 0, checkMs: CHECK, stallMs: STALL });
    for (let t = CHECK; t <= STALL * 2; t += CHECK) {
      r = stallCheck(r.state, { beat: 1, now: t, checkMs: CHECK, stallMs: STALL, pausedUntil: STALL * 3 });
      expect(r.kill).toBe(false);
    }
    // Once the pause ends, the full stall time runs again from there.
    const end = STALL * 3;
    for (let t = end; t < end + STALL; t += CHECK) {
      r = stallCheck(r.state, { beat: 1, now: t, checkMs: CHECK, stallMs: STALL, pausedUntil: end });
      expect(r.kill).toBe(false);
    }
    r = stallCheck(r.state, { beat: 1, now: end + STALL, checkMs: CHECK, stallMs: STALL, pausedUntil: end });
    expect(r.kill).toBe(true);
  });
});
