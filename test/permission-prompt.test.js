import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createClaudePublishGuard } from '../lib/claude-publish.js';
import { plain } from '../lib/plain-copy.js';
import {
  renderPermissionCard,
  permissionButtons,
  parsePermTap,
  permissionSpawnArgs,
  resolveBypassMode,
  trustedPersistedBypass,
  isRootOutsideSandbox,
  guardRootBypass,
  guardSpawnBypass,
  ROOT_BYPASS_WARNING,
  MANAGED_BYPASS_WARNING,
  createPermissionRegistry,
  resolvePermissionTimeoutMs,
  permissionInputRefusal,
  PERMISSION_PREVIEW_MAX,
  DENY_MESSAGE,
} from '../lib/permission-prompt.js';

const UUID = '01234567-89ab-cdef-0123-456789abcdef';

afterEach(() => vi.unstubAllEnvs());

describe('permissionButtons', () => {
  it('builds the three verdict buttons with perm-namespaced ids and values', () => {
    const { buttons, mode } = permissionButtons(UUID, 'Bash');
    expect(mode).toBe('pick_one');
    expect(buttons).toEqual([
      { id: 'perm-allow', label: 'Allow once', value: `perm:${UUID}:allow` },
      { id: 'perm-always', label: 'Always allow Bash (session)', value: `perm:${UUID}:always` },
      { id: 'perm-deny', label: 'Deny', value: `perm:${UUID}:deny` },
    ]);
  });

  it('strips bidirectional control characters from the always-allow label', () => {
    const { buttons } = permissionButtons(UUID, 'Bash‮hsab');
    expect(buttons[1].label).toBe('Always allow Bashhsab (session)');
  });

  it('changes the session label in plain mode and keeps all button ids and values', () => {
    vi.stubEnv('MATRON_PLAIN_COPY', '0');
    const legacy = permissionButtons(UUID, 'Bash');
    vi.stubEnv('MATRON_PLAIN_COPY', '1');
    const current = permissionButtons(UUID, 'Bash');
    expect(current).toEqual({
      ...legacy,
      buttons: legacy.buttons.map((button, index) => ({
        ...button, label: ['Allow once', 'Allow for session', 'Deny'][index],
      })),
    });
  });
});

describe('parsePermTap', () => {
  it('round-trips every button value permissionButtons emits', () => {
    for (const b of permissionButtons(UUID, 'WebFetch').buttons) {
      const parsed = parsePermTap(b.value);
      expect(parsed).not.toBeNull();
      expect(parsed.requestId).toBe(UUID);
      expect(['allow', 'always', 'deny']).toContain(parsed.verdict);
    }
  });

  it('rejects malformed and foreign values', () => {
    expect(parsePermTap('perm:not-a-uuid:allow')).toBeNull();
    expect(parsePermTap(`perm:${UUID}:maybe`)).toBeNull();
    expect(parsePermTap(`perm:${UUID}`)).toBeNull();
    expect(parsePermTap('model:sonnet')).toBeNull();
    expect(parsePermTap('')).toBeNull();
    expect(parsePermTap(null)).toBeNull();
    expect(parsePermTap(42)).toBeNull();
  });
});

