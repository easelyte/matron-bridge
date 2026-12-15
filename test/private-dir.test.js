import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDir } from '../lib/private-dir.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'private-dir-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe.skipIf(process.platform === 'win32')('ensurePrivateDir', () => {
  it('creates a missing directory 0700', async () => {
    const dir = path.join(tmp(), 'secrets');
    await ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('tightens an existing, looser directory to 0700', async () => {
    const dir = path.join(tmp(), 'secrets');
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    await ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('refuses a symlink in its place and leaves the target alone', async () => {
    const root = tmp();
    const target = path.join(root, 'elsewhere');
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o755);
    const dir = path.join(root, 'secrets');
    fs.symlinkSync(target, dir);
    await expect(ensurePrivateDir(dir)).rejects.toThrow(/not a directory/);
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
  });
});
