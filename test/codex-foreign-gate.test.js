import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  CODEX_FOREIGN_MIN_VERSION, GATE_HOOK_KEY, FEATURES_OFF, codexForeignEnabled, codexForeignStaticBlock, codexVersionOf, formatVersion, codexHookHash,
  gateHookFor, guestThreadConfig, checkRequirements, verifyGuestGate,
} from '../lib/codex-foreign-gate.js';

const gate = gateHookFor({ hooksDir: '/opt/bridge/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/tmp/tok', execPath: '/usr/bin/node' });
const listed = (over = {}) => ({
  key: GATE_HOOK_KEY, eventName: 'preToolUse', handlerType: 'command', enabled: true, trustStatus: 'trusted', currentHash: gate.hash, isManaged: false, ...over,
});
// A fake app-server: what hooks/list, configRequirements/read and initialize say.
function rig({ userAgent = 'matron_bridge/0.175.0 (Linux)', hook = listed(), requirements = null, profile = null, fail = {} } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (fail[method]) throw new Error(fail[method]);
    if (method === 'config/read') return { config: { profile } };
    if (method === 'configRequirements/read') return { requirements };
    if (method === 'hooks/list') return { data: [{ cwd: '/w', errors: [], warnings: [], hooks: hook ? [hook] : [] }] };
    throw new Error(`unexpected ${method}`);
  };
  const verify = () => verifyGuestGate({ rpc, initResult: { userAgent }, threadId: 'th-1', gate, platform: 'linux' });
  return { calls, verify };
}

describe('the setting', () => {
  it('is off unless MATRON_CODEX_FOREIGN_TURNS=1', () => {
    expect(codexForeignEnabled({})).toBe(false);
    expect(codexForeignEnabled({ MATRON_CODEX_FOREIGN_TURNS: '0' })).toBe(false);
    expect(codexForeignEnabled({ MATRON_CODEX_FOREIGN_TURNS: 'true' })).toBe(false);
    expect(codexForeignEnabled({ MATRON_CODEX_FOREIGN_TURNS: '1' })).toBe(true);
  });
  it('legacy exec transport and Windows can never take such a turn', () => {
    expect(codexForeignStaticBlock({ transport: 'app-server', platform: 'linux' })).toBe(null);
    expect(codexForeignStaticBlock({ transport: 'exec', platform: 'linux' })).toMatch(/exec/);
    expect(codexForeignStaticBlock({ transport: 'app-server', platform: 'win32' })).toMatch(/Windows/);
  });
});

describe('the gate hook', () => {
  it('hashes as Codex lists it (value observed from codex-cli 0.175.0)', () => {
    const handler = { type: 'command', command: 'node /x/gate.mjs --port 1', timeout: 15, async: false, onFailure: 'block' };
    expect(codexHookHash('*', handler)).toBe('sha256:85fecd88722d18907c7c4df672f63eafb4cc4b706cfb669e04e8a9fa8c7e38c5');
  });
  it('is a blocking PreToolUse handler for every tool, trusted at exactly its hash', () => {
    const [group] = gate.hooks.PreToolUse;
    expect(group.matcher).toBe('*');
    expect(group.hooks[0]).toMatchObject({ type: 'command', async: false, onFailure: 'block' });
    expect(gate.hooks.state[GATE_HOOK_KEY]).toEqual({ trusted_hash: gate.hash });
    const weaker = { ...group.hooks[0] };
    delete weaker.onFailure;
    expect(codexHookHash('*', weaker)).not.toBe(gate.hash);
  });
  it('bakes quoted port, room and token file into the command', () => {
    const odd = gateHookFor({ hooksDir: '/opt/my bridge/hooks', apiPort: 9802, roomId: "r'1", apiHeaderFile: '/tmp/t', execPath: '/usr/bin/node' });
    // The script path is joined the way the host joins it.
    const script = path.join('/opt/my bridge/hooks', 'codex-foreign-gate.mjs');
    expect(odd.command).toBe(`'/usr/bin/node' '${script}' --port '9802' --room 'r'\\''1' --auth '/tmp/t'`);
  });
});