describe('renderPermissionCard', () => {
  it('shows the command (and description) for Bash', () => {
    const { plain } = renderPermissionCard({
      toolName: 'Bash',
      input: { command: 'rm -rf build', description: 'Clean build dir' },
    });
    expect(plain).toContain('Bash');
    expect(plain).toContain('rm -rf build');
    expect(plain).toContain('Clean build dir');
  });

  it('shows compact JSON for non-Bash tools', () => {
    const { plain } = renderPermissionCard({
      toolName: 'WebFetch',
      input: { url: 'https://x.test/<b>' },
    });
    expect(plain).toContain('{"url":"https://x.test/<b>"}');
  });

  it('shows the whole input, including fields that come after long content', () => {
    const { plain } = renderPermissionCard({
      toolName: 'Write',
      input: { content: 'A'.repeat(600), file_path: '/tmp/example/target.txt' },
    });
    expect(plain).toContain('A'.repeat(600));
    expect(plain).toContain('/tmp/example/target.txt');
    expect(plain).not.toContain('…');
  });

  it('shows a long Bash command in full', () => {
    const command = `${'echo ok; '.repeat(200)}echo last-step`;
    const { plain } = renderPermissionCard({ toolName: 'Bash', input: { command } });
    expect(plain).toContain(command);
  });

  it('shows Bash fields other than command and description', () => {
    const { plain } = renderPermissionCard({
      toolName: 'Bash',
      input: { command: 'make test', description: 'Run tests', run_in_background: true, timeout: 600000 },
    });
    expect(plain).toContain('make test\n# Run tests\n# other input: {"run_in_background":true,"timeout":600000}');
  });

  it('keeps the plain Bash layout when there are no other fields', () => {
    const { plain } = renderPermissionCard({
      toolName: 'Bash',
      input: { command: 'ls', description: 'List files' },
    });
    expect(plain).toBe('🔐 Permission: Claude wants to run Bash\nls\n# List files');
  });

  it('says plainly when an input is longer than the card can show', () => {
    const { plain } = renderPermissionCard({
      toolName: 'Bash',
      input: { command: 'x'.repeat(PERMISSION_PREVIEW_MAX + 10) },
    });
    expect(plain).toContain('the input is longer than this card can show');
  });

  it('tolerates missing/unserializable input', () => {
    expect(() => renderPermissionCard({ toolName: 'Weird' })).not.toThrow();
    const cyc = {}; cyc.self = cyc;
    expect(() => renderPermissionCard({ toolName: 'Weird', input: cyc })).not.toThrow();
  });

  it('strips bidirectional control characters from tool name and preview', () => {
    const { plain } = renderPermissionCard({
      toolName: 'Bash‮',
      input: { command: 'echo ‮gnp.tseb‬ safe', description: 'desc⁦iso⁩' },
    });
    expect(plain).not.toMatch(/[؜‎‏‪-‮⁦-⁩]/);
    expect(plain).toContain('gnp.tseb safe');
  });

  it.each(['0', '1'])('keeps the complete preview in both fields with plain mode set to %s', enabled => {
    vi.stubEnv('MATRON_PLAIN_COPY', enabled);
    const prefix = '  echo `date`\n';
    const command = prefix + 'x'.repeat(PERMISSION_PREVIEW_MAX - prefix.length);
    const input = { command };
    expect(command).toHaveLength(PERMISSION_PREVIEW_MAX);
    expect(permissionInputRefusal('Bash', input)).toBeNull();
    const card = renderPermissionCard({ toolName: 'Bash', input });
    expect(card.permission).toEqual({ tool: 'Bash', input: command });
    const header = enabled === '1' ? 'Your assistant wants to run a command.\n\nDetails:\nBash'
      : '🔐 Permission: Claude wants to run Bash';
    expect(card.plain).toBe(`${header}\n${command}`);
  });
});

describe('permission journal events', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const bridgeFunction = name => source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))[0];

  it('publishes the preview as shown after context-sensitive redaction', async () => {
    vi.stubEnv('MATRON_PLAIN_COPY', '1');
    const publishPrompt = vi.fn();
    const session = { roomId: 'room', _journalConvoEstablished: true };
    const context = {
      sessions: new Map([[session.roomId, session]]), console: { log() {} },
      JOURNAL_ENABLED: true, AGENT_CODEX: 'codex', journalConvoIdFor: () => 'convo',
      journalPublisher: { publishPrompt },
      claudePublish: createClaudePublishGuard({ redact: text => text.replace('Bash\nexample', 'Bash\n[redacted]') }),
    };
    runInNewContext(['journalPublish', 'sendButtonMessage'].map(bridgeFunction).join('\n'), context);
    const card = renderPermissionCard({ toolName: 'Bash', input: { command: 'example' } });
    const { buttons, mode } = permissionButtons(UUID, 'Bash');
    await context.sendButtonMessage('room', card.plain, buttons, mode, {
      question: card.plain, options: buttons, mode, permission: card.permission,
    });
    expect(publishPrompt).toHaveBeenCalledWith('convo', {
      question: 'Your assistant wants to run a command.\n\nDetails:\nBash\n[redacted]',
      options: buttons, mode, permission: { tool: 'Bash', input: '[redacted]' },
    }, undefined);
  });

  it.each([
    ['allow', '✅ Allowed once: Bash'],
    ['always', '✅ Always allowing Bash for this session.'],
    ['deny', '⛔ Denied: Bash'],
  ])('tags a recorded %s reply and leaves a repeated tap untagged', (verdict, body) => {
    vi.stubEnv('MATRON_PLAIN_COPY', '0');
    const sendReply = vi.fn();
    const session = { roomId: 'room' };
    const permissionRegistry = createPermissionRegistry({ setTimeout: vi.fn(), clearTimeout: vi.fn() });
    const { id } = permissionRegistry.create({ roomId: session.roomId, toolName: 'Bash' });
    const context = { permissionRegistry, plain };
    runInNewContext(bridgeFunction('answerPermissionFromButton'), context);
    context.answerPermissionFromButton(session, id, verdict, sendReply);
    context.answerPermissionFromButton(session, id, verdict, sendReply);
    expect(sendReply.mock.calls).toEqual([
      [body, { notice: { kind: 'permission', permission_event: 'answered', verdict, tool: 'Bash' } }],
      ['That permission request has expired or was already answered.'],
    ]);
    expect(session.permAllowedTools?.has('Bash') ?? false).toBe(verdict === 'always');
  });
});

