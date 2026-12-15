import { describe, it, expect, vi } from 'vitest';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// In-memory fs fake (same shape as test/recent-folders.test.js) modelling
// POSIX atomic-rename semantics: writeFileSync lands the temp file, renameSync
// atomically replaces the target with it (and removes the temp).
function fakeFs(initial = {}) {
  const files = { ...initial };
  return {
    files,
    readFileSync: (p) => {
      if (!(p in files)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return files[p];
    },
    writeFileSync: vi.fn((p, data) => { files[p] = data; }),
    renameSync: vi.fn((from, to) => {
      if (!(from in files)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      files[to] = files[from];
      delete files[from];
    }),
    unlinkSync: vi.fn((p) => { delete files[p]; }),
  };
}

const FILE = '/home/alice/.durable-store.json';

describe('atomicWriteFileSync', () => {
  it('writes a pid-tagged temp sibling, then renames it onto the target (never opens the target directly)', () => {
    const fs = fakeFs({ [FILE]: 'old' });
    atomicWriteFileSync(FILE, 'new', { fs });
    // The write went to a temp path, not the durable file.
    const writtenPaths = fs.writeFileSync.mock.calls.map(c => c[0]);
    expect(writtenPaths).toEqual([`${FILE}.${process.pid}.tmp`]);
    // Then a rename landed the complete file onto the target, temp gone.
    expect(fs.renameSync).toHaveBeenCalledWith(`${FILE}.${process.pid}.tmp`, FILE);
    expect(Object.keys(fs.files)).toEqual([FILE]);
    expect(fs.files[FILE]).toBe('new');
  });

  it('a write that fails mid-save (ENOSPC) retains the prior durable file and rethrows', () => {
    const prior = JSON.stringify({ keep: true });
    const fs = fakeFs({ [FILE]: prior });
    fs.writeFileSync.mockImplementation(() => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; });
    expect(() => atomicWriteFileSync(FILE, 'partial', { fs })).toThrow(/ENOSPC/);
    // The durable file is UNCHANGED — it was never opened, never truncated.
    expect(fs.files[FILE]).toBe(prior);
    expect(fs.renameSync).not.toHaveBeenCalled();
  });

  it('a rename failure retains the prior durable file and cleans up the temp', () => {
    const prior = 'prior-contents';
    const fs = fakeFs({ [FILE]: prior });
    fs.renameSync.mockImplementation(() => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; });
    expect(() => atomicWriteFileSync(FILE, 'new', { fs })).toThrow(/EPERM/);
    expect(fs.files[FILE]).toBe(prior);
    // Best-effort cleanup removed the orphaned temp.
    expect(fs.unlinkSync).toHaveBeenCalledWith(`${FILE}.${process.pid}.tmp`);
    expect(Object.keys(fs.files)).toEqual([FILE]);
  });

  it('tolerates an fs without unlinkSync during failure cleanup (original error still surfaces)', () => {
    const fs = fakeFs({ [FILE]: 'prior' });
    fs.writeFileSync.mockImplementation(() => { throw new Error('EROFS'); });
    delete fs.unlinkSync;
    expect(() => atomicWriteFileSync(FILE, 'new', { fs })).toThrow(/EROFS/);
    expect(fs.files[FILE]).toBe('prior');
  });

  it('requests an fsync durability barrier via { flush: true } on the temp write, BEFORE the rename', () => {
    const order = [];
    const fs = fakeFs({ [FILE]: 'old' });
    fs.writeFileSync.mockImplementation((p, data) => { order.push(`write:${p}`); fs.files[p] = data; });
    fs.renameSync.mockImplementation((from, to) => { order.push(`rename:${from}->${to}`); fs.files[to] = fs.files[from]; delete fs.files[from]; });

    atomicWriteFileSync(FILE, 'new', { fs });

    const tmp = `${FILE}.${process.pid}.tmp`;
    // The barrier is the flush option on the temp write — writeFileSync fsyncs
    // the file through its own descriptor before closing it (Node >= 21), so the
    // rename can only publish fully-persisted bytes. No reopen (which would add a
    // read-permission requirement a restrictive umask could deny).
    expect(fs.writeFileSync).toHaveBeenCalledWith(tmp, 'new', { flush: true, mode: 0o600, flag: 'wx' });
    // ...and the flushed write strictly precedes the rename.
    expect(order).toEqual([`write:${tmp}`, `rename:${tmp}->${FILE}`]);
    expect(fs.files[FILE]).toBe('new');
  });

  it('a writeback failure surfaced by the flush (EIO/ENOSPC) fails CLOSED — throws, no rename, prior target intact', () => {
    // With { flush: true } a real fsync error surfaces AS a writeFileSync throw,
    // before the rename — so the durable target is never touched.
    const prior = JSON.stringify({ keep: true });
    const fs = fakeFs({ [FILE]: prior });
    fs.writeFileSync.mockImplementation(() => { const e = new Error('EIO'); e.code = 'EIO'; throw e; });
    expect(() => atomicWriteFileSync(FILE, 'new', { fs })).toThrow(/EIO/);
    expect(fs.files[FILE]).toBe(prior);
    expect(fs.renameSync).not.toHaveBeenCalled();
    // The unconfirmed temp was cleaned up.
    expect(fs.unlinkSync).toHaveBeenCalledWith(`${FILE}.${process.pid}.tmp`);
  });
});