describe('the guest thread config', () => {
  const defaults = { mcp_servers: { notes: { command: 'x' } }, plugins: { p: {} } };
  const config = { mcp_servers: { 'ask-user': { command: 'node', args: ['ask-user.js'], enabled: true }, 'show-file': { command: 'node', enabled: true } } };
  const cfg = guestThreadConfig({ config, defaults, gate });
  it('disables hosted web search and code mode', () => {
    expect(cfg.web_search).toBe('disabled');
    expect(cfg['features.code_mode']).toBe(false);
    expect(cfg['features.code_mode_host']).toBe(false);
    for (const f of FEATURES_OFF) expect(cfg[`features.${f}`]).toBe(false);
  });
  it('turns hooks on and carries the blocking gate with its trust', () => {
    expect(cfg['features.hooks']).toBe(true);
    expect(cfg.hooks).toBe(gate.hooks);
  });
  it('keeps only the bridge ask-user server; every other server and plugin is off', () => {
    expect(cfg.mcp_servers['ask-user']).toMatchObject({ enabled: true, default_tools_approval_mode: 'approve' });
    expect(cfg.mcp_servers['show-file'].enabled).toBe(false);
    expect(cfg.mcp_servers.notes.enabled).toBe(false);
    expect(cfg.plugins.p.enabled).toBe(false);
    expect(cfg.project_doc_max_bytes).toBe(0);
  });
  it('turns off the older web search keys, memories, skills instructions and request_user_input', () => {
    expect(cfg['features.web_search_request']).toBe(false);
    expect(cfg['features.web_search_cached']).toBe(false);
    expect(cfg['features.memories']).toBe(false);
    expect(cfg.memories).toEqual({ use_memories: false, generate_memories: false });
    expect(cfg.skills.include_instructions).toBe(false);
    expect(cfg.tools.experimental_request_user_input).toEqual({ enabled: false });
    expect(cfg.tools.update_plan).toEqual({ enabled: false });
    expect(cfg.tools.web_search).toBe(false);
  });
  it('turns off the shell and unified exec tools as well, so the hook is not the only barrier', () => {
    for (const f of ['shell_tool', 'unified_exec', 'collab', 'apply_patch_freeform']) expect(cfg[`features.${f}`]).toBe(false);
  });
  it('drops dotted keys and profiles of the user that collide with the guest tables', () => {
    const c = guestThreadConfig({
      config: { ...config, 'tools.web_search': { context_size: 'high' }, 'features.code_mode': true, 'features.shell_tool': true, 'hooks.state': {}, 'memories.use_memories': true,
        'skills.include_instructions': true, 'web_search': 'live', profile: 'x', profiles: { x: { web_search: 'live', features: { code_mode: true } } }, 'profiles.x.web_search': 'live', 'unrelated.key': 1 },
      defaults, gate,
    });
    for (const k of ['tools.web_search', 'hooks.state', 'memories.use_memories', 'skills.include_instructions', 'profile', 'profiles', 'profiles.x.web_search']) expect(c).not.toHaveProperty([k]);
    expect(c['features.code_mode']).toBe(false);
    expect(c['features.shell_tool']).toBe(false);
    expect(c.web_search).toBe('disabled');
    expect(c['unrelated.key']).toBe(1);
  });
  it('the guest values win over whatever the user config passed in says', () => {
    const hostile = guestThreadConfig({
      config: { ...config, web_search: 'live', project_doc_max_bytes: 99999, features: { code_mode: true, hooks: false }, tools: { web_search: { context_size: 'high' }, experimental_request_user_input: { enabled: true } },
        memories: { use_memories: true }, skills: { include_instructions: true }, hooks: { PreToolUse: [{ matcher: 'x', hooks: [] }] }, 'features.code_mode': true, 'features.web_search_request': true },
      defaults, gate,
    });
    expect(hostile.web_search).toBe('disabled');
    expect(hostile.project_doc_max_bytes).toBe(0);
    expect(hostile.features).toBeUndefined();
    expect(hostile['features.code_mode']).toBe(false);
    expect(hostile['features.web_search_request']).toBe(false);
    expect(hostile['features.hooks']).toBe(true);
    expect(hostile.tools.experimental_request_user_input).toEqual({ enabled: false });
    expect(hostile.tools.web_search).toBe(false);
    expect(hostile.memories.use_memories).toBe(false);
    expect(hostile.skills.include_instructions).toBe(false);
    expect(hostile.hooks).toBe(gate.hooks);
  });
  it('refuses to build without the ask-user server', () => {
    expect(() => guestThreadConfig({ config: {}, defaults, gate })).toThrow(/ask-user/);
  });
});

