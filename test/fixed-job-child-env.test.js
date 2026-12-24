// Small fixed-job children (git, du, caffeinate, taskkill, vm_stat) run no
// agent code, but they still must not inherit the journal credential or the
// bridge-only secrets: anything they start in turn (a git hook, a credential
// helper) would get them too. Each spawn passes the scoped env
// (lib/journal-cred-scope.js stripJournalCreds).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawnSync: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 1, stdout: '', error: null };
    },
    execFile: (cmd, args, opts, cb) => {
      calls.push({ cmd, args, opts });
      (typeof opts === 'function' ? opts : cb)(new Error('stubbed'), '');
    },
  };
});

const { buildPermissionSnapshot } = await import('../lib/permission-eval.js');
const { createRepoNameLookup } = await import('../lib/repo-name.js');
const { duMeasure } = await import('../lib/worktree-size.js');
const { createPowerHold } = await import('../lib/power-hold.js');
const { killProcessTree } = await import('../lib/process-kill.js');

const SECRETS = {
  JOURNAL_TOKEN: 'boot-token', JOURNAL_TOKEN_FILE: '/etc/matron/agent-token',
  HMAC_SECRET: 'boot-secret', MATRON_WAKE_TOKEN: 'wake-secret',
  OPENAI_API_KEY: 'sk-boot', GEMINI_API_KEY: 'gemini-boot',
};
let saved;
beforeEach(() => {
  calls.length = 0;
  saved = Object.fromEntries(Object.keys(SECRETS).map(k => [k, process.env[k]]));
  Object.assign(process.env, SECRETS);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

function expectScoped(opts) {
  expect(opts?.env).toBeTypeOf('object');
  for (const key of Object.keys(SECRETS)) expect(key in opts.env, key).toBe(false);
  expect(opts.env.PATH).toBe(process.env.PATH);
}

describe('fixed-job child spawns', () => {
  it('permission snapshot: git rev-parse runs without the secrets', () => {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-eval-'));
    try {
      buildPermissionSnapshot({ workdir });
      const git = calls.find(c => c.cmd === 'git');
      expect(git.args).toContain('rev-parse');
      expectScoped(git.opts);
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });

  it('repo name lookup: git runs without the secrets', () => {
    createRepoNameLookup().nameFor('/tmp/some-repo');
    const gits = calls.filter(c => c.cmd === 'git');
    expect(gits.length).toBeGreaterThan(0);
    for (const g of gits) expectScoped(g.opts);
  });

  it.skipIf(process.platform === 'win32')('worktree size: du runs without the secrets', async () => {
    await duMeasure('/tmp');
    const du = calls.find(c => c.cmd === 'du');
    expectScoped(du.opts);
  });

  it('power hold: caffeinate runs without the secrets', () => {
    const seen = [];
    const fake = (cmd, args, opts) => {
      seen.push({ cmd, opts });
      return { on() {}, unref() {}, kill() {} };
    };
    createPowerHold({ spawn: fake, pid: 123 }).set(['-i']);
    expect(seen).toHaveLength(1);
    expectScoped(seen[0].opts);
  });

  it('process kill on Windows: taskkill runs without the secrets', async () => {
    const seen = [];
    const exec = (cmd, args, opts, cb) => { seen.push({ cmd, opts }); cb(null); };
    await killProcessTree(4242, 'SIGTERM', { platform: 'win32', exec, kill: () => {} });
    expect(seen[0].cmd).toBe('taskkill');
    expectScoped(seen[0].opts);
  });

  it('box status: vm_stat on macOS runs with the scoped env (source check)', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('../lib/session-status.js', import.meta.url)), 'utf8');
    expect(src).toMatch(/execFile\('vm_stat', \{ timeout: 5000, env: stripJournalCreds\(\) \}/);
  });
});
