import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildMcpServers, mcpExtrasCatalogue } from '../lib/mcp-config.js';
import { resolveWindowsCommand, windowsSpawnPlan } from '../lib/win-command.js';
import { codexMcpConfig, codexMcpPlan } from '../lib/codex-mcp.js';
import {
  createMcpSecretStore, isValidSecretName, referencedSecretNames, skippedExtraNotice, validateMcpExtras,
} from '../lib/mcp-secrets.js';

const EXEC = fileURLToPath(new URL('../bin/mcp-secret-exec.js', import.meta.url));
// The only value any test handles; not a real credential.
const DUMMY = 'dummy-token-value-123';

const CONFIG = Object.freeze({
  mcpServers: { 'ask-user': { command: 'node', args: ['./ask-user.js'] } },
  mcpExtras: {
    ci: {
      _meta: { description: 'CI helper', ram: 90, needsSecret: true },
      ci: { command: 'node', args: ['/srv/ci/server.js'], env: { CI_TOKEN: { secret: 'ci-token' }, REGION: 'eu' } },
    },
    remote: {
      docs: { type: 'http', url: 'https://mcp.example.test/mcp', bearerToken: { secret: 'docs-token' } },
      open: { type: 'http', url: 'https://mcp.example.test/open' },
    },
    plain: { tool: { command: 'node', args: ['./tool.js'] } },
  },
});

const storeWith = (...names) => ({ has: (n) => names.includes(n), fileFor: (n) => `/store/${n}` });

describe('secret refs in extras', () => {
  it('stdio: starts through the wrapper with file paths, and no value or ref object reaches the config', () => {
    const { config, extras, skipped } = buildMcpServers({ baseConfig: CONFIG, extras: ['ci'], secrets: storeWith('ci-token'), askUserBaseDir: '/b' });
    expect(extras).toEqual(['ci']);
    expect(skipped).toEqual([]);
    const ci = config.mcpServers.ci;
    expect(ci.command).toBe('node');
    expect(ci.args).toEqual([expect.stringMatching(/bin[\\/]mcp-secret-exec\.js$/), '--env', 'CI_TOKEN=/store/ci-token', '--', 'node', '/srv/ci/server.js']);
    expect(ci.env).toEqual({ REGION: 'eu' });
    expect(JSON.stringify(config)).not.toContain('"secret"');
  });

  it('a missing secret skips the whole extra and reports it, without dropping the others', () => {
    const { config, extras, skipped } = buildMcpServers({ baseConfig: CONFIG, extras: ['ci', 'plain'], secrets: storeWith(), askUserBaseDir: '/b' });
    expect(extras).toEqual(['plain']);
    expect(skipped).toEqual([{ extra: 'ci', missing: ['ci-token'] }]);
    expect(Object.keys(config.mcpServers).sort()).toEqual(['ask-user', 'tool']);
  });

  it('with no secret store at all, an extra that names a secret is skipped', () => {
    const { skipped } = buildMcpServers({ baseConfig: CONFIG, extras: ['ci'] });
    expect(skipped).toEqual([{ extra: 'ci', missing: ['ci-token'] }]);
  });

  it('an HTTP server with a secret ref is dropped, never given a token; its secret is not asked for', () => {
    const { config, extras, skipped } = buildMcpServers({ baseConfig: CONFIG, extras: ['remote'], secrets: storeWith() });
    expect(extras).toEqual(['remote']);
    expect(skipped).toEqual([]);
    expect(Object.keys(config.mcpServers)).toEqual(['ask-user', 'open']);
    const text = JSON.stringify(config);
    expect(text).not.toContain('docs-token');
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('MATRON_MCP_SECRET');
  });

  it('a ref outside an extra is dropped, not passed on as an object', () => {
    const cfg = { mcpServers: { 'ask-user': CONFIG.mcpServers['ask-user'], bad: { command: 'x', env: { T: { secret: 'a' } } } }, mcpExtras: {} };
    expect(Object.keys(buildMcpServers({ baseConfig: cfg, secrets: storeWith('a') }).config.mcpServers)).toEqual(['ask-user']);
  });
});