describe('verifying the gate before the turn', () => {
  it('passes when Codex lists the gate enabled, trusted and unchanged', async () => {
    const r = rig();
    expect(await r.verify()).toBe(null);
    expect(r.calls).toContainEqual(['hooks/list', { threadId: 'th-1' }]);
  });
  it('refuses a missing hook', async () => {
    expect(await rig({ hook: null }).verify()).toMatch(/did not load/);
    expect(await rig({ hook: listed({ key: 'other' }) }).verify()).toMatch(/did not load/);
  });
  it('refuses a disabled hook', async () => {
    expect(await rig({ hook: listed({ enabled: false }) }).verify()).toMatch(/disabled/);
  });
  it('refuses when a Codex profile is active, or the config cannot be read', async () => {
    expect(await rig({ profile: 'x' }).verify()).toMatch(/profile "x" is active/);
    expect(await rig({ fail: { 'config/read': 'boom' } }).verify()).toMatch(/config could not be read/);
    expect(await rig({ profile: null }).verify()).toBe(null);
  });
  it('refuses an untrusted hook', async () => {
    expect(await rig({ hook: listed({ trustStatus: 'untrusted' }) }).verify()).toMatch(/does not trust.*untrusted/);
    expect(await rig({ hook: listed({ trustStatus: 'modified' }) }).verify()).toMatch(/does not trust/);
  });
  it('refuses a hook whose hash is not the one configured', async () => {
    expect(await rig({ hook: listed({ currentHash: 'sha256:abc' }) }).verify()).toMatch(/hash differs/);
  });
  it('refuses when any other hook is loaded in the thread, trusted or not', async () => {
    const other = (eventName, over = {}) => ({ key: `user-config.toml:${eventName}:0:0`, eventName, enabled: true, trustStatus: 'untrusted', currentHash: 'sha256:x', ...over });
    for (const extra of [other('sessionStart'), other('userPromptSubmit'), other('preToolUse', { trustStatus: 'trusted' }), other('preToolUse', { enabled: false })]) {
      const r = rig();
      const base = r.verify;
      const withExtra = verifyGuestGate({
        rpc: async (m) => (m === 'hooks/list' ? { data: [{ hooks: [listed(), extra] }] } : { requirements: null, config: {} }),
        initResult: { userAgent: 'matron_bridge/0.175.0 (Linux)' }, threadId: 't', gate, platform: 'linux',
      });
      expect(await withExtra).toMatch(/1 other hook\(s\).*only the bridge gate hook may run/);
      expect(await base()).toBe(null);
    }
  });
  it('refuses an old Codex, and one whose version cannot be read', async () => {
    expect(CODEX_FOREIGN_MIN_VERSION).toBe('0.175.0');
    expect(await rig({ userAgent: 'matron_bridge/0.174.9 (Linux)' }).verify()).toMatch(/older than 0\.175\.0/);
    expect(await rig({ userAgent: 'matron_bridge/0.9.0' }).verify()).toMatch(/older/);
    expect(await rig({ userAgent: 'weird' }).verify()).toMatch(/version could not be read/);
    expect(await rig({ userAgent: 'matron_bridge/0.176.0 (Linux)' }).verify()).toBe(null);
    expect(await rig({ userAgent: 'matron_bridge/1.0.0 (Linux)' }).verify()).toBe(null);
  });
  it('ranks a pre-release below the release it leads up to (semver precedence)', async () => {
    const ua = (v) => ({ userAgent: `matron_bridge/${v} (Linux)` });
    expect(await rig(ua('0.175.0-alpha')).verify()).toMatch(/Codex 0\.175\.0-alpha is older than 0\.175\.0/);
    expect(await rig(ua('0.175.0-alpha.3')).verify()).toMatch(/older than 0\.175\.0/);
    expect(await rig(ua('0.175.0-rc.1+build.5')).verify()).toMatch(/older/);
    expect(await rig(ua('0.174.9-beta')).verify()).toMatch(/older/);
    expect(await rig(ua('0.176.0-alpha.1')).verify()).toBe(null);
    expect(await rig(ua('1.0.0-rc.1')).verify()).toBe(null);
    expect(await rig(ua('0.175.0+build.5')).verify()).toBe(null);
    expect(await rig(ua('0.175.1-alpha')).verify()).toBe(null);
  });
  it('refuses when requirements keep session hooks from running', async () => {
    expect(await rig({ requirements: { allowManagedHooksOnly: true } }).verify()).toMatch(/managed hooks/);
    expect(await rig({ requirements: { featureRequirements: { hooks: false } } }).verify()).toMatch(/hooks off/);
  });
  it('refuses when requirements force a door open', async () => {
    expect(checkRequirements({ featureRequirements: { code_mode: true } })).toMatch(/code_mode/);
    expect(checkRequirements({ allowedWebSearchModes: ['live'] })).toMatch(/web search/);
    expect(checkRequirements({ allowedWebSearchModes: ['live', 'disabled'] })).toBe(null);
    expect(checkRequirements(null)).toBe(null);
  });
  it('fails closed when a question cannot be asked', async () => {
    expect(await rig({ fail: { 'hooks/list': 'boom' } }).verify()).toMatch(/could not be listed/);
    expect(await rig({ fail: { 'configRequirements/read': 'boom' } }).verify()).toMatch(/could not be read/);
  });
  it('reads the version out of the initialize reply', () => {
    expect(codexVersionOf({ userAgent: 'matron_bridge/0.175.0 (Ubuntu 24.4.0; x86_64) unknown (matron_bridge; 1.0.0)' })).toEqual([0, 175, 0]);
    expect(codexVersionOf(null)).toBe(null);
    expect(codexVersionOf({ userAgent: 'matron_bridge/0.175.0-alpha.3 (Linux)' })).toEqual([0, 175, 0, ['alpha', '3']]);
    expect(codexVersionOf({ userAgent: 'matron_bridge/0.175.0+sha.abc (Linux)' })).toEqual([0, 175, 0]);
  });
  it('orders pre-release identifiers as semver does', () => {
    expect(formatVersion([0, 175, 0, ['alpha', '3']])).toBe('0.175.0-alpha.3');
    expect(formatVersion([0, 175, 0])).toBe('0.175.0');
  });
  it('compares pre-releases of the same version by identifier', async () => {
    const at = async (v) => (await rig({ userAgent: `matron_bridge/${v} (Linux)` }).verify());
    // All below 0.175.0, so all refused; the check is that none throws or passes.
    for (const v of ['0.175.0-1', '0.175.0-alpha', '0.175.0-alpha.1', '0.175.0-alpha.beta', '0.175.0-beta.11', '0.175.0-rc.1']) {
      expect(await at(v)).toMatch(/older/);
    }
  });
});
