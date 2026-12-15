import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  stripJournalCreds, stripBridgeOnlySecrets,
  JOURNAL_CHILD_STRIPPED_KEYS, BRIDGE_ONLY_SECRET_KEYS, PROVIDER_API_KEYS,
  childEnv, childEnvAllows, setBridgeConfigKeys, CHILD_ENV_PASS_VAR,
} from '../lib/journal-cred-scope.js';
import { buildClaudeSpawnEnv, buildCodexSpawnEnv } from '../lib/spawn-env.js';
import { withCodexAppServer } from '../lib/codex-account.js';
import { runSleepCommand } from '../lib/sleep-command.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const indexSrc = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');

const SECRET_ENV = Object.freeze({
  PATH: '/usr/bin',
  JOURNAL_TOKEN: 'agent-token',
  JOURNAL_TOKEN_FILE: '/etc/matron/agent-token',
  JOURNAL_WS_URL: 'wss://journal.example/ws',
  HMAC_SECRET: 'viewer-signing-key',
  SUMMARY_ANTHROPIC_API_KEY: 'summary-test-key',
  OPENAI_API_KEY: 'sk-summary',
  GEMINI_API_KEY: 'gemini-summary',
  MATRON_BRIDGE_API_PORT: '9812',
});

function withProcessEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

describe('stripBridgeOnlySecrets', () => {
  it('removes HMAC_SECRET and keeps everything else, journal token included', () => {
    const out = stripBridgeOnlySecrets(SECRET_ENV);
    expect('HMAC_SECRET' in out).toBe(false);
    expect(out.JOURNAL_TOKEN).toBe('agent-token');
    expect(out.OPENAI_API_KEY).toBe('sk-summary');
    expect(out.JOURNAL_TOKEN_FILE).toBe('/etc/matron/agent-token');
    expect(out.PATH).toBe('/usr/bin');
  });

  it('returns a copy and never mutates the caller', () => {
    const env = { ...SECRET_ENV };
    const out = stripBridgeOnlySecrets(env);
    expect(out).not.toBe(env);
    expect(env).toEqual(SECRET_ENV);
  });

  it('fails safe on a missing arg and rejects non-objects', () => {
    withProcessEnv({ HMAC_SECRET: 'boot-secret' }, () => {
      expect('HMAC_SECRET' in stripBridgeOnlySecrets()).toBe(false);
      expect(process.env.HMAC_SECRET).toBe('boot-secret');
    });
    expect(stripBridgeOnlySecrets(null)).toEqual({});
    expect(() => stripBridgeOnlySecrets('nope')).toThrow(TypeError);
  });

  it('targets exactly the bridge-only secrets', () => {
    expect(BRIDGE_ONLY_SECRET_KEYS).toEqual(['HMAC_SECRET', 'SUMMARY_ANTHROPIC_API_KEY', 'MATRON_WAKE_TOKEN']);
  });
});

