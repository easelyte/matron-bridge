import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writePrivateHeapSnapshot, KEEP, REFUSE_PCT, PAUSE_MS } from '../lib/heap-snapshot.js';
import { summarizeHeapSnapshot } from '../scripts/heap-snapshot-summary.mjs';

const tmp = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'heap-snap-'));
  tmp.push(d);
  return d;
}
afterEach(() => { for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('writePrivateHeapSnapshot', () => {
  it('writes into a private folder, pauses the watchdog around the write, and keeps the newest few', () => {
    const dir = path.join(tmpDir(), 'heap');
    const calls = [];
    let n = 0;
    const opts = {
      dir,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++)),
      heapStats: () => ({ used_heap_size: 10, heap_size_limit: 100 }),
      write: (file) => { calls.push('write'); fs.writeFileSync(file, '{}'); },
      pauseWatchdog: (ms) => calls.push(`pause ${ms}`),
      resumeWatchdog: () => calls.push('resume'),
    };
    for (let i = 0; i < KEEP + 2; i++) expect(writePrivateHeapSnapshot(opts).ok).toBe(true);
    expect(calls.slice(0, 3)).toEqual([`pause ${PAUSE_MS}`, 'write', 'resume']);
    const left = fs.readdirSync(dir).sort();
    expect(left.length).toBe(KEEP);
    expect(left.at(-1)).toBe('bridge-2026-01-01T00-00-03-000Z.heapsnapshot');
    if (process.platform !== 'win32') {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, left[0])).mode & 0o777).toBe(0o600);
    }
  });

  it('resumes the watchdog when the write throws', () => {
    const calls = [];
    expect(() => writePrivateHeapSnapshot({
      dir: tmpDir(),
      heapStats: () => ({ used_heap_size: 1, heap_size_limit: 100 }),
      write: () => { throw new Error('disk full'); },
      pauseWatchdog: () => calls.push('pause'),
      resumeWatchdog: () => calls.push('resume'),
    })).toThrow('disk full');
    expect(calls).toEqual(['pause', 'resume']);
  });

  it('removes a partial file when the write fails, so retention never keeps it over a good snapshot', () => {
    const dir = tmpDir();
    let n = 0;
    const opts = {
      dir,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++)),
      heapStats: () => ({ used_heap_size: 1, heap_size_limit: 100 }),
    };
    writePrivateHeapSnapshot({ ...opts, write: (f) => fs.writeFileSync(f, 'good') });
    expect(() => writePrivateHeapSnapshot({
      ...opts,
      write: (f) => { fs.writeFileSync(f, 'half'); throw new Error('EFBIG'); },
    })).toThrow('EFBIG');
    const left = fs.readdirSync(dir);
    expect(left).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, left[0]), 'utf8')).toBe('good');
  });

  it.skipIf(process.platform === 'win32')('refuses a folder that is a symlink, and touches nothing behind it', () => {
    const base = tmpDir();
    const target = path.join(base, 'elsewhere');
    fs.mkdirSync(target, { mode: 0o755 });
    fs.writeFileSync(path.join(target, 'other.heapsnapshot'), 'keep me');
    const link = path.join(base, 'heap');
    fs.symlinkSync(target, link);
    expect(() => writePrivateHeapSnapshot({
      dir: link,
      heapStats: () => ({ used_heap_size: 1, heap_size_limit: 100 }),
      write: () => { throw new Error('must not write'); },
    })).toThrow(/is not a directory/);
    expect(fs.readdirSync(target)).toEqual(['other.heapsnapshot']);
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
  });

  it('refuses when the heap is already near its limit', () => {
    const r = writePrivateHeapSnapshot({
      dir: tmpDir(),
      heapStats: () => ({ used_heap_size: REFUSE_PCT, heap_size_limit: 100 }),
      write: () => { throw new Error('must not write'); },
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/heap at 60% of its limit/);
  });

  it('compares the exact share with the refusal line, so 59.6% is still allowed', () => {
    const r = writePrivateHeapSnapshot({
      dir: tmpDir(),
      heapStats: () => ({ used_heap_size: REFUSE_PCT - 0.4, heap_size_limit: 100 }),
      write: (f) => fs.writeFileSync(f, 'ok'),
    });
    expect(r.ok).toBe(true);
  });
});

describe('heap-snapshot-summary', () => {
  it('sums a real snapshot by kind, names constructors, and never prints string contents', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'a.heapsnapshot');
    execFileSync(process.execPath, ['-e', `
      class LeakyThing { constructor(i) { this.i = i; this.s = 'planted-secret-' + i; } }
      globalThis.keep = Array.from({ length: 20000 }, (_, i) => new LeakyThing(i));
      globalThis.re = new RegExp('planted-' + 'pattern-' + Date.now());
      require('v8').writeHeapSnapshot(${JSON.stringify(file)});
    `]);
    // A small read size splits numbers, names and markers across chunks.
    const { totalSize, totalCount, rows } = await summarizeHeapSnapshot(file, { chunkSize: 4096 });
    expect(totalCount).toBeGreaterThan(20000);
    const leaky = rows.find((r) => r.label === 'LeakyThing [object]');
    expect(leaky.count).toBe(20000);
    expect(rows.reduce((n, r) => n + r.size, 0)).toBe(totalSize);
    expect(rows.some((r) => r.label === '(string)' || r.label === '(concatenated string)')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('planted-secret');
    expect(JSON.stringify(rows)).not.toContain('planted-pattern');

    // The command line, run through a symlinked path with a space in it.
    let script = path.resolve('scripts/heap-snapshot-summary.mjs');
    if (process.platform !== 'win32') {
      const link = path.join(dir, 'with space', 'summary.mjs');
      fs.mkdirSync(path.dirname(link));
      fs.symlinkSync(script, link);
      script = link;
    }
    const out = execFileSync(process.execPath, [script, file, '--top', '200'], { encoding: 'utf8' });
    expect(out).toMatch(/^\d+\.\d MB in \d+ objects\n/);
    expect(out).toMatch(/ 20000 {2}LeakyThing \[object\]/);
    expect(out).not.toContain('planted-');
  }, 30_000);

  it('rejects a snapshot cut short inside the nodes or strings array', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'whole.heapsnapshot');
    execFileSync(process.execPath, ['-e', `require('v8').writeHeapSnapshot(${JSON.stringify(file)})`]);
    const text = fs.readFileSync(file, 'utf8');
    const inNodes = text.indexOf('"nodes":[') + 200;
    const inStrings = text.indexOf('"strings":[') + 200;
    for (const [name, end] of [['nodes', inNodes], ['strings', inStrings]]) {
      const cut = path.join(dir, `cut-${name}.heapsnapshot`);
      fs.writeFileSync(cut, text.slice(0, end));
      await expect(summarizeHeapSnapshot(cut, { chunkSize: 4096 })).rejects.toThrow(/not a complete V8 heap snapshot/);
    }
    await expect(summarizeHeapSnapshot(file)).resolves.toHaveProperty('totalCount');
  }, 30_000);

  it('rejects a file that is not a heap snapshot', async () => {
    const file = path.join(tmpDir(), 'x.heapsnapshot');
    fs.writeFileSync(file, '{"hello": 1}');
    await expect(summarizeHeapSnapshot(file)).rejects.toThrow(/not a V8 heap snapshot/);
  });
});