describe('unchanged by default', () => {
  const NO_REFS = { mcpServers: CONFIG.mcpServers, mcpExtras: { plain: CONFIG.mcpExtras.plain } };
  it('a config without refs or metadata builds exactly what it did', () => {
    const { config, extras, skipped } = buildMcpServers({ baseConfig: NO_REFS, extras: ['plain'], askUserBaseDir: '/b' });
    expect(config).toEqual({ mcpServers: { 'ask-user': { command: 'node', args: ['/b/ask-user.js'] }, tool: { command: 'node', args: ['./tool.js'] } } });
    expect(extras).toEqual(['plain']);
    expect(skipped).toEqual([]);
  });
  it('a store passed with nothing to resolve changes nothing', () => {
    const a = buildMcpServers({ baseConfig: NO_REFS, extras: ['plain'], askUserBaseDir: '/b' });
    const b = buildMcpServers({ baseConfig: NO_REFS, extras: ['plain'], askUserBaseDir: '/b', secrets: storeWith() });
    expect(b.config).toEqual(a.config);
  });
});

describe('Codex', () => {
  const opts = { baseConfig: CONFIG, bridgeDir: '/bridge', roomId: 'r', apiPort: 9802, nodePath: '/node/bin/node' };
  it('stdio: same wrapper, run with the node binary, file paths only', () => {
    const { mcp_servers } = codexMcpConfig({ ...opts, extras: ['ci'], secrets: storeWith('ci-token') });
    expect(mcp_servers.ci.command).toBe('/node/bin/node');
    expect(mcp_servers.ci.args).toContain('CI_TOKEN=/store/ci-token');
    expect(mcp_servers.ci.env).toEqual({ REGION: 'eu' });
    expect(JSON.stringify(mcp_servers)).not.toContain('"secret"');
  });
  it('an HTTP server with a secret ref is dropped, with no bearer env var', () => {
    const plan = codexMcpPlan({ ...opts, extras: ['remote'], secrets: storeWith('docs-token') });
    expect(Object.keys(plan.config.mcp_servers).sort()).toEqual(['ask-user', 'open']);
    expect(JSON.stringify(plan)).not.toMatch(/bearer|docs-token/i);
  });
  it('a missing secret skips the extra', () => {
    const plan = codexMcpPlan({ ...opts, extras: ['ci', 'plain'], secrets: storeWith() });
    expect(plan.skipped).toEqual([{ extra: 'ci', missing: ['ci-token'] }]);
    expect(Object.keys(plan.config.mcp_servers).sort()).toEqual(['ask-user', 'tool']);
  });
  it('default output is the same shape as before', () => {
    const r = codexMcpConfig({ ...opts, extras: ['plain'] });
    expect(Object.keys(r)).toEqual(['mcp_servers']);
  });
});

describe('catalogue metadata', () => {
  it('_meta is not a server, and is exposed with needsSecret derived from refs', () => {
    expect(Object.keys(buildMcpServers({ baseConfig: CONFIG, extras: ['ci'], secrets: storeWith('ci-token') }).config.mcpServers)).not.toContain('_meta');
    expect(mcpExtrasCatalogue(CONFIG)).toEqual([
      { name: 'ci', description: 'CI helper', ram: 90, needsSecret: true },
      { name: 'remote', description: null, ram: null, needsSecret: true },
      { name: 'plain', description: null, ram: null, needsSecret: false },
    ]);
  });
  it('validates metadata and refs', () => {
    const bad = { mcpServers: {}, mcpExtras: {
      a: { _meta: { description: 3, ram: -1, needsSecret: 'yes' } },
      b: { s: { url: 'u', bearerToken: { secret: 'x' } } },
      c: { s: { command: 'x', env: { T: { secret: 'Bad_Name' } } } },
    } };
    expect(validateMcpExtras(bad)).toHaveLength(5);
    expect(validateMcpExtras(bad).join('\n')).toContain('HTTP bearer tokens are not supported');
    // CONFIG's HTTP server with a ref is the one thing it warns about.
    expect(validateMcpExtras(CONFIG)).toHaveLength(1);
  });
  it('lists the names a store_as may take', () => {
    expect(referencedSecretNames(CONFIG)).toEqual(['ci-token']);
  });
});