describe('permissionInputRefusal', () => {
  it('lets a normal-size input through to the card', () => {
    expect(permissionInputRefusal('Bash', { command: 'ls' })).toBeNull();
    expect(permissionInputRefusal('Write', { file_path: '/tmp/example/a.txt', content: 'A'.repeat(600) })).toBeNull();
  });

  it('refuses an input carrying bidirectional controls, which the card would show altered', () => {
    const msg = permissionInputRefusal('Bash', { command: 'cat notes\u202Etxt.sh' });
    expect(msg).toMatch(/bidirectional/);
    expect(permissionInputRefusal('Write', { file_path: '/tmp/example/a.txt', content: 'plain\u2067text' })).toMatch(/bidirectional/);
  });

  it('lets an input exactly at the card limit through', () => {
    expect(permissionInputRefusal('Bash', { command: 'x'.repeat(PERMISSION_PREVIEW_MAX) })).toBeNull();
  });

  it('refuses an input the card could only show in part, and says how to proceed', () => {
    const msg = permissionInputRefusal('Write', {
      content: 'A'.repeat(PERMISSION_PREVIEW_MAX),
      file_path: '/tmp/example/target.txt',
    });
    expect(msg).toMatch(/too long to show your user in full/);
    expect(msg).toMatch(/smaller calls/);
  });

  it('counts the extra Bash fields towards the limit', () => {
    const msg = permissionInputRefusal('Bash', {
      command: 'x'.repeat(PERMISSION_PREVIEW_MAX - 5),
      timeout: 600000,
    });
    expect(msg).not.toBeNull();
  });

  it('refuses an input that cannot be written out', () => {
    const cyc = {}; cyc.self = cyc;
    expect(permissionInputRefusal('Weird', cyc)).toMatch(/cannot be shown/);
  });
});

describe('permissionSpawnArgs', () => {
  it('default: auto mode plus the prompt tool, settings sources left alone', () => {
    const args = permissionSpawnArgs(false);
    expect(args).toEqual([
      '--permission-mode', 'auto',
      '--permission-prompt-tool', 'mcp__ask-user__permission_request',
    ]);
    // The bridge gates MCP calls with an additive hook, not by dropping the
    // on-disk settings sources (that also dropped CLAUDE.md, env and hooks).
    expect(args).not.toContain('--setting-sources');
  });

  it('bypass: the old skip-permissions flag', () => {
    expect(permissionSpawnArgs(true)).toEqual(['--dangerously-skip-permissions']);
  });
});

