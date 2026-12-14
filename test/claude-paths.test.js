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

  it('is false with no claude on PATH', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-paths-'));
    try {
      expect(detectClaudeBinary({ env: { PATH: dir }, platform: process.platform })).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps reads on with an empty or unset PATH, which the child resolves itself', () => {
    const none = () => false;
    expect(detectClaudeBinary({ env: { PATH: '' }, platform: 'linux', exists: none })).toBe(true);
    expect(detectClaudeBinary({ env: {}, platform: 'linux', exists: none })).toBe(true);
    expect(detectClaudeBinary({ env: { PATH: '' }, platform: 'win32', exists: none })).toBe(true);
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

  it('looks for the suffixes a no-shell Windows spawn resolves, not PATHEXT shims', () => {
    const seen = [];
    const exists = (p) => { seen.push(p); return false; };
    expect(detectClaudeBinary({ env: { PATH: 'C:\\bin', PATHEXT: '.CMD;.BAT' }, platform: 'win32', exists })).toBe(false);
    expect(seen).toEqual(['C:\\bin\\claude.com', 'C:\\bin\\claude.exe']);
    expect(detectClaudeBinary({ env: { PATH: 'C:\\bin', PATHEXT: '.CMD;.BAT' }, platform: 'win32', exists: (p) => p.endsWith('claude.exe') })).toBe(true);
  });

  it('strips quotes around Windows PATH directories', () => {
    const exists = (p) => p === 'C:\\Tools\\Claude\\claude.exe';
    expect(detectClaudeBinary({ env: { PATH: '"C:\\Tools\\Claude";C:\\other' }, platform: 'win32', exists })).toBe(true);
  });

  it('keeps reads on when a relative or empty PATH entry could hold claude', () => {
    const none = () => false;
    expect(detectClaudeBinary({ env: { PATH: './bin:/usr/bin' }, platform: 'linux', exists: none })).toBe(true);
    expect(detectClaudeBinary({ env: { PATH: '/usr/bin::/bin' }, platform: 'linux', exists: none })).toBe(true);
    expect(detectClaudeBinary({ env: { PATH: '.\\bin;C:\\bin' }, platform: 'win32', exists: none })).toBe(true);
    expect(detectClaudeBinary({ env: { PATH: '/usr/bin:/bin' }, platform: 'linux', exists: none })).toBe(false);
  });
});

describe('createClaudeAvailability', () => {
  it('checks again after a miss, so a later install is picked up', () => {
    const detect = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    const available = createClaudeAvailability({ detect });
    expect(available()).toBe(false);
    expect(available()).toBe(false);
    expect(available()).toBe(true);
    expect(available()).toBe(true);
    expect(detect).toHaveBeenCalledTimes(3);
  });

  it('keeps a found claude without checking again', () => {
    const detect = vi.fn(() => true);
    const available = createClaudeAvailability({ detect });
    expect(available()).toBe(true);
    expect(available()).toBe(true);
    expect(detect).toHaveBeenCalledTimes(1);
  });
});
