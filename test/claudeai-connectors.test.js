import { afterAll, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CONNECTORS_EXTRA,
  CONNECTOR_DISALLOWED_TOOLS,
  connectorGateDecision,
  claudeVersionAtLeast,
  connectorsBlockedReason,
  connectorServerId,
  connectorSettingsFragment,
  decodeGatePolicy,
  discoverLocalMcpServerNames,
  encodeGatePolicy,
  hasEnabledConnectors,
  parseConnectorPolicy,
  splitMcpToolName,
  withAlwaysLoad, chosenConnectors, extrasWithFlags } from '../lib/claudeai-connectors.js';
import { buildPrintSessionSettings, connectorGateEntry } from '../lib/permission-prompt.js';
import { buildClaudeSpawnEnv, readClaudeVersion, resolveClaudeOnPath } from '../lib/spawn-env.js';
import { mergeMcpConfigs } from '../lib/mcp-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, '..', 'hooks', 'connector-gate.mjs');
const indexSource = fs.readFileSync(path.join(HERE, '..', 'index.js'), 'utf-8');

const POLICY = { own: ['ask-user', 'show-file'], servers: { claude_ai_Notion: ['notion-fetch', 'notion-search'], claude_ai_Gmail: [] } };

describe('connector names', () => {
  it('maps a display name to the server id Claude Code uses', () => {
    expect(connectorServerId('Notion')).toBe('claude_ai_Notion');
    expect(connectorServerId('Claude Docs')).toBe('claude_ai_Claude_Docs');
    expect(connectorServerId('claude.ai Claude Docs')).toBe('claude_ai_Claude_Docs');
    expect(connectorServerId('claude_ai_Notion')).toBe('claude_ai_Notion');
    expect(connectorServerId('Google Drive')).toBe('claude_ai_Google_Drive');
  });

  it('collapses and trims underscores the way Claude Code does for claude.ai names', () => {
    expect(connectorServerId('Foo (Bar)!')).toBe('claude_ai_Foo_Bar');
    expect(connectorServerId('A  &  B')).toBe('claude_ai_A_B');
    expect(connectorServerId('  Zed. ')).toBe('claude_ai_Zed');
    expect(connectorServerId('Kebab-Case_Name')).toBe('claude_ai_Kebab-Case_Name');
  });

  it('splits mcp tool names at the first double underscore', () => {
    expect(splitMcpToolName('mcp__claude_ai_Notion__notion-search')).toEqual({ server: 'claude_ai_Notion', tool: 'notion-search' });
    expect(splitMcpToolName('mcp__ask-user__item_create')).toEqual({ server: 'ask-user', tool: 'item_create' });
    expect(splitMcpToolName('Bash')).toBeNull();
    expect(splitMcpToolName(undefined)).toBeNull();
  });
});

describe('parseConnectorPolicy', () => {
  it('turns the config block into per-server tool lists', () => {
    const { servers, warnings } = parseConnectorPolicy({ Notion: { allow: ['notion-search', 'notion-fetch'] }, 'Claude Docs': { allow: ['read'] } });
    expect(servers).toEqual({ claude_ai_Notion: ['notion-fetch', 'notion-search'], claude_ai_Claude_Docs: ['read'] });
    expect(warnings).toEqual([]);
    expect(hasEnabledConnectors({ servers })).toBe(true);
  });

  it('is empty, and not enabled, without a block', () => {
    expect(parseConnectorPolicy(undefined)).toEqual({ servers: {}, warnings: [] });
    expect(hasEnabledConnectors(parseConnectorPolicy({}))).toBe(false);
  });

  it('enables nothing for a connector without an allow list', () => {
    const { servers, warnings } = parseConnectorPolicy({ Gmail: {} });
    expect(servers).toEqual({ claude_ai_Gmail: [] });
    expect(warnings[0]).toMatch(/no "allow" list/);
    expect(hasEnabledConnectors({ servers })).toBe(false);
  });

  it('refuses prefixed and wildcard tool names instead of silently allowing or ignoring them', () => {
    const { servers, warnings } = parseConnectorPolicy({ Notion: { allow: ['mcp__claude_ai_Notion__notion-search', 'notion-*', 'notion-fetch'] } });
    expect(servers.claude_ai_Notion).toEqual(['notion-fetch']);
    expect(warnings).toHaveLength(2);
  });

  it('rejects a block that is not an object', () => {
    expect(parseConnectorPolicy(['Notion']).warnings[0]).toMatch(/must be an object/);
  });
});