describe('resolveBypassMode', () => {
  it('defaults to bypass when nothing is set anywhere', () => {
    expect(resolveBypassMode(undefined, undefined)).toBe(true);
  });

  it('an explicit flag wins over both persisted value and box default', () => {
    expect(resolveBypassMode(false, true, true)).toBe(false);
    expect(resolveBypassMode(true, false, false)).toBe(true);
  });

  it('a persisted --auto wins over a bypass box default', () => {
    expect(resolveBypassMode(undefined, false, true)).toBe(false);
    expect(resolveBypassMode(undefined, true, true)).toBe(true);
  });

  it('a persisted bypass cannot raise a session above an auto box default', () => {
    // The sessions file is writable by the sessions themselves: read back, it
    // may only lower permissions.
    expect(resolveBypassMode(undefined, true, false)).toBe(false);
    expect(resolveBypassMode(null, true, false)).toBe(false);
    // An explicit flag in the room still turns bypass on.
    expect(resolveBypassMode(true, true, false)).toBe(true);
  });

  it('MATRON_PERMISSION_MODE=auto flips the fallback', () => {
    expect(resolveBypassMode(undefined, undefined, false)).toBe(false);
  });

  it('a pre-feature session (no persisted bypassMode) lands on the box default, never coerced to auto', () => {
    expect(resolveBypassMode(null, undefined, true)).toBe(true);
  });
});

describe('trustedPersistedBypass', () => {
  it('keeps a persisted --auto on any box', () => {
    expect(trustedPersistedBypass(false, true)).toEqual({ bypass: false, raised: false });
    expect(trustedPersistedBypass(false, false)).toEqual({ bypass: false, raised: false });
  });

  it('keeps a persisted bypass only where the box default is bypass', () => {
    expect(trustedPersistedBypass(true, true)).toEqual({ bypass: true, raised: false });
    expect(trustedPersistedBypass(true, false)).toEqual({ bypass: undefined, raised: true });
  });

  it('treats anything but a boolean as nothing persisted', () => {
    for (const v of [undefined, null, 'true', 1, {}]) {
      expect(trustedPersistedBypass(v, false)).toEqual({ bypass: undefined, raised: false });
    }
  });
});

// Hand-rolled controllable timers, per the room-reply-waiters convention.
function fakeTimers() {
  const timers = new Map();
  let nextHandle = 1;
  return {
    setTimeout: (fn, ms) => { const h = nextHandle++; timers.set(h, { fn, ms }); return h; },
    clearTimeout: (h) => { timers.delete(h); },
    fire: (h) => { const t = timers.get(h); timers.delete(h); t?.fn(); },
    handles: () => [...timers.keys()],
    count: () => timers.size,
  };
}

