import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  resolveBypassMode, guardSpawnBypass, permissionGateEntry, INFRA_MCP_ALLOW, buildPrintSessionSettings,
} from '../lib/permission-prompt.js';

// Interactive Claude sessions used to run bypassed whatever the session's
// own mode, so a saved interactive flag could bring an --auto session (or
// any session on an auto box) back bypassed after a restart. They now
// resolve the mode exactly as a print spawn does.

describe('interactive sessions follow the session\'s permission mode', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const ivFrom = index.indexOf('function createInteractiveSessionForRoom(');
  const iv = index.slice(ivFrom, index.indexOf('\n}\n', ivFrom));
  const modeSwitch = index.slice(index.indexOf('function applyModeSwitch('), index.indexOf('function recreateSession('));

  it('resolves the mode from the flag, the trusted saved choice and the box default', () => {
    expect(iv).toContain('const ivRequestedBypass = resolveBypassMode(options.bypass, persistedForRoom?.bypassMode, DEFAULT_BYPASS_MODE);');
    expect(iv).toContain('const { bypass: ivBypass, warning: ivBypassWarning } = guardSpawnBypass(ivRequestedBypass);');
    expect(index).not.toContain('guardSpawnBypass(true)');
  });

  it('resolves it before the settings and the CLI args that depend on it', () => {
    const resolved = iv.indexOf('guardSpawnBypass(ivRequestedBypass)');
    expect(resolved).toBeGreaterThan(-1);
    expect(resolved).toBeLessThan(iv.indexOf('const settings = {'));
    expect(iv).toContain("...(ivBypass ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'auto']),");
  });

  it('gates MCP calls like a print session: infra servers allowed, the rest through the classifier', () => {
    expect(iv).toContain('permissions: { allow: [...INFRA_MCP_ALLOW] },');
    expect(iv).toMatch(/\.\.\.\(ivBypass \? \[\] : \[permissionGateEntry\(\{ hooksDir: path\.join\(__dirname, 'hooks'\), apiPort: API_PORT, roomId, apiHeaderFile: apiHeaderFileFor\(roomId\) \}\)\]\),/);
    expect(iv).toContain('bypassMode: ivRequestedBypass,');
    expect(iv).toContain('permAllowedTools: new Set(),');
    expect(iv).toContain('permissionSnapshot: sessionPermissionSnapshot({ bypass: ivBypass, workdir: cwd }),');
  });

  it('tells the room when a saved bypass was ignored, as print mode does', () => {
    expect(iv).toMatch(/if \(ivBypassWarning\) postBypassDowngradeWarning\(roomId, ivBypassWarning\);\s*else if \(ivPersistedBypassIgnored\) postBypassDowngradeWarning\(roomId, PERSISTED_BYPASS_IGNORED_WARNING\);/);
  });

  it('no longer warns that switching to interactive bypasses permissions', () => {
    expect(modeSwitch).not.toMatch(/interactive mode currently runs with permissions bypassed/);
  });

  // The same resolution, run: what an interactive spawn now ends up with.
  const ivMode = ({ flag, saved, boxBypass }) => guardSpawnBypass(resolveBypassMode(flag, saved, boxBypass), { managedBypassDisabled: false, getuid: () => 1000 }).bypass;

  it('a saved flag never raises permissions above an auto box default', () => {
    expect(ivMode({ flag: undefined, saved: undefined, boxBypass: false })).toBe(false);
    expect(ivMode({ flag: undefined, saved: true, boxBypass: false })).toBe(false);
    expect(ivMode({ flag: true, saved: undefined, boxBypass: false })).toBe(true);
  });

  it('an --auto session stays in auto mode when it goes interactive on a bypass box', () => {
    expect(ivMode({ flag: undefined, saved: false, boxBypass: true })).toBe(false);
    expect(ivMode({ flag: false, saved: undefined, boxBypass: true })).toBe(false);
    expect(ivMode({ flag: undefined, saved: undefined, boxBypass: true })).toBe(true);
  });
});

describe('permissionGateEntry', () => {
  it('pins the bridge port, room and header file into the hook command', () => {
    const entry = permissionGateEntry({ hooksDir: '/opt/bridge/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/run/x/room-1.header', platform: 'linux', execPath: '/usr/bin/node' });
    expect(entry.matcher).toBe('mcp__.*');
    expect(entry.hooks).toHaveLength(1);
    const cmd = JSON.stringify(entry.hooks[0]);
    for (const part of ['permission-gate', '--port', '9802', '--room', 'room-1', '--auth', '/run/x/room-1.header']) expect(cmd).toContain(part);
  });

  it('is the entry a gated print session gets, and the infra servers stay allowed', () => {
    const args = { hooksDir: '/opt/bridge/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/run/x/h', platform: 'linux', execPath: '/usr/bin/node' };
    const print = buildPrintSessionSettings({ bypass: false, ...args });
    expect(print.hooks.PreToolUse).toContainEqual(permissionGateEntry(args));
    expect(print.permissions.allow).toEqual([...INFRA_MCP_ALLOW]);
    expect(INFRA_MCP_ALLOW).toEqual(['mcp__ask-user', 'mcp__show-file']);
    expect(buildPrintSessionSettings({ bypass: true, ...args }).hooks.PreToolUse).not.toContainEqual(permissionGateEntry(args));
  });
});