describe('connectorGateDecision', () => {
  it('has no opinion on non-MCP tools and the bridge\'s own servers', () => {
    expect(connectorGateDecision('Bash', POLICY)).toBeNull();
    expect(connectorGateDecision('mcp__ask-user__item_create', POLICY)).toBeNull();
    expect(connectorGateDecision('mcp__show-file__show_file', POLICY)).toBeNull();
  });

  it('passes only the listed tools of a listed connector', () => {
    expect(connectorGateDecision('mcp__claude_ai_Notion__notion-search', POLICY)).toBeNull();
    expect(connectorGateDecision('mcp__claude_ai_Notion__notion-fetch', POLICY)).toBeNull();
  });

  it('denies a tool the provider added later, a listed-but-empty connector, and an unlisted connector', () => {
    for (const name of ['mcp__claude_ai_Notion__notion-create-pages', 'mcp__claude_ai_Gmail__send_email', 'mcp__claude_ai_Slack__post']) {
      expect(connectorGateDecision(name, POLICY)).toMatchObject({ decision: 'deny' });
    }
  });

  it('denies any other MCP server, including one from the user\'s own config', () => {
    expect(connectorGateDecision('mcp__webflow__designer_tool', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__plugin_x_y__z', POLICY)).toMatchObject({ decision: 'deny' });
  });

  it('does not let a name that merely starts like an allowed tool through', () => {
    expect(connectorGateDecision('mcp__claude_ai_Notion__notion-search-and-delete', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__claude_ai_Notion', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__claude_ai_Notion__', POLICY)).toMatchObject({ decision: 'deny' });
  });

  it('does not treat mcp__<own>__x__y as an own tool (server named <own>__x)', () => {
    expect(connectorGateDecision('mcp__ask-user__x__run', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__ask-user__item__create', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__ask-user__', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__ask-user', POLICY)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__ask-user__item_create', POLICY)).toBeNull();
  });

  it('matches an own server by its full name when that name contains __', () => {
    const policy = { own: ['ask-user', 'team__docs'], servers: {} };
    expect(connectorGateDecision('mcp__team__docs__read', policy)).toBeNull();
    expect(connectorGateDecision('mcp__team__docs__read__more', policy)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__team__other__read', policy)).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__ask-user__x__run', policy)).toMatchObject({ decision: 'deny' });
  });

  it('denies with an unreadable policy (fail closed)', () => {
    expect(connectorGateDecision('mcp__claude_ai_Notion__notion-search', {})).toMatchObject({ decision: 'deny' });
    expect(connectorGateDecision('mcp__claude_ai_Notion__notion-search', null)).toMatchObject({ decision: 'deny' });
  });
});

describe('connectorsBlockedReason', () => {
  const V = '2.1.326 (Claude Code)';
  it('is null while the bridge\'s inline hooks run on a new enough Claude Code', () => {
    expect(connectorsBlockedReason({ bridgeHooksRun: true }, V)).toBeNull();
  });

  it('explains the refusal when managed settings stop inline hooks', () => {
    expect(connectorsBlockedReason({ bridgeHooksRun: false, allHooksOff: true }, V)).toMatch(/managed settings stop the bridge's inline hooks/);
    expect(connectorsBlockedReason(undefined, V)).toMatch(/connectors are off/);
  });

  it('refuses a Claude Code that predates onFailure, or whose version cannot be read', () => {
    expect(connectorsBlockedReason({ bridgeHooksRun: true }, '2.1.294 (Claude Code)')).toMatch(/2\.1\.295 or newer/);
    expect(connectorsBlockedReason({ bridgeHooksRun: true }, '')).toMatch(/unreadable/);
    expect(connectorsBlockedReason({ bridgeHooksRun: true })).toMatch(/unreadable/);
  });
});

describe('claudeVersionAtLeast', () => {
  it('compares releases numerically', () => {
    expect(claudeVersionAtLeast('2.1.295 (Claude Code)')).toBe(true);
    expect(claudeVersionAtLeast('2.1.326')).toBe(true);
    expect(claudeVersionAtLeast('2.2.0')).toBe(true);
    expect(claudeVersionAtLeast('3.0.1')).toBe(true);
    expect(claudeVersionAtLeast('2.1.9')).toBe(false);
    expect(claudeVersionAtLeast('1.99.999')).toBe(false);
    expect(claudeVersionAtLeast('garbage')).toBe(false);
    expect(claudeVersionAtLeast(undefined)).toBe(false);
  });
});

describe('review follow-ups', () => {
  it('validates a tool name after trimming it', () => {
    const { servers, warnings } = parseConnectorPolicy({ Notion: { allow: [' mcp__claude_ai_Notion__notion-search', '  notion-fetch  '] } });
    expect(servers.claude_ai_Notion).toEqual(['notion-fetch']);
    expect(warnings).toHaveLength(1);
    expect(hasEnabledConnectors(parseConnectorPolicy({ Notion: { allow: [' mcp__x__y'] } }))).toBe(false);
  });

  it('matches own servers by the name Claude Code puts in the tool name', () => {
    const f = connectorSettingsFragment({ own: ['team.docs', 'ask-user'], policy: {}, localNames: [] });
    expect(f.gatePolicy.own).toEqual(['ask-user', 'team_docs']);
    expect(connectorGateDecision('mcp__team_docs__read', f.gatePolicy)).toBeNull();
  });

  it('lets an overlay replace a connector (widen or narrow) whichever spelling either file uses', () => {
    const merged = mergeMcpConfigs(
      { connectors: { Notion: { allow: ['read', 'write'] }, Gmail: { allow: ['search'] }, _comment: 'x' } },
      { connectors: { 'claude.ai Notion': { allow: ['read'] } } },
    );
    expect(Object.keys(merged.connectors).sort()).toEqual(['Gmail', '_comment', 'claude.ai Notion']);
    expect(parseConnectorPolicy(merged.connectors).servers.claude_ai_Notion).toEqual(['read']);
    const same = mergeMcpConfigs({ connectors: { Notion: { allow: ['a'] } } }, { connectors: { claude_ai_Notion: { allow: ['b'] } } });
    expect(parseConnectorPolicy(same.connectors).servers.claude_ai_Notion).toEqual(['b']);
  });

  it('unions overlay entries that name one connector in two spellings, replacing only base entries', () => {
    const merged = mergeMcpConfigs(
      { connectors: { Notion: { allow: ['read', 'write'] } } },
      { connectors: { Notion: { allow: ['read'] }, 'claude.ai Notion': { allow: ['search'] } } },
    );
    expect(parseConnectorPolicy(merged.connectors).servers.claude_ai_Notion).toEqual(['read', 'search']);
    const widened = mergeMcpConfigs({ connectors: { Notion: { allow: ['read'] } } }, { connectors: { Notion: { allow: ['read', 'write'] } } });
    expect(parseConnectorPolicy(widened.connectors).servers.claude_ai_Notion).toEqual(['read', 'write']);
  });

  it.skipIf(process.platform === 'win32')('probes the version with the session PATH, not the bridge PATH', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ver-'));
    try {
      const mk = (dir, version) => {
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, 'claude');
        fs.writeFileSync(f, `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 });
      };
      mk(path.join(root, 'global'), '2.1.100');
      mk(path.join(root, 'nodebin'), '2.1.326');
      const out = readClaudeVersion({
        baseEnv: { PATH: `${path.join(root, 'global')}:/usr/bin:/bin` },
        execPath: path.join(root, 'nodebin', 'node'),
        platform: 'linux',
        exec: (cmd, args, opts) => spawnSync(cmd, args, opts).stdout,
      });
      expect(out.trim()).toBe('2.1.326 (Claude Code)');
      expect(claudeVersionAtLeast(out)).toBe(true);
      expect(readClaudeVersion({ baseEnv: {}, exec: () => { throw new Error('x'); } })).toBe('');
      // A relative PATH entry ahead of the first hit resolves per workdir: unverifiable.
      const relative = readClaudeVersion({
        baseEnv: { PATH: `bin:${path.join(root, 'global')}` },
        execPath: path.join(root, 'emptybin', 'node'),
        platform: 'linux',
        exec: () => { throw new Error('must not run'); },
      });
      expect(relative).toBe('');
      expect(connectorsBlockedReason({ bridgeHooksRun: true }, relative)).toMatch(/unreadable/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('on Windows resolves claude.exe like spawn without a shell, skipping an earlier claude.cmd', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ver-win-'));
    try {
      const mk = (dir, file) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, file), '', { mode: 0o755 });
      };
      mk(path.join(root, 'new'), 'claude.cmd');
      mk(path.join(root, 'old'), 'claude.exe');
      const sessionPath = `${path.join(root, 'new')};${path.join(root, 'old')}`;
      expect(resolveClaudeOnPath(sessionPath, { platform: 'win32', delimiter: ';', cwd: root, hostEnv: {} })).toBe(path.join(root, 'old', 'claude.exe'));
      expect(resolveClaudeOnPath(path.join(root, 'new'), { platform: 'win32', delimiter: ';', cwd: root, hostEnv: {} })).toBeNull();
      const seen = [];
      const out = readClaudeVersion({
        baseEnv: { PATH: sessionPath },
        execPath: path.join(root, 'emptybin', 'node.exe'),
        platform: 'win32',
        pathDelimiter: ';',
        cwd: root,
        hostEnv: {},
        exec: (cmd) => { seen.push(cmd); return '2.1.100 (Claude Code)'; },
      });
      expect(seen).toEqual([path.join(root, 'old', 'claude.exe')]);
      expect(claudeVersionAtLeast(out)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('on Windows probes the claude in the session cwd first, as libuv spawn launches it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ver-wincwd-'));
    try {
      const mk = (dir, file) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, file), '', { mode: 0o755 });
      };
      const repo = path.join(root, 'repo');
      const onPath = path.join(root, 'new');
      mk(repo, 'claude.exe');
      mk(onPath, 'claude.exe');
      const win = { platform: 'win32', delimiter: ';', hostEnv: {} };
      expect(resolveClaudeOnPath(onPath, { ...win, cwd: repo })).toBe(path.join(repo, 'claude.exe'));
      // NoDefaultCurrentDirectoryInExePath in the bridge's own env (any value,
      // any case) turns libuv's cwd search off, so the probe skips it too.
      for (const hostEnv of [{ NoDefaultCurrentDirectoryInExePath: '' }, { NODEFAULTCURRENTDIRECTORYINEXEPATH: '1' }]) {
        expect(resolveClaudeOnPath(onPath, { ...win, hostEnv, cwd: repo })).toBe(path.join(onPath, 'claude.exe'));
        expect(resolveClaudeOnPath(onPath, { ...win, hostEnv })).toBe(path.join(onPath, 'claude.exe'));
      }
      // A .com beats .exe in the same directory; a .cmd in cwd is not launchable.
      mk(repo, 'claude.com');
      expect(resolveClaudeOnPath(onPath, { ...win, cwd: repo })).toBe(path.join(repo, 'claude.com'));
      fs.rmSync(path.join(repo, 'claude.com'));
      fs.rmSync(path.join(repo, 'claude.exe'));
      mk(repo, 'claude.cmd');
      expect(resolveClaudeOnPath(onPath, { ...win, cwd: repo })).toBe(path.join(onPath, 'claude.exe'));
      // No cwd on Windows: cannot verify.
      expect(resolveClaudeOnPath(onPath, win)).toBeNull();
      mk(repo, 'claude.exe');
      const seen = [];
      const out = readClaudeVersion({
        baseEnv: { PATH: onPath },
        execPath: path.join(root, 'emptybin', 'node.exe'),
        platform: 'win32',
        pathDelimiter: ';',
        cwd: repo,
        hostEnv: {},
        exec: (cmd) => { seen.push(cmd); return cmd.startsWith(repo) ? '2.1.100 (Claude Code)' : '2.1.326 (Claude Code)'; },
      });
      expect(seen).toEqual([path.join(repo, 'claude.exe')]);
      expect(claudeVersionAtLeast(out)).toBe(false);
      // POSIX never searches the cwd.
      mk(repo, 'claude');
      mk(onPath, 'claude');
      expect(resolveClaudeOnPath(onPath, { platform: 'linux', delimiter: path.delimiter, cwd: repo })).toBe(path.join(onPath, 'claude'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ships no claude binary in the shim directory the launcher may prepend to PATH', () => {
    expect(fs.readdirSync(path.join(HERE, '..', 'bin', 'shim'))).not.toContain('claude');
  });

  it('probes on every connectors launch, with no cached version', () => {
    expect(indexSource).not.toContain('claudeVersionCache');
    expect(indexSource).toContain('return readClaudeVersion({ cwd, exec: execFileSync });');
  });

  it('reads the installed Claude Code version before dropping strict mode', () => {
    expect(indexSource).toMatch(/const hookPolicy = managedHookPolicy\(\);\s+const version = installedClaudeVersion\(cwd\);\s+const refusal = connectorsBlockedReason\(hookPolicy, version\);/);
  });
});

describe('discoverLocalMcpServerNames', () => {
  it('finds user-scope, project-scope and .mcp.json servers from the workdir up', () => {
    const app = path.resolve('/w/app');
    const files = {
      [path.join('/home/u', '.claude.json')]: JSON.stringify({ mcpServers: { a: {} }, projects: { [app]: { mcpServers: { b: {} } }, [path.resolve('/other')]: { mcpServers: { nope: {} } } } }),
      [path.join(path.resolve('/w'), '.mcp.json')]: JSON.stringify({ mcpServers: { c: {} } }),
    };
    const names = discoverLocalMcpServerNames({ cwd: app, home: '/home/u', readFile: (p) => { if (p in files) return files[p]; throw new Error('ENOENT'); }, realpath: (x) => x });
    expect(names).toEqual(['a', 'b', 'c']);
  });

  it.skipIf(process.platform === 'win32')('also looks under the real path of a symlinked workdir', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-real-'));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      const files = { [path.join('/h', '.claude.json')]: JSON.stringify({ projects: { [fs.realpathSync(real)]: { mcpServers: { viaReal: {} } } } }) };
      const read = (p) => { if (p in files) return files[p]; throw new Error('ENOENT'); };
      expect(discoverLocalMcpServerNames({ cwd: link, home: '/h', readFile: read })).toEqual(['viaReal']);
    } finally {
      fs.unlinkSync(link);
      fs.rmdirSync(real);
    }
  });

  it('also looks under the forward-slash form of each directory (Windows keys)', () => {
    const dir = path.resolve('/proj/app');
    const slash = dir.replace(/\\/g, '/');
    const files = { [path.join('/h', '.claude.json')]: JSON.stringify({ projects: { [slash]: { mcpServers: { viaSlash: {} } } } }) };
    const read = (p) => { if (p in files) return files[p]; throw new Error('ENOENT'); };
    expect(discoverLocalMcpServerNames({ cwd: dir, home: '/h', readFile: read, realpath: (x) => x })).toEqual(['viaSlash']);
  });

  it('survives missing and malformed files', () => {
    expect(discoverLocalMcpServerNames({ cwd: '/w', home: '/h', readFile: () => '{not json' })).toEqual([]);
  });
});

describe('connectorSettingsFragment', () => {
  it('denies local servers by name but never the bridge\'s own', () => {
    const f = connectorSettingsFragment({ own: ['ask-user'], policy: POLICY.servers, localNames: ['webflow', 'ask-user'] });
    expect(f.deniedMcpServers).toEqual([{ serverName: 'webflow' }]);
    expect(f.gatePolicy).toEqual({ own: ['ask-user'], servers: POLICY.servers });
  });

  it('denies a local server named like a connector, so it cannot borrow the allow list', () => {
    const f = connectorSettingsFragment({ own: ['ask-user'], policy: POLICY.servers, localNames: ['claude_ai_Notion', 'webflow'] });
    expect(f.deniedMcpServers).toEqual([{ serverName: 'claude_ai_Notion' }, { serverName: 'webflow' }]);
    expect(f.warnings).toEqual([]);
  });

  it('warns about a local server named exactly like a connector display name', () => {
    const f = connectorSettingsFragment({ own: [], policy: {}, localNames: ['claude.ai Notion'] });
    expect(f.deniedMcpServers).toEqual([{ serverName: 'claude.ai Notion' }]);
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0]).toMatch(/claude\.ai Notion.*blocks that connector/);
  });

  it('round-trips the policy through the hook argument', () => {
    expect(decodeGatePolicy(encodeGatePolicy(POLICY))).toEqual(POLICY);
  });
});

describe('withAlwaysLoad', () => {
  it('marks only the named servers and leaves the input alone', () => {
    const input = { mcpServers: { 'ask-user': { command: 'node' }, browser: { command: 'x' } } };
    const out = withAlwaysLoad(input, ['ask-user', 'show-file']);
    expect(out.mcpServers['ask-user']).toEqual({ command: 'node', alwaysLoad: true });
    expect(out.mcpServers.browser).toEqual({ command: 'x' });
    expect(input.mcpServers['ask-user']).toEqual({ command: 'node' });
  });
});

describe('inline settings', () => {
  const base = { bypass: true, hooksDir: '/h', apiPort: 9802, roomId: 'r1', foreignFlag: '/tmp/f', platform: 'linux' };

  it('is unchanged without connectors', () => {
    const s = buildPrintSessionSettings(base);
    expect(s).not.toHaveProperty('deniedMcpServers');
    expect(JSON.stringify(s)).not.toContain('connector-gate');
    expect(s.hooks.PreToolUse.map((e) => e.matcher)).toEqual(['.*', 'Bash']);
    // Bypass without the foreign gate still adds nothing (the old shape).
    expect(buildPrintSessionSettings({ ...base, foreignFlag: null })).not.toHaveProperty('disableAllHooks');
  });

  it('adds the deny fence and the gate hook, after the foreign gate, in bypass too', () => {
    const fence = connectorSettingsFragment({ own: ['ask-user'], policy: POLICY.servers, localNames: ['webflow'] });
    const s = buildPrintSessionSettings({ ...base, connectors: fence });
    expect(s.deniedMcpServers).toEqual([{ serverName: 'webflow' }]);
    expect(s.hooks.PreToolUse.map((e) => e.matcher)).toEqual(['.*', 'mcp__.*', 'Bash']);
    expect(s.hooks.PreToolUse[1].hooks[0].command).toContain('connector-gate.mjs');
    expect(s.disableAllHooks).toBe(false);
  });

  it('keeps the gate on a session without the foreign flag, and pins hooks on', () => {
    const fence = connectorSettingsFragment({ own: [], policy: {}, localNames: [] });
    const s = buildPrintSessionSettings({ ...base, foreignFlag: null, connectors: fence });
    expect(s.hooks.PreToolUse[0].matcher).toBe('mcp__.*');
    expect(s.disableAllHooks).toBe(false);
    expect(s).not.toHaveProperty('deniedMcpServers');
  });

  it('fails closed when the hook times out, is killed or is missing', () => {
    const e = connectorGateEntry({ hooksDir: '/h', gatePolicy: POLICY, platform: 'linux', execPath: 'node' });
    expect(e.hooks[0]).toMatchObject({ type: 'command', timeout: 10, onFailure: 'block' });
    const w = connectorGateEntry({ hooksDir: 'C:\\h', gatePolicy: POLICY, platform: 'win32', execPath: 'node.exe' });
    expect(w.hooks[0].onFailure).toBe('block');
  });

  it('builds the hook entry in exec form on Windows', () => {
    const e = connectorGateEntry({ hooksDir: 'C:\\h', gatePolicy: POLICY, platform: 'win32', execPath: 'node.exe' });
    expect(e.hooks[0]).toMatchObject({ command: 'node.exe', args: ['C:\\h\\connector-gate.mjs', '--policy', encodeGatePolicy(POLICY), '--settings', ''] });
  });

  it('hands the hook the settings file, and whether the chat chose connectors', () => {
    const args = (extra) => connectorGateEntry({ hooksDir: 'C:\\h', gatePolicy: POLICY, platform: 'win32', execPath: 'node.exe', settingsFile: 'C:\\s.json', ...extra }).hooks[0].args.slice(3);
    expect(args({ chosen: false })).toEqual(['--settings', 'C:\\s.json']);
    expect(args({ chosen: true })).toEqual(['--settings', 'C:\\s.json', '--chosen']);
    const fence = { gatePolicy: POLICY, settingsFile: "/it's/s.json", chosen: true };
    expect(buildPrintSessionSettings({ ...base, connectors: fence }).hooks.PreToolUse[1].hooks[0].command).toMatch(/ --settings '\/it'\\''s\/s\.json' --chosen$/);
  });
});

describe('tool search', () => {
  const env = (extra = {}, baseEnv = {}) => buildClaudeSpawnEnv({ baseEnv: { PATH: '/usr/bin', ...baseEnv }, roomId: 'r', convoId: 'c', apiPort: 9802, pluginCacheDir: '/p', ...extra });

  it('stays off by default', () => {
    expect(env().ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('is forced on for a connectors session, whatever the operator set', () => {
    expect(env({ claudeaiConnectors: true }).ENABLE_TOOL_SEARCH).toBe('true');
    expect(env({ claudeaiConnectors: true }, { ENABLE_TOOL_SEARCH: 'false' }).ENABLE_TOOL_SEARCH).toBe('true');
    expect(env({ claudeaiConnectors: true }, { ENABLE_TOOL_SEARCH: 'auto:10' }).ENABLE_TOOL_SEARCH).toBe('true');
  });
});

describe('mergeMcpConfigs', () => {
  it('carries no connectors key unless a config has one', () => {
    expect(mergeMcpConfigs({ mcpServers: {} }, null)).not.toHaveProperty('connectors');
  });

  it('merges connectors key by key, overlay winning', () => {
    const m = mergeMcpConfigs({ connectors: { Notion: { allow: ['a'] }, Docs: { allow: ['b'] } } }, { connectors: { Notion: { allow: ['c'] } } });
    expect(m.connectors).toEqual({ Notion: { allow: ['c'] }, Docs: { allow: ['b'] } });
  });
});

describe('index.js wiring (source inspection)', () => {
  const body = (name) => {
    const start = indexSource.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    return indexSource.slice(start, indexSource.indexOf('\nfunction ', start + 1));
  };

  it('drops --strict-mcp-config only when the session opted in, in both spawn paths', () => {
    expect(indexSource.match(/'--strict-mcp-config'/g)).toHaveLength(2);
    for (const fn of ['createSession', 'createInteractiveSessionForRoom']) {
      const src = body(fn);
      expect(src).toContain("...(connectorsOn ? ['--disallowed-tools', ...CONNECTOR_DISALLOWED_TOOLS] : ['--strict-mcp-config'])");
      expect(src).toContain('claudeaiConnectors: connectorsOn');
      expect(src).toContain('const connectorsOn = connectors.on');
    }
  });

  it('keeps the legacy Codex start guard from rejecting --connectors', () => {
    expect(indexSource).toContain('!CODEX_APP_SERVER && mcpExtras.some((extra) => extra !== CONNECTORS_EXTRA)');
  });

  it('gives connector configs their own filename prefix, so no extras name can collide', () => {
    expect(indexSource).toContain("`.mcp-config-generated${connectors ? '-connectors' : ''}${suffix}.json`");
  });

  it('refuses the opt-in (stays strict, says why) when the managed settings stop inline hooks', () => {
    expect(body('connectorsEnabledFor')).toContain('connectorsBlockedReason(hookPolicy, version)');
    expect(indexSource).toMatch(/function connectorsEnabledFor[\s\S]*on: !refusal/);
  });

  it('posts the refusal after the session exists and leaves connectors out of its reported extras', () => {
    // The notice goes through the post-registration path, not at spawn time.
    expect(indexSource).not.toMatch(/function connectorsEnabledFor[^}]*sendToRoom/);
    expect(indexSource.match(/postConnectorsRefusal\(roomId, connectors\.refusal\)/g)).toHaveLength(2);
    // Recorded like a skipped extra, so journalStatus and the start line filter it.
    expect(indexSource.match(/\.concat\(connectors\.leftOut \? \[CONNECTORS_EXTRA\] : \[\]\)/g)).toHaveLength(2);
    expect(indexSource).toContain('leftOut: !!refusal');
    expect(indexSource).toContain('!session.skippedMcpExtras?.includes(extra) && (extra !== CONNECTORS_EXTRA || !isCodex)');
  });

  it('offers the --connectors flag only while some chat could use a connector tool', () => {
    expect(indexSource).toContain('const mcpExtraFlagsNow = () => [...knownMcpExtras(RAW_MCP_CONFIG), ...(integrationSettings.offered() ? [CONNECTORS_EXTRA] : [])]');
    expect(indexSource.match(/extractMcpExtraFlags\(\w+, mcpExtraFlagsNow\(\)\)/g)).toHaveLength(4);
    expect(indexSource).toContain('const KNOWN_MCP_EXTRAS = [...knownMcpExtras(RAW_MCP_CONFIG), ...(CONNECTORS_AVAILABLE ? [CONNECTORS_EXTRA] : [])]');
    expect(CONNECTORS_EXTRA).toBe('connectors');
  });

  it('turns the machine default on from BRIDGE_CLAUDEAI_CONNECTORS=1 only', () => {
    expect(indexSource).toContain("process.env.BRIDGE_CLAUDEAI_CONNECTORS === '1' ? [CONNECTORS_EXTRA] : []");
  });

  it('does not report the Claude-only connectors flag as an active extra of a Codex session', () => {
    expect(indexSource).toContain('(extra !== CONNECTORS_EXTRA || !isCodex)');
  });

  it('disallows the MCP resource tools in connector sessions (they bypass the mcp__ gate)', () => {
    expect(CONNECTOR_DISALLOWED_TOOLS).toEqual(['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool']);
  });

  it('reserves "connectors" and the names of picks against an mcpExtras group', () => {
    expect(indexSource).toContain('Object.keys(RAW_MCP_CONFIG.mcpExtras || {}).filter((key) => key === CONNECTORS_EXTRA || isConnectorPick(key))');
    expect(indexSource).toContain('delete RAW_MCP_CONFIG.mcpExtras[name]');
  });

  it('the spawned config marks the bridge servers alwaysLoad for connectors sessions', () => {
    expect(indexSource).toContain('connectors ? withAlwaysLoad(config, INFRA_ALWAYS_LOAD_SERVERS) : config');
    expect(indexSource).toContain("const INFRA_ALWAYS_LOAD_SERVERS = ['ask-user', 'show-file']");
  });
});

describe('hooks/connector-gate.mjs', () => {
  // A settings file that takes nothing away; test/integration-settings.test.js covers the rest.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-settings-'));
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ v: 1, record: null, policy: { every: POLICY.servers, perChat: {} } }));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (toolName, policy = POLICY, args) => {
    const r = spawnSync(process.execPath, [HOOK, ...(args ?? ['--policy', encodeGatePolicy(policy), '--settings', settings])], { input: JSON.stringify({ tool_name: toolName }), encoding: 'utf-8' });
    return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null };
  };

  it('stays silent for allowed calls', () => {
    expect(run('mcp__claude_ai_Notion__notion-search').out).toBeNull();
    expect(run('mcp__ask-user__item_create').out).toBeNull();
    expect(run('Read').out).toBeNull();
  });

  it('denies everything else, exit 0', () => {
    for (const name of ['mcp__claude_ai_Notion__notion-create-pages', 'mcp__claude_ai_Gmail__send_email', 'mcp__webflow__x']) {
      const r = run(name);
      expect(r.status).toBe(0);
      expect(r.out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    }
  });

  it('fails closed on a missing or corrupt policy, but only for MCP calls', () => {
    expect(run('mcp__claude_ai_Notion__notion-search', null, []).out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(run('mcp__claude_ai_Notion__notion-search', null, ['--policy', '!!notbase64json']).out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(run('Read', null, []).out).toBeNull();
  });

  it('fails closed, exit 2 with a deny, when it cannot load its own module', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hook-'));
    fs.mkdirSync(path.join(dir, 'hooks'));
    fs.copyFileSync(HOOK, path.join(dir, 'hooks', 'connector-gate.mjs'));
    try {
      const r = spawnSync(process.execPath, [path.join(dir, 'hooks', 'connector-gate.mjs'), '--policy', encodeGatePolicy(POLICY)], { input: JSON.stringify({ tool_name: 'mcp__webflow__x' }), encoding: 'utf-8' });
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
      expect(r.stderr).toMatch(/not allowed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies an own-server lookalike through the real hook', () => {
    expect(run('mcp__ask-user__x__run').out.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('denies when its input is unreadable', () => {
    const r = spawnSync(process.execPath, [HOOK, '--policy', encodeGatePolicy(POLICY)], { input: 'not json', encoding: 'utf-8' });
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('services picked for one chat', () => {
  it.each([
    [[], []], [['browser'], []], [['connectors:gmail', 'browser', 'connectors:google_drive', 'connectors:gmail'], ['gmail', 'google_drive']],
    [['connectors', 'connectors:gmail'], true], [['connectors:', 'connectors:Gmail', 'connectors:a,b', null], []],
  ])('reads %j', (extras, chosen) => expect(chosenConnectors(extras)).toEqual(chosen));

  it.each([
    ['no flags keep everything', [], ['browser', 'connectors:gmail'], false, ['browser', 'connectors:gmail']],
    ['flags replace flags and keep picks', ['browser'], ['circleci', 'connectors:gmail'], true, ['browser', 'connectors:gmail']],
    ['a shown `connectors` beside --browser picks nothing more', ['browser', 'connectors'], ['connectors:gmail'], true, ['browser', 'connectors:gmail']],
    ['nor when its picks were switched off since', ['browser', 'connectors'], ['connectors:gmail'], false, ['browser', 'connectors:gmail']],
    ['nor in a chat that has them by default', ['browser', 'connectors'], [], true, ['browser']],
    ['it stays where the chat had chosen all', ['browser', 'connectors'], ['connectors'], true, ['browser', 'connectors']],
    ['typed alone it chooses all', ['connectors'], ['connectors:gmail'], true, ['connectors', 'connectors:gmail']],
    ['and beside any flag but --browser', ['share', 'connectors'], ['connectors:gmail'], true, ['share', 'connectors', 'connectors:gmail']],
    ['and in a chat without them', ['browser', 'connectors'], [], false, ['browser', 'connectors']],
  ])('%s', (_label, flags, carried, connectorsOn, expected) => {
    expect(extrasWithFlags(flags, carried, { connectorsOn })).toEqual(expected);
  });
});
