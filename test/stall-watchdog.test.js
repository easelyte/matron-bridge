import { describe, it, expect } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { stallCheck, parseStallMs, formatStack, SLEEP_GAP_FACTOR, DEFAULT_STALL_MS, STACK_FRAMES } from '../lib/stall-watchdog.js';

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
function runChild(body, { stackWaitMs, stackLimits, nodeArgs = [] } = {}) {
  const lib = pathToFileURL(path.resolve('lib/stall-watchdog.js')).href;
  const extra = (stackWaitMs ? `, stackWaitMs: ${stackWaitMs}` : '') + (stackLimits ? `, stackLimits: ${JSON.stringify(stackLimits)}` : '');
  const script = `import { startStallWatchdog } from ${JSON.stringify(lib)};
startStallWatchdog({ stallMs: 1500, checkMs: 100, beatMs: 50${extra} });
${body}`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe('formatStack', () => {
  const root = path.resolve('/srv/bridge');
  const frame = (functionName, file, lineNumber, columnNumber = 4) => ({
    functionName,
    url: file.startsWith('node:') ? file : pathToFileURL(file).href,
    location: { lineNumber, columnNumber },
  });

  it('names frames innermost first, bridge files relative to its folder, others by their last two parts', () => {
    const line = formatStack([
      frame('parseAll', path.join(root, 'lib', 'x.js'), 9),
      frame('', path.join(root, 'index.js'), 99),
      frame('listOnTimeout', 'node:internal/timers', 584),
      frame('vendored', path.resolve('/opt/other/pkg/y.js'), 0, 0),
    ], { root });
    expect(line).toBe('parseAll (lib/x.js:10:5) <- (anonymous) (index.js:100:5) <- listOnTimeout (node:internal/timers:585:5) <- vendored (pkg/y.js:1:1)');
  });

  it('shortens plain paths too (CommonJS scripts report no file: URL)', () => {
    const line = formatStack([
      { functionName: 'inBridge', url: path.join(root, 'lib', 'z.cjs'), location: { lineNumber: 1, columnNumber: 0 } },
      { functionName: 'elsewhere', url: path.resolve('/opt/other/pkg/w.cjs'), location: { lineNumber: 2, columnNumber: 0 } },
    ], { root });
    expect(line).toBe('inBridge (lib/z.cjs:2:1) <- elsewhere (pkg/w.cjs:3:1)');
  });

  it('caps the frames and says how many it left out', () => {
    const frames = Array.from({ length: STACK_FRAMES + 3 }, (_, i) => frame(`f${i}`, path.join(root, 'a.js'), i));
    const line = formatStack(frames, { root });
    expect(line.split(' <- ')).toHaveLength(STACK_FRAMES + 1);
    expect(line.endsWith(' <- … 3 more')).toBe(true);
  });

  it('gives an empty line for no frames and survives odd ones', () => {
    expect(formatStack([], { root })).toBe('');
    expect(formatStack(undefined, { root })).toBe('');
    expect(formatStack([{}], { root })).toBe('(anonymous) (?:?:?)');
  });
});

describe('startStallWatchdog in a real process', () => {
  it('kills a process whose main thread is stuck, and logs where it was stuck', async () => {
    const r = await runChild(`function spinsForEver() { const t = Date.now(); while (Date.now() - t < 20000) { /* stuck */ } console.log('survived'); }
function callsTheSpinner() { spinsForEver(); }
setTimeout(callsTheSpinner, 300);`);
    expect(r.stdout).not.toContain('survived');
    expect(r.stderr).toContain('[stall-watchdog] the main thread has run no JavaScript');
    expect(r.stderr).toMatch(/main thread stack: spinsForEver \([^)]*:\d+:\d+\) <- callsTheSpinner \([^)]*\) <- listOnTimeout \(node:internal\/timers:\d+:\d+\)/);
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
startStallWatchdog({ stallMs: 1500, checkMs: 100, beatMs: 50, stackWaitMs: 1000 });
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

  // A main thread blocked in a native call never takes the inspector's
  // pause: the kill must go ahead without the stack.
  it.skipIf(process.platform === 'win32')('still kills when the main thread is stuck in a native call and gives no stack', async () => {
    const r = await runChild(`import { execFileSync } from 'node:child_process';
setTimeout(() => { execFileSync('sleep', ['8']); console.log('survived'); }, 300);`, { stackWaitMs: 1000 });
    expect(r.stdout).not.toContain('survived');
    expect(r.stderr).toContain('main thread stack: not available');
    expect(r.signal).toBe('SIGKILL');
  }, 15_000);

  // V8 sends the whole stack before anything trims it. A stack too big for
  // the stack worker's heap must cost only the line, never the kill.
  it('still kills when the stack worker runs out of heap on a deep stack', async () => {
    const r = await runChild(`function deep(n) { if (n === 0) { for (;;) {} } return deep(n - 1) + 1; }
setTimeout(() => deep(6000), 300);`, { stackWaitMs: 2000, stackLimits: { maxOldGenerationSizeMb: 4, maxYoungGenerationSizeMb: 1 }, nodeArgs: ['--stack-size=4000'] });
    expect(r.stderr).toContain('main thread stack: not available');
    if (process.platform !== 'win32') expect(r.signal).toBe('SIGKILL');
    else expect(r.code).not.toBe(0);
  }, 15_000);

  it('names the innermost frames of a deep stack and counts the rest', async () => {
    const r = await runChild(`function deep(n) { if (n === 0) { for (;;) {} } return deep(n - 1) + 1; }
setTimeout(() => deep(1000), 300);`);
    expect(r.stderr).toMatch(/main thread stack: deep \([^)]*\) <- deep/);
    expect(r.stderr).toMatch(/<- … \d+ more/);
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