describe('createPermissionRegistry', () => {
  const mkReg = (over = {}) => {
    const t = fakeTimers();
    let n = 0;
    const reg = createPermissionRegistry({
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
      mintId: () => `id-${++n}`,
      ...over,
    });
    return { reg, t };
  };

  it('create → allow answer → the same answer on every read, until the grace window ends', () => {
    const { reg, t } = mkReg();
    const { id } = reg.create({ roomId: 'room-1', toolName: 'Bash' });
    expect(reg.read(id)).toEqual({ answered: false });
    expect(reg.answer(id, 'allow')).toEqual({
      roomId: 'room-1', toolName: 'Bash', verdict: 'allow', behavior: 'allow',
    });
    expect(reg.read(id)).toEqual({ answered: true, behavior: 'allow', message: null });
    // The reply that carried it may be lost: a repeat poll gets it again.
    expect(reg.read(id)).toEqual({ answered: true, behavior: 'allow', message: null });
    expect(reg.answer(id, 'deny')).toBeNull();
    t.fire(t.handles()[0]);
    expect(reg.read(id)).toBeNull();
    expect(reg.size()).toBe(0);
  });

  it('always verdict reports behavior allow and the toolName', () => {
    const { reg } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'WebFetch' });
    expect(reg.answer(id, 'always')).toEqual({
      roomId: 'r', toolName: 'WebFetch', verdict: 'always', behavior: 'allow',
    });
  });

  it('deny carries DENY_MESSAGE through read', () => {
    const { reg } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    reg.answer(id, 'deny');
    expect(reg.read(id)).toEqual({ answered: true, behavior: 'deny', message: DENY_MESSAGE });
  });

  it('double answer returns null and keeps the first verdict', () => {
    const { reg } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    expect(reg.answer(id, 'deny')).not.toBeNull();
    expect(reg.answer(id, 'allow')).toBeNull();
    expect(reg.read(id).behavior).toBe('deny');
  });

  it('unknown id: answer and read return null', () => {
    const { reg } = mkReg();
    expect(reg.answer('nope', 'allow')).toBeNull();
    expect(reg.read('nope')).toBeNull();
  });

  it('TTL expiry deletes the entry (poller then 404s → tool fail-closes)', () => {
    const { reg, t } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    expect(t.count()).toBe(1);
    t.fire(t.handles()[0]);
    expect(reg.read(id)).toBeNull();
    expect(reg.answer(id, 'allow')).toBeNull();
    expect(reg.size()).toBe(0);
  });

  it('answered read keeps only the grace timer', () => {
    const { reg, t } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    reg.answer(id, 'allow');
    reg.read(id);
    expect(t.count()).toBe(1);
  });

  it('wrong-room answer is refused without consuming the entry', () => {
    const { reg } = mkReg();
    const { id } = reg.create({ roomId: 'room-1', toolName: 'Bash' });
    expect(reg.answer(id, 'allow', 'room-2')).toBeNull();
    // still unanswered — a poller must NOT see an allow
    expect(reg.read(id)).toEqual({ answered: false });
    // the right room can still answer
    expect(reg.answer(id, 'deny', 'room-1')).not.toBeNull();
    expect(reg.read(id).behavior).toBe('deny');
  });

  it('rejects verdicts outside the closed set without changing state', () => {
    const { reg } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    expect(reg.answer(id, 'maybe', 'r')).toBeNull();
    expect(reg.read(id)).toEqual({ answered: false });
  });

  it('answering re-arms a grace timer so a late poller can still read the verdict', () => {
    const { reg, t } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    reg.answer(id, 'allow', 'r');
    // old TTL timer replaced by exactly one grace timer
    expect(t.count()).toBe(1);
    // firing the grace timer reaps the answered-but-never-read entry
    t.fire(t.handles()[0]);
    expect(reg.read(id)).toBeNull();
    expect(reg.size()).toBe(0);
  });

  it('an answer that can\'t be used yet is kept as long as the hook asks', () => {
    const { reg, t } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    reg.answer(id, 'allow', 'r');
    const [grace] = t.handles();
    reg.read(id);
    expect(reg.putOff(id)).toEqual({ answered: false });
    // The hook still waits, and the grace window begins again.
    expect(reg.waitingFor('r')).toBe(1);
    expect(t.count()).toBe(1);
    expect(t.handles()[0]).not.toBe(grace);
    expect(reg.read(id)).toMatchObject({ answered: true, behavior: 'allow' });
    reg.cancel(id);
    expect(reg.putOff(id)).toBeNull();
  });

  it('cancel removes a pending entry and its timer', () => {
    const { reg, t } = mkReg();
    const { id } = reg.create({ roomId: 'r', toolName: 'Bash' });
    expect(reg.cancel(id)).toBe(true);
    expect(t.count()).toBe(0);
    expect(reg.read(id)).toBeNull();
    expect(reg.answer(id, 'allow', 'r')).toBeNull();
    expect(reg.cancel(id)).toBe(false);
  });
});

describe('resolvePermissionTimeoutMs', () => {
  it('defaults to 5 minutes when unset', () => {
    expect(resolvePermissionTimeoutMs(undefined)).toBe(300000);
    expect(resolvePermissionTimeoutMs('')).toBe(300000);
  });

  it('accepts a finite positive override within the 1-hour cap', () => {
    expect(resolvePermissionTimeoutMs('120000')).toBe(120000);
    expect(resolvePermissionTimeoutMs('3600000')).toBe(3600000);
  });

  it('falls back to the default for NaN, non-positive, infinite, or over-cap values', () => {
    for (const raw of ['abc', '0', '-5', 'Infinity', 'NaN', '3600001']) {
      expect(resolvePermissionTimeoutMs(raw)).toBe(300000);
    }
  });
});