describe('secret store', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-secrets-')), 'store');
  it('writes a 0600 file in a 0700 directory and reads it back', () => {
    const store = createMcpSecretStore({ dir });
    expect(store.has('ci-token')).toBe(false);
    const p = store.write('ci-token', `${DUMMY}\n`);
    // Windows has no POSIX modes.
    if (process.platform !== 'win32') {
      expect(fs.statSync(p).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(store.has('ci-token')).toBe(true);
    expect(store.read('ci-token')).toBe(DUMMY);
  });
  it('refuses names that could leave the directory', () => {
    const store = createMcpSecretStore({ dir });
    for (const n of ['../x', 'a/b', '', 'A', 'a_b', '.hidden']) {
      expect(isValidSecretName(n)).toBe(false);
      expect(() => store.write(n, 'v')).toThrow();
      expect(store.has(n)).toBe(false);
    }
  });
});

describe('bin/mcp-secret-exec.js', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-exec-'));
  const file = path.join(tmp, 'tok');
  fs.writeFileSync(file, `${DUMMY}\n`, { mode: 0o600 });
  const printEnv = ['-e', 'process.stdout.write(process.env.CI_TOKEN || "unset")'];

  it('hands the value to the server environment only, trailing newline removed', () => {
    const argv = [EXEC, '--env', `CI_TOKEN=${file}`, '--', 'node', ...printEnv];
    expect(argv.join(' ')).not.toContain(DUMMY);
    const r = spawnSync(process.execPath, argv, { encoding: 'utf-8' });
    expect(r.stdout).toBe(DUMMY);
    expect(r.status).toBe(0);
  });
  it('does not start the server with a blank secret', () => {
    const blank = path.join(tmp, 'blank');
    fs.writeFileSync(blank, ' \n', { mode: 0o600 });
    const r = spawnSync(process.execPath, [EXEC, '--env', `CI_TOKEN=${blank}`, '--', 'node', ...printEnv], { encoding: 'utf-8' });
    expect(r.status).toBe(3);
  });
  it('does not start the server with a missing, empty or invalid secret', () => {
    const r = spawnSync(process.execPath, [EXEC, '--env', `CI_TOKEN=${path.join(tmp, 'none')}`, '--', 'node', ...printEnv], { encoding: 'utf-8' });
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain(DUMMY);
  });
});

describe('launcher unwrapping still happens for a server with secrets', () => {
  const cfg = { mcpServers: {}, mcpExtras: { browser: { b: {
    command: './hooks/xvfb-wrap.sh', args: ['node', './x.js'], env: { T: { secret: 'ci-token' } },
  } } } };
  it.each(['darwin', 'win32'])('%s: the wrapped command is the real one, not the Xvfb launcher', (platform) => {
    const { config } = buildMcpServers({ baseConfig: cfg, extras: ['browser'], secrets: storeWith('ci-token'), askUserBaseDir: '/b', platform });
    const { command, args } = config.mcpServers.b;
    expect(command).toBe('node');
    expect(args.slice(args.indexOf('--') + 1)).toEqual(['node', './x.js']);
    expect(JSON.stringify(config)).not.toContain('xvfb');
  });
  it('linux keeps the launcher, wrapped by the secret reader', () => {
    const { config } = buildMcpServers({ baseConfig: cfg, extras: ['browser'], secrets: storeWith('ci-token'), askUserBaseDir: '/b', platform: 'linux' });
    const { args } = config.mcpServers.b;
    expect(args.slice(args.indexOf('--') + 1)).toEqual(['/b/hooks/xvfb-wrap.sh', 'node', './x.js']);
  });
});

describe('invalid secret names', () => {
  const cfg = { mcpServers: {}, mcpExtras: { x: { s: { command: 'node', env: { T: { secret: 'Bad_Name' } } } } } };
  it('the skip entry and notice say to fix the config', () => {
    const { skipped } = buildMcpServers({ baseConfig: cfg, extras: ['x'], secrets: storeWith() });
    expect(skipped).toEqual([{ extra: 'x', missing: ['Bad_Name'], invalid: ['Bad_Name'] }]);
    expect(skippedExtraNotice(skipped[0])).toContain('Fix the config');
  });
  it('a missing but valid name says to request it securely', () => {
    expect(skippedExtraNotice({ extra: 'ci', missing: ['ci-token'] })).toContain('request_secret with store_as');
  });
});