describe('atomicWriteFileSync mode', () => {
  it('creates the temp and the target with the requested permissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-mode-'));
    const target = path.join(dir, 'store.json');
    const modes = [];
    const spyFs = {
      writeFileSync: (f, d, o) => { modes.push({ file: f, mode: o?.mode }); fs.writeFileSync(f, d, o); },
      renameSync: fs.renameSync,
      unlinkSync: fs.unlinkSync,
      chmodSync: fs.chmodSync,
    };
    atomicWriteFileSync(target, '{"a":1}', { fs: spyFs, mode: 0o600 });
    // The mode must ride on the TEMP write: the rename carries it onto the
    // target, so setting it afterwards would leave a window where the file
    // is world-readable.
    expect(modes[0].mode).toBe(0o600);
    expect(modes[0].file.startsWith(target)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to 0600: bridge state is for its own user only', ({ skip }) => {
    if (process.platform === 'win32') skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-nomode-'));
    const target = path.join(dir, 'store.json');
    atomicWriteFileSync(target, 'hello');
    expect(fs.readFileSync(target, 'utf8')).toBe('hello');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('tightens an existing world-readable target to 0600 on its next save', ({ skip }) => {
    if (process.platform === 'win32') skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-tighten-'));
    const target = path.join(dir, 'store.json');
    fs.writeFileSync(target, 'old', { mode: 0o644 });
    fs.chmodSync(target, 0o644);
    atomicWriteFileSync(target, 'new');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps an explicit wider mode a caller asks for', ({ skip }) => {
    if (process.platform === 'win32') skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-wide-'));
    const target = path.join(dir, 'public.json');
    atomicWriteFileSync(target, '{}', { mode: 0o644 });
    expect(fs.statSync(target).mode & 0o777).toBe(0o644);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('never writes through a symlink planted at the temp name', ({ skip }) => {
    if (process.platform === 'win32') skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-wx-'));
    const target = path.join(dir, 'store.json');
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'untouched');
    fs.symlinkSync(victim, `${target}.${process.pid}.tmp`);
    atomicWriteFileSync(target, 'new');
    // The stale entry was removed and the temp created afresh: the symlink's
    // target is untouched and the store holds the new bytes.
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a stale temp from a crashed run is replaced, not reused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-stale-'));
    const target = path.join(dir, 'store.json');
    fs.writeFileSync(`${target}.${process.pid}.tmp`, 'stale leftovers that are longer');
    atomicWriteFileSync(target, 'fresh');
    expect(fs.readFileSync(target, 'utf8')).toBe('fresh');
    expect(fs.readdirSync(dir)).toEqual(['store.json']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
