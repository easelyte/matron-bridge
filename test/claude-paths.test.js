import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeAvailability, detectClaudeBinary } from '../lib/claude-paths.js';

describe('detectClaudeBinary', () => {
  it('finds an executable claude on PATH', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-paths-'));
    try {
      const bin = path.join(dir, 'claude');
      writeFileSync(bin, '#!/bin/sh\n');
      chmodSync(bin, 0o755);
      expect(detectClaudeBinary({ env: { PATH: `/nonexistent${path.delimiter}${dir}` }, platform: 'linux' })).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('is false with no claude on PATH or an empty PATH', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-paths-'));
    try {
      expect(detectClaudeBinary({ env: { PATH: dir }, platform: 'linux' })).toBe(false);
      expect(detectClaudeBinary({ env: {}, platform: 'linux' })).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('ignores a non-executable file named claude (posix)', () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-paths-'));
    try {
      writeFileSync(path.join(dir, 'claude'), 'x');
      chmodSync(path.join(dir, 'claude'), 0o644);
      expect(detectClaudeBinary({ env: { PATH: dir }, platform: 'linux' })).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('tries PATHEXT suffixes on Windows', () => {
    const seen = [];
    const exists = (p) => { seen.push(p); return p.endsWith('claude.CMD'); };
    expect(detectClaudeBinary({ env: { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' }, platform: 'win32', exists })).toBe(true);
    expect(seen.length).toBeGreaterThan(1);
  });
});

describe('createClaudeAvailability', () => {
  it('resolves once and reuses the answer', () => {
    const detect = vi.fn(() => false);
    const available = createClaudeAvailability({ detect });
    expect(available()).toBe(false);
    expect(available()).toBe(false);
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it('keeps behaviour for a box that has claude', () => {
    const detect = vi.fn(() => true);
    const available = createClaudeAvailability({ detect });
    expect(available()).toBe(true);
    expect(available()).toBe(true);
    expect(detect).toHaveBeenCalledTimes(1);
  });
});