describe('secret store hardening', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-secrets-h-'));
  it('a blank file counts as missing', () => {
    const store = createMcpSecretStore({ dir: path.join(base, 'a') });
    store.write('ci-token', ' \n\t');
    expect(store.has('ci-token')).toBe(false);
    store.write('ci-token', DUMMY);
    expect(store.has('ci-token')).toBe(true);
  });
  it.skipIf(process.platform === 'win32')('tightens an existing directory to 0700 and leaves no temp file', () => {
    const dir = path.join(base, 'b');
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    createMcpSecretStore({ dir }).write('ci-token', DUMMY);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual(['ci-token']);
  });
  it('creates the temp file exclusively', () => {
    const calls = [];
    const fake = {
      mkdirSync: () => {}, chmodSync: () => {}, renameSync: () => {}, unlinkSync: () => {},
      writeFileSync: (p, v, o) => calls.push(o),
    };
    createMcpSecretStore({ dir: '/x', fsImpl: fake }).write('ci-token', DUMMY);
    expect(calls).toEqual([{ flag: 'wx', mode: 0o600 }]);
  });
});

describe('Windows command resolution', () => {
  const env = { PATH: 'C:\\node;C:\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const has = (...files) => (p) => files.includes(p);
  it('finds npx.cmd through PATHEXT and runs it through cmd.exe', () => {
    const plan = windowsSpawnPlan('npx', ['-y', '@scope/pkg', 'a b'], { env, platform: 'win32', exists: has('C:\\node\\npx.CMD'), comspec: 'cmd.exe' });
    expect(plan.file).toBe('cmd.exe');
    expect(plan.args).toEqual(['/d', '/v:off', '/s', '/c', '"C:\\node\\npx.CMD -y @scope/pkg "a b""']);
    expect(plan.options).toEqual({ windowsVerbatimArguments: true });
  });
  it('turns delayed expansion off so a ! in an argument is not expanded', () => {
    const plan = windowsSpawnPlan('npx', ['hello!world'], { env, platform: 'win32', exists: has('C:\\node\\npx.CMD'), comspec: 'cmd.exe' });
    expect(plan.args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
    expect(plan.args[4]).toContain('hello!world');
  });
  it('an .exe is started directly', () => {
    const plan = windowsSpawnPlan('git', ['status'], { env, platform: 'win32', exists: has('C:\\bin\\git.EXE') });
    expect(plan).toEqual({ file: 'C:\\bin\\git.EXE', args: ['status'], options: {} });
  });
  it('refuses an argument that needs quoting and ends in a backslash, but not one that does not', () => {
    const exists = has('C:\\node\\npx.CMD');
    const refused = windowsSpawnPlan('npx', ['C:\\My Projects\\'], { env, platform: 'win32', exists });
    expect(refused.error).toMatch(/ends in a backslash/);
    const fine = windowsSpawnPlan('npx', ['C:\\Projects\\', 'C:\\My Projects\\x'], { env, platform: 'win32', exists });
    expect(fine.error).toBeUndefined();
  });
  it('refuses a .cmd argument it cannot quote safely', () => {
    const plan = windowsSpawnPlan('npx', ['%PATH%'], { env, platform: 'win32', exists: has('C:\\node\\npx.CMD') });
    expect(plan.error).toMatch(/cannot start npx/);
  });
  it('is a pass-through on other platforms', () => {
    expect(windowsSpawnPlan('npx', ['-y'], { platform: 'linux' })).toEqual({ file: 'npx', args: ['-y'], options: {} });
  });
  it('resolves nothing it cannot find', () => {
    expect(resolveWindowsCommand('nope', { env, exists: () => false })).toBeNull();
  });
});

describe('status does not show an extra that was left out', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf-8');
  it('all three spawns record the skipped extras and the status header filters them', () => {
    expect(src.match(/skippedMcpExtras: \w+\.skipped\.map/g)).toHaveLength(3);
    expect(src).toContain('!session.skippedMcpExtras?.includes(extra)');
    // The start and later messages list what the session got, not what was requested.
    expect(src).toContain('.filter((e) => !session.skippedMcpExtras?.includes(e))');
    expect(src).toContain('.filter((e) => !restarted.skippedMcpExtras?.includes(e))');
  });
});
