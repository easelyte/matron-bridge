import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkStart, createStartCheck } from '../lib/people-chat-session-claude.js';

const stub = fileURLToPath(new URL('./helpers/stub-chat-claude.mjs', import.meta.url));
const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-check-test-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function install(version, check = 'pass') {
  fs.writeFileSync(path.join(dir, 'check-mode'), JSON.stringify({ version, check }));
  const cli = path.join(dir, 'claude');
  fs.rmSync(cli, { force: true });
  fs.writeFileSync(cli, `#!${process.execPath}\nimport(${JSON.stringify(stub)}).then(s => s.runChatClaude(${JSON.stringify(dir)}));\n`, { mode: 0o755 });
  return cli;
}
const checks = () => { try { return fs.readFileSync(path.join(dir, 'checks'), 'utf8').trim().split('\n'); } catch { return []; } };
const startCheck = (options = {}) => createStartCheck({
  file: path.join(dir, 'state', 'check.json'), home: dir, cli: path.join(dir, 'claude'), log: { warn: vi.fn() }, onChange: vi.fn(), ...options,
});

describe('the check before a people chat session starts', () => {
  it.each([
    ['pass', null],
    ['planted', 'Claude read instructions from the chat’s folder'],
    ['hook', 'Claude read instructions from the chat’s folder'],
    ['no-skills', 'Claude did not load your own skills'],
    ['error', 'Claude did not finish the check'],
  ])('reads what the CLI really does: %s', async (mode, problem) => {
    const cli = install('2.0.0', mode);
    expect(await checkStart({ cli, tempDir: dir })).toBe(problem);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('matron-chat-check-'))).toEqual([]);
  });

  it('fails when the CLI hangs or is missing', async () => {
    expect(await checkStart({ cli: install('2.0.0', 'hang'), tempDir: dir, timeoutMs: 500 })).toBe('Claude did not finish the check');
    expect(await checkStart({ cli: path.join(dir, 'none'), tempDir: dir })).toBe('Claude did not start');
  });

  it('is remembered for this version, and made again for another one', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    install('2.0.0');
    const onChange = vi.fn();
    const first = startCheck({ onChange });
    expect(first.passed()).toBe(false);
    expect(await Promise.all([first.ensure(), first.ensure()])).toEqual([null, null]);
    expect(first.passed()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    // Another process of the bridge reuses it.
    const second = startCheck({ onChange });
    expect(second.passed()).toBe(true);
    expect(await second.ensure()).toBe(null);
    expect(checks()).toEqual(['2.0.0']);
    // The same version, installed again: no new run.
    install('2.0.0');
    expect(second.passed()).toBe(false);
    expect(await second.ensure()).toBe(null);
    expect(checks()).toEqual(['2.0.0']);
    // Another version is another check, and a failed one takes the offer back.
    onChange.mockClear();
    install('2.0.1', 'planted');
    expect(second.passed()).toBe(false);
    expect(await second.ensure()).toBe('Claude read instructions from the chat’s folder');
    expect(second.passed()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(startCheck().passed()).toBe(false);
    // A good version puts it back.
    install('2.0.2');
    expect(await second.ensure()).toBe(null);
    expect(second.passed()).toBe(true);
    expect(checks()).toEqual(['2.0.0', '2.0.1', '2.0.2']);
  });

  it('never passes for a home folder inside a Git repository, or without a CLI', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    expect(await startCheck().ensure()).toBe('Claude was not found');
    install('2.0.0');
    fs.mkdirSync(path.join(dir, '.git'));
    expect(await startCheck().ensure()).toBe('your home folder is inside a Git repository');
    expect(checks()).toEqual([]);
  });

  it.skipIf(!hasClaude)('passes for the installed CLI', async () => {
    expect(await checkStart()).toBe(null);
  }, 60_000);
});