describe('stripJournalCreds', () => {
  it('removes the journal credential and the bridge-only secrets', () => {
    const out = stripJournalCreds(SECRET_ENV);
    expect('JOURNAL_TOKEN' in out).toBe(false);
    expect('JOURNAL_TOKEN_FILE' in out).toBe(false);
    expect('HMAC_SECRET' in out).toBe(false);
    expect('OPENAI_API_KEY' in out).toBe(false);
    expect('GEMINI_API_KEY' in out).toBe(false);
    // Non-credential config a journal-free child may still need survives.
    expect(out.JOURNAL_WS_URL).toBe('wss://journal.example/ws');
    expect(out.MATRON_BRIDGE_API_PORT).toBe('9812');
    expect(out.PATH).toBe('/usr/bin');
  });

  it('returns a copy and never mutates the caller (safe on process.env)', () => {
    const env = { ...SECRET_ENV };
    const out = stripJournalCreds(env);
    expect(out).not.toBe(env);
    expect(env).toEqual(SECRET_ENV);
  });

  it('fails safe: an omitted arg returns a sanitized copy of process.env', () => {
    withProcessEnv({ JOURNAL_TOKEN: 'boot-token', JOURNAL_TOKEN_FILE: '/etc/matron/agent-token', HMAC_SECRET: 'boot-secret' }, () => {
      const out = stripJournalCreds();
      expect('JOURNAL_TOKEN' in out).toBe(false);
      expect('JOURNAL_TOKEN_FILE' in out).toBe(false);
      expect('HMAC_SECRET' in out).toBe(false);
      expect(process.env.JOURNAL_TOKEN).toBe('boot-token');
      expect(process.env.HMAC_SECRET).toBe('boot-secret');
    });
  });

  it('is a no-op on a clean env and rejects invalid non-objects', () => {
    expect(stripJournalCreds({ FOO: '1' })).toEqual({ FOO: '1' });
    expect(stripJournalCreds(null)).toEqual({});
    expect(() => stripJournalCreds('nope')).toThrow(TypeError);
    expect(() => stripJournalCreds(42)).toThrow(TypeError);
  });

  it('targets exactly the two journal credential keys', () => {
    expect(JOURNAL_CHILD_STRIPPED_KEYS).toEqual(['JOURNAL_TOKEN', 'JOURNAL_TOKEN_FILE']);
  });

  it('keeps the provider keys only when asked', () => {
    expect(PROVIDER_API_KEYS).toEqual(['OPENAI_API_KEY', 'GEMINI_API_KEY']);
    const out = stripJournalCreds(SECRET_ENV, { keepProviderKeys: true });
    expect(out.OPENAI_API_KEY).toBe('sk-summary');
    expect(out.GEMINI_API_KEY).toBe('gemini-summary');
    expect('JOURNAL_TOKEN' in out).toBe(false);
    expect('HMAC_SECRET' in out).toBe(false);
  });
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  child.unref = vi.fn();
  return child;
}

describe('journal-free child spawns carry no journal credential or bridge-only secret', () => {
  it('codex account reader: withCodexAppServer', async () => {
    const spawnImpl = vi.fn(() => fakeChild());
    const inputEnv = { ...SECRET_ENV, CODEX_HOME: '/home/user/.codex' };
    void withCodexAppServer(async () => {}, { cwd: '/w', env: inputEnv, spawnImpl, timeoutMs: 50 })
      .catch(() => {});
    await Promise.resolve();

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const passedEnv = spawnImpl.mock.calls[0][2].env;
    expect('JOURNAL_TOKEN' in passedEnv).toBe(false);
    expect('JOURNAL_TOKEN_FILE' in passedEnv).toBe(false);
    expect('HMAC_SECRET' in passedEnv).toBe(false);
    expect(passedEnv.CODEX_HOME).toBe('/home/user/.codex');
    // Codex can authenticate with OPENAI_API_KEY: the account reader keeps it.
    expect(passedEnv.OPENAI_API_KEY).toBe('sk-summary');
    expect(inputEnv.JOURNAL_TOKEN).toBe('agent-token');
  });

  it('sleep command: runSleepCommand', () => {
    withProcessEnv({ JOURNAL_TOKEN: 'boot-token', HMAC_SECRET: 'boot-secret', OPENAI_API_KEY: 'sk-boot' }, () => {
      const spawn = vi.fn(() => fakeChild());
      void runSleepCommand('poweroff', { spawn, setTimer: () => {} }).catch(() => {});
      const passedEnv = spawn.mock.calls[0][2].env;
      expect(passedEnv).toBeTypeOf('object');
      expect('JOURNAL_TOKEN' in passedEnv).toBe(false);
      expect('HMAC_SECRET' in passedEnv).toBe(false);
      expect('OPENAI_API_KEY' in passedEnv).toBe(false);
      expect(passedEnv.PATH).toBe(process.env.PATH);
    });
  });
});

describe('index.js child spawns are scoped', () => {
  // Source-level: index.js is an entrypoint with no exports, so the wiring of
  // its spawn sites can only be checked here. What the builders return is
  // covered behaviorally in spawn-env.test.js.
  it('never hands a child a bare copy of process.env', () => {
    const bare = [...indexSrc.matchAll(/\.\.\.process\.env\b/g)].map(m => indexSrc.slice(Math.max(0, m.index - 40), m.index));
    for (const before of bare) expect(before).toMatch(/stripJournalCreds\(\{\s*$/);
    expect(indexSrc).not.toMatch(/env:\s*process\.env\b/);
  });

  it('passes an explicit env to every direct spawn (none inherits process.env)', () => {
    const sites = [...indexSrc.matchAll(/\b(spawn|execFileSync)\(/g)].map(m => m.index);
    expect(sites.length).toBeGreaterThan(0);
    for (const at of sites) {
      // Walk to the matching close paren and require an env key in between.
      let depth = 0;
      let end = at;
      for (let i = indexSrc.indexOf('(', at); i < indexSrc.length; i++) {
        if (indexSrc[i] === '(') depth++;
        else if (indexSrc[i] === ')' && --depth === 0) { end = i; break; }
      }
      expect(indexSrc.slice(at, end), `spawn at offset ${at}`).toMatch(/\benv:/);
    }
  });

  it('builds the Claude and Codex session envs through lib/spawn-env.js, with the read-proxy header file', () => {
    for (const re of [/const spawnEnv = buildClaudeSpawnEnv\(\{([^}]*)\}\)/, /const interactiveEnv = buildClaudeSpawnEnv\(\{([^}]*)\}\)/]) {
      const m = indexSrc.match(re);
      expect(m).not.toBeNull();
      expect(m[1]).toMatch(/journalProxyHeaderFile: JOURNAL_PROXY_HEADER_FILE/);
    }
    const codex = indexSrc.match(/buildCodexSpawnEnv\(\{([^}]*)\}\)/);
    expect(codex).not.toBeNull();
    expect(codex[1]).toMatch(/appServer: CODEX_APP_SERVER/);
    expect(codex[1]).toMatch(/journalProxyHeaderFile: JOURNAL_PROXY_HEADER_FILE/);
  });

  it('writes the proxy capability to a 0600 header file, never into an env value', () => {
    // writeHeaderFile (lib/header-files.js) writes it owner-only (0600).
    expect(indexSrc).toMatch(/const JOURNAL_PROXY_HEADER_LINE = `X-Matron-Journal-Proxy-Token: \$\{JOURNAL_PROXY_CAP_TOKEN\}`;/);
    expect(indexSrc).toMatch(/writeHeaderFile\(path\.join\(HEADER_RUN_DIR, 'journal-proxy\.header'\), JOURNAL_PROXY_HEADER_LINE\)/);
    expect(indexSrc).not.toMatch(/MATRON_JOURNAL_PROXY_TOKEN/);
  });

  it('scopes the `claude -p /usage` one-shot and the ps read', () => {
    const start = indexSrc.indexOf('function fetchUsageLimitsText(');
    expect(start).toBeGreaterThan(-1);
    expect(indexSrc.slice(start, start + 2000)).toMatch(/env: stripJournalCreds\(\{ \.\.\.process\.env, CLAUDECODE: '' \}\)/);
    expect(indexSrc).toMatch(/execFileSync\(file, ptArgs, [^\n]*env: stripJournalCreds\(\)/);
  });
});

// --- bridge configuration from .env reaches children only by allowlist -------

// A bridge environment as it looks at runtime: the user's own environment
// (USER_ENV) with the bridge's .env (DOTENV) laid over it.
const USER_ENV = Object.freeze({
  PATH: '/usr/bin', HOME: '/home/alice', LANG: 'C.UTF-8',
  AWS_PROFILE: 'dev', MY_TOOL_TOKEN: 'user-own-token', GH_TOKEN: 'gh-user',
});
const DOTENV = Object.freeze({
  JOURNAL_WS_URL: 'wss://journal.example/ws', JOURNAL_TOKEN: 'agent-token',
  HMAC_SECRET: 'viewer-signing-key', MATRON_WAKE_TOKEN: 'wake-secret',
  MATRON_APPROVAL_KEYS_FILE: '/etc/matron/keys.json', VIEWER_BASE_URL: 'https://viewer.example',
  JOURNAL_CONTROL_CONVO_ID: 'c-1', SOME_PLUGIN_SECRET: 'plugin-secret', DEBUG: '1',
  ANTHROPIC_BASE_URL: 'https://proxy.example', CLAUDE_CODE_USE_BEDROCK: '1', CODEX_HOME: '/srv/codex',
  MCP_TOOL_TIMEOUT: '60000', ENABLE_TOOL_SEARCH: 'false', OPENAI_API_KEY: 'sk-summary',
  PERMISSION_PROMPT_TIMEOUT_MS: '120000', MATRON_CODEX_REAL_BIN: '/opt/codex', LC_ALL: 'C.UTF-8',
  HTTPS_PROXY: 'http://proxy.example:3128', MATRON_BRIDGE_API_PORT: '9802',
});
const BRIDGE_ENV = Object.freeze({ ...USER_ENV, ...DOTENV });
const CONFIG_KEYS = Object.keys(DOTENV);

describe('child env allowlist for bridge configuration', () => {
  it('drops every .env key no child needs, and the named secrets', () => {
    const out = stripJournalCreds(BRIDGE_ENV, { keepProviderKeys: true, configKeys: CONFIG_KEYS });
    for (const gone of ['JOURNAL_WS_URL', 'JOURNAL_TOKEN', 'HMAC_SECRET', 'MATRON_WAKE_TOKEN', 'MATRON_APPROVAL_KEYS_FILE',
      'VIEWER_BASE_URL', 'JOURNAL_CONTROL_CONVO_ID', 'SOME_PLUGIN_SECRET', 'DEBUG']) {
      expect(out, gone).not.toHaveProperty(gone);
    }
  });

  it("keeps the agents' own settings and the bridge settings child-side scripts read", () => {
    const out = stripJournalCreds(BRIDGE_ENV, { keepProviderKeys: true, configKeys: CONFIG_KEYS });
    for (const kept of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CODEX_HOME', 'MCP_TOOL_TIMEOUT', 'ENABLE_TOOL_SEARCH',
      'OPENAI_API_KEY', 'PERMISSION_PROMPT_TIMEOUT_MS', 'MATRON_CODEX_REAL_BIN', 'LC_ALL', 'HTTPS_PROXY', 'MATRON_BRIDGE_API_PORT']) {
      expect(out[kept], kept).toBe(DOTENV[kept]);
    }
  });

  it("passes the user's own environment untouched: only .env keys are filtered", () => {
    const out = stripJournalCreds(BRIDGE_ENV, { keepProviderKeys: true, configKeys: CONFIG_KEYS });
    for (const [k, v] of Object.entries(USER_ENV)) expect(out[k], k).toBe(v);
  });

  it('MATRON_CHILD_ENV_PASS passes named .env keys on, never a named secret, and is not passed itself', () => {
    const env = { ...BRIDGE_ENV, [CHILD_ENV_PASS_VAR]: 'SOME_PLUGIN_SECRET, debug HMAC_SECRET,MATRON_WAKE_TOKEN' };
    const keys = [...CONFIG_KEYS, CHILD_ENV_PASS_VAR];
    const out = stripJournalCreds(env, { configKeys: keys });
    expect(out.SOME_PLUGIN_SECRET).toBe('plugin-secret');
    expect(out.DEBUG).toBe('1');
    expect(out).not.toHaveProperty('HMAC_SECRET');
    expect(out).not.toHaveProperty('MATRON_WAKE_TOKEN');
    expect(out).not.toHaveProperty(CHILD_ENV_PASS_VAR);
  });

  it('the legacy exec Codex transport keeps the journal token and URL, and nothing else from .env', () => {
    const out = stripBridgeOnlySecrets(BRIDGE_ENV, { configKeys: CONFIG_KEYS });
    expect(out.JOURNAL_TOKEN).toBe('agent-token');
    expect(out.JOURNAL_WS_URL).toBe('wss://journal.example/ws');
    expect(out).not.toHaveProperty('HMAC_SECRET');
    expect(out).not.toHaveProperty('MATRON_WAKE_TOKEN');
    expect(out).not.toHaveProperty('VIEWER_BASE_URL');
  });

  it('with no .env keys registered only the named secrets go, as before', () => {
    const out = stripJournalCreds(BRIDGE_ENV, { keepProviderKeys: true, configKeys: [] });
    expect(out.VIEWER_BASE_URL).toBe('https://viewer.example');
    expect(out.JOURNAL_WS_URL).toBe('wss://journal.example/ws');
    expect(out).not.toHaveProperty('MATRON_WAKE_TOKEN');
    expect(out).not.toHaveProperty('JOURNAL_TOKEN');
  });

  it('childEnvAllows matches names case-insensitively, by name and by prefix', () => {
    for (const n of ['PATH', 'Path', 'https_proxy', 'LC_CTYPE', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'GH_HOST', 'GITHUB_TOKEN']) expect(childEnvAllows(n), n).toBe(true);
    for (const n of ['HMAC_SECRET_X', 'JOURNAL_TOKEN', 'MATRON_WAKE_TOKEN', 'VIEWER_BASE_URL', '', null]) expect(childEnvAllows(n), String(n)).toBe(false);
  });

  it('childEnv lays the extras over the scoped base', () => {
    const out = childEnv({ BRIDGE_ROOM_ID: 'r1', JOURNAL_TOKEN: undefined }, { baseEnv: BRIDGE_ENV, configKeys: CONFIG_KEYS });
    expect(out.BRIDGE_ROOM_ID).toBe('r1');
    expect(out).not.toHaveProperty('HMAC_SECRET');
    expect(out).not.toHaveProperty('OPENAI_API_KEY');
    expect(childEnv({}, { baseEnv: BRIDGE_ENV, configKeys: CONFIG_KEYS, keepJournalToken: true }).JOURNAL_TOKEN).toBe('agent-token');
  });

  it('the registered .env keys apply to the session env builders', () => {
    setBridgeConfigKeys(CONFIG_KEYS);
    try {
      const claude = buildClaudeSpawnEnv({ baseEnv: BRIDGE_ENV, roomId: 'r', convoId: 'c', apiPort: 9802, execPath: '/usr/bin/node' });
      expect(claude).not.toHaveProperty('VIEWER_BASE_URL');
      expect(claude).not.toHaveProperty('MATRON_WAKE_TOKEN');
      expect(claude).not.toHaveProperty('JOURNAL_WS_URL');
      expect(claude.ANTHROPIC_BASE_URL).toBe('https://proxy.example');
      expect(claude.MY_TOOL_TOKEN).toBe('user-own-token');
      expect(claude.BRIDGE_ROOM_ID).toBe('r');
      const codex = buildCodexSpawnEnv({ baseEnv: BRIDGE_ENV, roomId: 'r', convoId: 'c', apiPort: 9802 });
      expect(codex).not.toHaveProperty('VIEWER_BASE_URL');
      expect(codex).not.toHaveProperty('JOURNAL_TOKEN');
      expect(codex.CODEX_HOME).toBe('/srv/codex');
      const legacy = buildCodexSpawnEnv({ baseEnv: BRIDGE_ENV, roomId: 'r', convoId: 'c', apiPort: 9802, appServer: false });
      expect(legacy.JOURNAL_TOKEN).toBe('agent-token');
      expect(legacy).not.toHaveProperty('VIEWER_BASE_URL');
    } finally {
      setBridgeConfigKeys([]);
    }
  });

  it('the bridge registers the keys its .env set at boot', () => {
    // After every import (so the binding is declared before use), and before
    // any code that could start a child.
    const call = indexSrc.indexOf('setBridgeConfigKeys(BOOT_DOTENV_KEYS);');
    expect(call).toBeGreaterThan(indexSrc.lastIndexOf('\nimport '));
    expect(call).toBeGreaterThan(indexSrc.indexOf('Object.assign(process.env, BOOT_DOTENV);'));
    expect(call).toBeLessThan(indexSrc.indexOf('function '));
  });
});