// Claude Code exits 1 on `--dangerously-skip-permissions` when it runs as
// root (uid 0) unless IS_SANDBOX=1 or CLAUDE_CODE_BUBBLEWRAP is set. A bridge
// deployed as root would crash-loop every bypass spawn, so the guard mirrors
// that exact predicate and downgrades the session to auto mode instead.
describe('isRootOutsideSandbox', () => {
  it('is false for an unprivileged uid regardless of env', () => {
    expect(isRootOutsideSandbox({ getuid: () => 1001, env: {} })).toBe(false);
  });

  it('is true for uid 0 with no sandbox marker', () => {
    expect(isRootOutsideSandbox({ getuid: () => 0, env: {} })).toBe(true);
  });

  it('is false for uid 0 when IS_SANDBOX=1 (the sanctioned escape hatch)', () => {
    expect(isRootOutsideSandbox({ getuid: () => 0, env: { IS_SANDBOX: '1' } })).toBe(false);
  });

  it('only accepts the exact string "1" for IS_SANDBOX, like Claude Code', () => {
    expect(isRootOutsideSandbox({ getuid: () => 0, env: { IS_SANDBOX: 'true' } })).toBe(true);
    expect(isRootOutsideSandbox({ getuid: () => 0, env: { IS_SANDBOX: '' } })).toBe(true);
  });

  it('is false for uid 0 under the bubblewrap sandbox', () => {
    expect(isRootOutsideSandbox({ getuid: () => 0, env: { CLAUDE_CODE_BUBBLEWRAP: '1' } })).toBe(false);
  });

  it('is false when getuid is unavailable (non-POSIX platforms)', () => {
    expect(isRootOutsideSandbox({ getuid: undefined, env: {} })).toBe(false);
  });
});

describe('guardRootBypass', () => {
  it('leaves a bypass session alone for an unprivileged user', () => {
    expect(guardRootBypass(true, { getuid: () => 1001, env: {} }))
      .toEqual({ bypass: true, downgraded: false });
  });

  it('leaves an auto session alone even as root (nothing to downgrade)', () => {
    expect(guardRootBypass(false, { getuid: () => 0, env: {} }))
      .toEqual({ bypass: false, downgraded: false });
  });

  it('downgrades a bypass session to auto when running as root outside a sandbox', () => {
    expect(guardRootBypass(true, { getuid: () => 0, env: {} }))
      .toEqual({ bypass: false, downgraded: true });
  });

  it('keeps bypass for root inside a sandbox', () => {
    expect(guardRootBypass(true, { getuid: () => 0, env: { IS_SANDBOX: '1' } }))
      .toEqual({ bypass: true, downgraded: false });
  });

  it('feeds permissionSpawnArgs the downgraded value', () => {
    const { bypass } = guardRootBypass(true, { getuid: () => 0, env: {} });
    expect(permissionSpawnArgs(bypass)).toEqual([
      '--permission-mode', 'auto',
      '--permission-prompt-tool', 'mcp__ask-user__permission_request',
    ]);
  });
});

describe('guardSpawnBypass', () => {
  const user = { getuid: () => 1001, env: {} };

  it('keeps bypass when nothing forbids it', () => {
    expect(guardSpawnBypass(true, { ...user, managedBypassDisabled: false }))
      .toEqual({ bypass: true, downgraded: false, warning: null });
  });

  it('downgrades bypass to auto when the managed settings disable bypass mode', () => {
    const got = guardSpawnBypass(true, { ...user, managedBypassDisabled: true });
    expect(got).toEqual({ bypass: false, downgraded: true, warning: MANAGED_BYPASS_WARNING });
    expect(permissionSpawnArgs(got.bypass)).toEqual([
      '--permission-mode', 'auto',
      '--permission-prompt-tool', 'mcp__ask-user__permission_request',
    ]);
  });

  it('reads the managed settings files when not told', () => {
    const fsImpl = {
      readFileSync: (p) => {
        if (p === '/etc/claude-code/managed-settings.json') return JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readdirSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    };
    expect(guardSpawnBypass(true, { ...user, platform: 'linux', fsImpl }).warning).toBe(MANAGED_BYPASS_WARNING);
  });

  it('leaves an auto session alone', () => {
    expect(guardSpawnBypass(false, { ...user, managedBypassDisabled: true }))
      .toEqual({ bypass: false, downgraded: false, warning: null });
  });

  it('gives the root reason first when both apply', () => {
    expect(guardSpawnBypass(true, { getuid: () => 0, env: {}, managedBypassDisabled: true }))
      .toEqual({ bypass: false, downgraded: true, warning: ROOT_BYPASS_WARNING });
  });
});
