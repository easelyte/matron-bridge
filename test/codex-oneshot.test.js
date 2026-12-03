import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexOneShot, parseTimeout } from '../lib/codex-oneshot.js';

const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 3_000;
const NO_TOOLS_ARGS = [
  '-c',
  'web_search="disabled"',
  '--disable', 'shell_tool',
  '--disable', 'unified_exec',
  '--disable', 'view_image',
  '--disable', 'code_mode_host',
  '--disable', 'apps',
  '--disable', 'browser_use',
  '--disable', 'browser_use_external',
  '--disable', 'computer_use',
];

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = vi.fn();
  child.kill = vi.fn();
  return child;
}

function agentMessage(text) {
  return `${JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text },
  })}\n`;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('codexOneShot', () => {
  it('returns the completed agent message on a clean exit', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('summarize this', { spawnImpl });

    child.stdout.emit('data', agentMessage('TITLE: A useful title'));
    child.emit('close', 0, null);

    await expect(resultPromise).resolves.toMatchObject({
      text: 'TITLE: A useful title',
      reason: null,
      exitCode: 0,
      signal: null,
    });
    expect(child.stdin.end).toHaveBeenCalledWith('summarize this');
  });

  it('uses the last completed agent message', async () => {
    const child = fakeChild();
    const resultPromise = codexOneShot('prompt', { spawnImpl: () => child });

    child.stdout.emit('data', agentMessage('first'));
    child.stdout.emit('data', agentMessage('last'));
    child.emit('close', 0, null);

    await expect(resultPromise).resolves.toMatchObject({ text: 'last', reason: null });
  });

  it('reports a nonzero exit', async () => {
    const child = fakeChild();
    const resultPromise = codexOneShot('prompt', { spawnImpl: () => child });

    child.stderr.emit('data', `${'discarded-'.repeat(60)}useful diagnostic`);
    child.emit('close', 1, null);

    await expect(resultPromise).resolves.toMatchObject({
      text: null,
      reason: 'nonzero-exit',
      exitCode: 1,
      stderrTail: expect.stringMatching(/useful diagnostic$/),
    });
    const result = await resultPromise;
    expect(result.stderrTail).toHaveLength(500);
  });

  it('reports no output when no agent message completed', async () => {
    const child = fakeChild();
    const resultPromise = codexOneShot('prompt', { spawnImpl: () => child });

    child.stdout.emit('data', '{"type":"thread.started"}\nnot-json\n');
    child.emit('close', 0, null);

    await expect(resultPromise).resolves.toMatchObject({
      text: null,
      reason: 'no-output',
      exitCode: 0,
    });
  });

  it('escalates a timeout from SIGTERM to SIGKILL and resolves once', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    child.pid = 12_345;
    const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const resultPromise = codexOneShot('prompt', {
      spawnImpl: () => child,
      timeoutMs: 1_000,
    });
    const resolved = vi.fn();
    void resultPromise.then(resolved);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(processKill).toHaveBeenNthCalledWith(1, -12_345, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
    expect(resolved).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(processKill).toHaveBeenNthCalledWith(2, -12_345, 'SIGKILL');
    await expect(resultPromise).resolves.toMatchObject({ text: null, reason: 'timeout' });
    expect(resolved).toHaveBeenCalledTimes(1);

    child.emit('close', null, 'SIGKILL');
    await Promise.resolve();
    expect(resolved).toHaveBeenCalledTimes(1);
  });

  it('reports an stdin error and terminates the child (no leak)', async () => {
    const child = fakeChild();
    const resultPromise = codexOneShot('prompt', { spawnImpl: () => child });

    child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));

    await expect(resultPromise).resolves.toMatchObject({ text: null, reason: 'stdin-error' });
    // A stdin EPIPE can leave the child alive; it must be SIGTERM'd rather than
    // resolved-and-leaked (Phase-1/2 review Major 1).
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', null, 'SIGTERM');
  });

  it('handles an asynchronous child ENOENT error without throwing', async () => {
    const child = fakeChild();
    const resultPromise = codexOneShot('prompt', { spawnImpl: () => child });

    expect(() => child.emit(
      'error',
      Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }),
    )).not.toThrow();
    await expect(resultPromise).resolves.toMatchObject({ text: null, reason: 'spawn-error' });
    child.emit('close', null, null);
  });

  it('handles a synchronous spawn failure', async () => {
    const spawnImpl = vi.fn(() => {
      throw new Error('spawn failed synchronously');
    });

    await expect(codexOneShot('prompt', { spawnImpl })).resolves.toMatchObject({
      text: null,
      reason: 'spawn-error',
    });
  });

  it('kills the child and rejects an oversized stdout chunk without accumulating it', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const resultPromise = codexOneShot('prompt', { spawnImpl: () => child });
    const oversizedChunk = Buffer.alloc(MAX_OUTPUT_BYTES + 1, 'x');

    child.stdout.emit('data', oversizedChunk);
    child.stdout.emit('data', agentMessage('must not replace the overflow result'));

    await expect(resultPromise).resolves.toMatchObject({
      text: null,
      reason: 'output-overflow',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null, 'SIGKILL');
  });

  it('passes the security argv and includes a model only when configured', async () => {
    vi.stubEnv('SUMMARY_CODEX_MODEL', 'gpt-summary');
    const modeledChild = fakeChild();
    const modeledSpawn = vi.fn(() => modeledChild);
    const modeledResult = codexOneShot('prompt', { spawnImpl: modeledSpawn });
    modeledChild.emit('close', 0, null);
    await modeledResult;

    const modeledArgs = modeledSpawn.mock.calls[0][1];
    expect(modeledArgs).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      '-c',
      'approval_policy="never"',
      ...NO_TOOLS_ARGS,
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '-m',
      'gpt-summary',
      '-',
    ]);

    vi.stubEnv('SUMMARY_CODEX_MODEL', '');
    const defaultChild = fakeChild();
    const defaultSpawn = vi.fn(() => defaultChild);
    const defaultResult = codexOneShot('prompt', { spawnImpl: defaultSpawn });
    defaultChild.emit('close', 0, null);
    await defaultResult;

    expect(defaultSpawn.mock.calls[0][1]).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      '-c',
      'approval_policy="never"',
      ...NO_TOOLS_ARGS,
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '-',
    ]);
  });

  it('passes only the auth-related environment and excludes bridge secrets', async () => {
    vi.stubEnv('PATH', '/test/bin');
    vi.stubEnv('HOME', '/test/home');
    vi.stubEnv('CODEX_HOME', '/test/codex-home');
    vi.stubEnv('HMAC_SECRET', 'SENTINEL');
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('prompt', { spawnImpl });

    child.emit('close', 0, null);
    await resultPromise;

    const options = spawnImpl.mock.calls[0][2];
    expect(options.env).toEqual({
      PATH: '/test/bin',
      HOME: options.cwd,
      CODEX_HOME: '/test/codex-home',
    });
    expect(options.env).not.toHaveProperty('HMAC_SECRET');
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(options.detached).toBe(true);
  });

  it('turns off every tool that could read local files or reach the network', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('prompt', { spawnImpl });
    child.emit('close', 0, null);
    await resultPromise;

    const args = spawnImpl.mock.calls[0][1];
    for (const feature of ['shell_tool', 'unified_exec', 'view_image', 'code_mode_host']) {
      const at = args.indexOf(feature);
      expect(at, feature).toBeGreaterThan(0);
      expect(args[at - 1]).toBe('--disable');
    }
    expect(args).toContain('web_search="disabled"');
    expect(args).toContain('--ignore-rules');
  });

  it('points HOME at a private empty dir and keeps Codex auth reachable', async () => {
    vi.stubEnv('HOME', '/test/home');
    vi.stubEnv('CODEX_HOME', '');
    delete process.env.CODEX_HOME;
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('prompt', { cwd: os.tmpdir(), spawnImpl });

    const { env } = spawnImpl.mock.calls[0][2];
    expect(env.HOME).not.toBe('/test/home');
    expect(path.basename(env.HOME).startsWith('codex-summary-')).toBe(true);
    expect(fs.readdirSync(env.HOME)).toEqual([]);
    expect(env.CODEX_HOME).toBe('/test/home/.codex');

    child.emit('close', 0, null);
    await resultPromise;
    await vi.waitFor(() => expect(fs.existsSync(env.HOME)).toBe(false));
  });

  it.each([['unset', undefined], ['empty', '']])(
    'falls back to the OS home for CODEX_HOME when HOME is %s and CODEX_HOME is unset',
    async (_label, homeValue) => {
      if (homeValue === undefined) delete process.env.HOME;
      else vi.stubEnv('HOME', homeValue);
      delete process.env.CODEX_HOME;
      const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeValue === '' ? '' : '/os/home');
      const userInfoSpy = vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: '/os/home' });
      const child = fakeChild();
      const spawnImpl = vi.fn(() => child);
      const resultPromise = codexOneShot('prompt', { cwd: os.tmpdir(), spawnImpl });

      const { env } = spawnImpl.mock.calls[0][2];
      expect(env.CODEX_HOME).toBe(path.join('/os/home', '.codex'));

      child.emit('close', 0, null);
      await resultPromise;
      homedirSpy.mockRestore();
      userInfoSpy.mockRestore();
    },
  );

  it('keeps an explicit CODEX_HOME even when OS home lookup throws', async () => {
    delete process.env.HOME;
    vi.stubEnv('CODEX_HOME', '/explicit/codex');
    const homedirSpy = vi.spyOn(os, 'homedir').mockImplementation(() => { throw new Error('no home'); });
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('prompt', { cwd: os.tmpdir(), spawnImpl });

    expect(spawnImpl.mock.calls[0][2].env.CODEX_HOME).toBe('/explicit/codex');

    child.emit('close', 0, null);
    await resultPromise;
    homedirSpy.mockRestore();
  });

  it('uses and cleans up a fresh private cwd by default', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('prompt', { spawnImpl });
    const spawnedCwd = spawnImpl.mock.calls[0][2].cwd;

    expect(spawnedCwd).not.toBe(os.tmpdir());
    expect(path.basename(spawnedCwd).startsWith('codex-summary-')).toBe(true);
    expect(fs.statSync(spawnedCwd).mode & 0o777).toBe(0o700);

    child.emit('close', 0, null);
    await resultPromise;
    await vi.waitFor(() => expect(fs.existsSync(spawnedCwd)).toBe(false));
  });

  it('honors a caller-supplied cwd without removing it', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const resultPromise = codexOneShot('prompt', { cwd: os.tmpdir(), spawnImpl });

    expect(spawnImpl.mock.calls[0][2].cwd).toBe(os.tmpdir());
    child.emit('close', 0, null);
    await resultPromise;
    expect(fs.existsSync(os.tmpdir())).toBe(true);
  });
});

describe('parseTimeout', () => {
  it.each([
    ['negative', '-1'],
    ['infinite', 'Infinity'],
    ['zero', '0'],
    ['non-numeric', 'abc'],
    ['above maximum', '999999999'],
    ['empty', ''],
    ['unset', undefined],
  ])('uses the default for %s input', (_label, value) => {
    expect(parseTimeout(value)).toBe(DEFAULT_TIMEOUT_MS);
  });

  it('accepts an in-range integer string', () => {
    expect(parseTimeout('1500')).toBe(1_500);
  });
});
