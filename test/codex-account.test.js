import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { codexAccountIdentity, codexLimitLines, codexSessionOptions, createCodexAccountReader, withCodexAppServer } from '../lib/codex-account.js';
import { handlePickerValue } from '../lib/picker-dispatch.js';

const models = [{ model: 'gpt-test', displayName: 'Test model', isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }];

function fakeServer(handler) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  const messages = [];
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().trim().split('\n')) {
      const message = JSON.parse(line);
      messages.push(message);
      if (message.id && message.method) queueMicrotask(() => handler(message, child));
    }
  });
  return { child, messages, spawnImpl: vi.fn(() => child) };
}

describe('Codex account stdio transport', () => {
  it('initializes before queries, correlates out-of-order split replies, and closes the child', async () => {
    const harness = fakeServer((message, child) => {
      const result = { id: message.id, result: { method: message.method } };
      if (message.method === 'initialize') child.stdout.write(JSON.stringify(result) + '\n');
      if (message.method === 'model/list') {
        setTimeout(() => child.stdout.write(JSON.stringify(result) + '\n'), 5);
      }
      if (message.method === 'account/rateLimits/read') {
        const text = JSON.stringify(result);
        child.stdout.write(text.slice(0, 12));
        child.stdout.write(text.slice(12) + '\n');
      }
    });
    const results = await withCodexAppServer(request => Promise.all([
      request('model/list'), request('account/rateLimits/read'),
    ]), harness);
    expect(results.map(r => r.method)).toEqual(['model/list', 'account/rateLimits/read']);
    expect(harness.messages.map(m => m.method)).toEqual(['initialize', 'initialized', 'model/list', 'account/rateLimits/read']);
    expect(harness.child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(harness.spawnImpl.mock.calls[0][1]).toEqual(['app-server', '--listen', 'stdio://']);
  });

  it('takes a reply over the default size only when asked to', async () => {
    const large = 'x'.repeat(4 * 1024 * 1024);
    const serve = () => fakeServer((message, child) => {
      if (message.id == null) return;
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id: message.id, result: message.method === 'initialize' ? {} : large }) + '\n'));
    });
    await expect(withCodexAppServer(request => request('any'), { spawnImpl: serve().spawnImpl }))
      .rejects.toThrow('size limit');
    await expect(withCodexAppServer(request => request('any'), { spawnImpl: serve().spawnImpl, maxBuffer: 5 * 1024 * 1024 }))
      .resolves.toHaveLength(large.length);
  });

  it('rejects a hung server within the timeout', async () => {
    const harness = fakeServer(() => {});
    await expect(withCodexAppServer(() => {}, { ...harness, timeoutMs: 10 })).rejects.toThrow('timed out');
    expect(harness.child.kill).toHaveBeenCalled();
  });

  it('does not leak server error data or diagnostics', async () => {
    const harness = fakeServer((message, child) => {
      child.stderr.write('private account diagnostic');
      child.stdout.write(JSON.stringify({ id: message.id, error: { message: 'private account diagnostic' } }) + '\n');
    });
    await expect(withCodexAppServer(() => {}, harness)).rejects.toThrow('Check CLI login');
  });

  it('rejects early process exit instead of hanging', async () => {
    const harness = fakeServer((_message, child) => child.emit('close', 1));
    await expect(withCodexAppServer(() => {}, harness)).rejects.toThrow('exited before responding');
  });
});

describe('Codex account metadata', () => {
  it('uses all quota buckets, real durations, zero usage, and seconds-based resets', () => {
    const rateLimits = { primary: { usedPercent: 99, windowDurationMins: 300 } };
    const lines = codexLimitLines({ rateLimits, rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1789230818 }, secondary: null },
      special: { limitName: 'Special', primary: { usedPercent: 25, windowDurationMins: 300 } },
    } });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ id: 'codex:codex:primary', label: 'Codex · Weekly', percent: 0, resets_at: '2026-09-12T16:33:38.000Z' });
    expect(lines[1]).toMatchObject({ label: 'Special · 5-hour', percent: 25 });
    expect(lines[1]).not.toHaveProperty('resets_at');
    expect(codexLimitLines({ rateLimits })[0].percent).toBe(99);
    expect(codexLimitLines({ rateLimits: { primary: { usedPercent: 24.75 } } })[0].percent).toBe(25);
    expect(codexLimitLines({ rateLimits: { primary: { usedPercent: null } } })).toEqual([]);
  });

  it('paginates models, coalesces reads, resolves project config, and isolates account failures', async () => {
    const request = vi.fn(async (method, params) => {
      if (method === 'model/list') return params.cursor ? { data: [{ model: 'gpt-other' }], nextCursor: null } : { data: models, nextCursor: 'next' };
      if (method === 'config/read') return { config: { model: 'gpt-test', model_reasoning_effort: 'high', privateSetting: 'must not escape' } };
      throw new Error('No subscription data');
    });
    const query = vi.fn(callback => callback(request));
    const reader = createCodexAccountReader({ query });
    const [first, second] = await Promise.all([reader.read('/repo'), reader.read('/repo')]);
    expect(first).toBe(second);
    expect(query).toHaveBeenCalledTimes(1);
    expect(first.models).toHaveLength(2);
    expect(first.model).toBe('gpt-test');
    expect(first.effort).toBe('high');
    expect(first.limitsError).toBe('No subscription data');
    expect(JSON.stringify(first)).not.toContain('must not escape');
    expect(request).toHaveBeenCalledWith('config/read', { cwd: '/repo', includeLayers: false });
    await reader.read('/repo');
    expect(query).toHaveBeenCalledTimes(1);
    await reader.read('/repo', { force: true });
    expect(query).toHaveBeenCalledTimes(2);
    await reader.read('/other');
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('a forced read waits for an unforced read in flight, then reads again', async () => {
    const releases = [];
    const query = vi.fn(() => new Promise(resolve => releases.push(resolve)));
    const reader = createCodexAccountReader({ query });
    const unforced = reader.read('/repo');
    const forced = reader.read('/repo', { force: true });
    expect(query).toHaveBeenCalledTimes(1);
    releases[0]({ limits: ['old'] });
    await unforced;
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    // A second forced caller shares the forced read already in flight.
    const forcedToo = reader.read('/repo', { force: true });
    expect(query).toHaveBeenCalledTimes(2);
    releases[1]({ limits: ['new'] });
    expect((await forced).limits).toEqual(['new']);
    expect((await forcedToo).limits).toEqual(['new']);
  });

  it('reads the Codex login with the limits, copying only id, email and plan', async () => {
    const request = vi.fn(async (method) => {
      if (method === 'model/list') return { data: [], nextCursor: null };
      if (method === 'account/read') {
        return {
          account: { type: 'chatgpt', email: 'carol@example.com', planType: 'pro', workspaceName: 'Example' },
          requiresOpenaiAuth: true,
          workspaceRouting: { chatgptAccountId: 'acct-1', backendOrigin: 'https://example.com', accountRoutingOverride: 'NO_CONSTRAINT' },
        };
      }
      if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 10080 } } };
      return {};
    });
    const reader = createCodexAccountReader({ query: callback => callback(request) });
    const value = await reader.read('/repo');
    expect(value.account).toEqual({ id: 'acct-1', email: 'carol@example.com', plan: 'pro' });
    expect(request).toHaveBeenCalledWith('account/read', {});
    // A failing account read costs only the account.
    request.mockImplementation(async (method) => {
      if (method === 'account/read') throw new Error('nope');
      if (method === 'model/list') return { data: [], nextCursor: null };
      if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 5 } } };
      return {};
    });
    const again = await reader.read('/repo', { force: true });
    expect(again.account).toBeNull();
    expect(again.limits).toHaveLength(1);
  });

  it('codexAccountIdentity: ChatGPT logins only, bounded fields', () => {
    expect(codexAccountIdentity({ account: { type: 'chatgpt', email: 'carol@example.com', planType: 'plus' } }))
      .toEqual({ email: 'carol@example.com', plan: 'plus' });
    expect(codexAccountIdentity({ account: { type: 'apiKey' } })).toBeNull();
    expect(codexAccountIdentity({ account: null })).toBeNull();
    expect(codexAccountIdentity({ account: { type: 'chatgpt', email: null, planType: 'plus' } })).toBeNull();
    expect(codexAccountIdentity({ account: { type: 'chatgpt', email: 'x'.repeat(300) }, workspaceRouting: { chatgptAccountId: 'acct-2' } }))
      .toEqual({ id: 'acct-2' });
    expect(codexAccountIdentity(undefined)).toBeNull();
  });

  it('caches failures briefly and retries after expiry', async () => {
    let now = 100;
    const query = vi.fn(async () => { throw new Error('private diagnostic'); });
    const reader = createCodexAccountReader({ query, now: () => now, ttlMs: 50 });
    const first = await reader.read('/repo');
    expect(first.modelsError).toContain('unavailable');
    expect(JSON.stringify(first)).not.toContain('private diagnostic');
    await reader.read('/repo');
    expect(query).toHaveBeenCalledTimes(1);
    now += 51;
    await reader.read('/repo');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('offers model-specific efforts and dispatches only advertised Codex picker values', () => {
    const session = { agent: 'codex', codex: { model: 'gpt-test', effort: 'high' }, _codexMetadata: { models } };
    const options = codexSessionOptions(session);
    expect(options.effortLevels.map(e => e.value)).toEqual(['low', 'high', 'default']);
    const applyModelSwitch = vi.fn();
    const switchEffortInSession = vi.fn();
    const deps = { applyModelSwitch, switchEffortInSession };
    expect(handlePickerValue('model:gpt-test', 'room', session, deps)).toBe(true);
    expect(handlePickerValue('model:sonnet', 'room', session, deps)).toBe(false);
    expect(handlePickerValue('model:gpt-unlisted', 'room', session, deps)).toBe(false);
    expect(handlePickerValue('effort:high', 'room', session, deps)).toBe(true);
    expect(handlePickerValue('effort:ultra', 'room', session, deps)).toBe(false);
    expect(applyModelSwitch).toHaveBeenCalledTimes(1);
    expect(switchEffortInSession).toHaveBeenCalledTimes(1);
  });

  it('offers restricted models with a key configured, but never to the Coordinator', () => {
    const prev = process.env.ABLITERATION_API_KEY;
    try {
      process.env.ABLITERATION_API_KEY = 'ak-test';
      const base = { agent: 'codex', codex: { model: 'gpt-test', transport: 'app-server' }, _codexMetadata: { models } };
      expect(codexSessionOptions(base).modelOptions.map(o => o.value)).toContain('arlen-1');
      // The legacy exec adapter has no transport marker and cannot select a provider.
      expect(codexSessionOptions({ ...base, codex: { model: 'gpt-test' } }).modelOptions.map(o => o.value)).not.toContain('arlen-1');
      expect(codexSessionOptions({ ...base, coordinator: true }).modelOptions.map(o => o.value)).not.toContain('arlen-1');
    } finally {
      if (prev === undefined) delete process.env.ABLITERATION_API_KEY; else process.env.ABLITERATION_API_KEY = prev;
    }
  });

  it('adds DeepSeek models to the picker only when a DeepInfra key is configured', () => {
    const session = { agent: 'codex', codex: { model: 'gpt-test' }, _codexMetadata: { models } };
    const prev = process.env.DEEPINFRA_API_KEY;
    const prevFile = process.env.DEEPINFRA_API_KEY_FILE;
    try {
      delete process.env.DEEPINFRA_API_KEY;
      delete process.env.DEEPINFRA_API_KEY_FILE;
      const without = codexSessionOptions(session).modelOptions.map(o => o.value);
      expect(without.some(v => v.startsWith('deepseek-ai/'))).toBe(false);

      process.env.DEEPINFRA_API_KEY = 'sk-test';
      const withKey = codexSessionOptions(session).modelOptions;
      expect(withKey.map(o => o.value)).toContain('deepseek-ai/DeepSeek-V4.1-Flash');
      // Config default stays last.
      expect(withKey.at(-1).value).toBe('default');
    } finally {
      if (prev === undefined) delete process.env.DEEPINFRA_API_KEY; else process.env.DEEPINFRA_API_KEY = prev;
      if (prevFile === undefined) delete process.env.DEEPINFRA_API_KEY_FILE; else process.env.DEEPINFRA_API_KEY_FILE = prevFile;
    }
  });
});

describe('Codex login health readings', () => {
  it.each([
    [-32600, 'codex account authentication required to read rate limits', 'logged_out'],
    [-32603, 'failed to fetch codex rate limits: 401 Unauthorized', 'expired'],
    [-32603, 'network timeout', null],
  ])('classifies RPC failure %s (%s)', async (code, message, kind) => {
    const harness = fakeServer((request, child) => {
      const reply = request.method === 'account/rateLimits/read'
        ? { error: { code, message: message + ' private diagnostic' } }
        : { result: request.method === 'model/list' ? { data: [] } : {} };
      child.stdout.write(JSON.stringify({ id: request.id, ...reply }) + '\n');
    });
    const reader = createCodexAccountReader({ query: cb => withCodexAppServer(cb, harness) });
    const value = await reader.read('/repo');
    expect(value.limitsAuth).toBe(kind);
    expect(JSON.stringify(value)).not.toContain('private diagnostic');
  });
  it('recognizes absent login and excludes non-subscription accounts', async () => {
    const read = account => createCodexAccountReader({ query: cb => cb(async method =>
      method === 'account/read' ? account : { data: [] }) }).read('/repo');
    expect(await read({ account: null, requiresOpenaiAuth: true })).toMatchObject({ limitsAuth: 'logged_out' });
    expect(await read({ account: { type: 'apiKey' } })).toMatchObject({ nonSubscription: true });
  });
  it('reports a dead token as expired even when account/read names no account', async () => {
    const harness = fakeServer((request, child) => {
      const reply = request.method === 'account/rateLimits/read'
        ? { error: { code: -32603, message: 'failed to fetch codex rate limits: 401 Unauthorized' } }
        : { result: request.method === 'model/list' ? { data: [] }
          : request.method === 'account/read' ? { account: null, requiresOpenaiAuth: true } : {} };
      child.stdout.write(JSON.stringify({ id: request.id, ...reply }) + '\n');
    });
    const value = await createCodexAccountReader({ query: cb => withCodexAppServer(cb, harness) }).read('/repo');
    expect(value.limitsAuth).toBe('expired');
  });
});

it('names the local Codex reset while retaining the exact instant', () => {
  const resetsAt = Date.parse('2026-12-26T23:15Z') / 1000;
  const [line] = codexLimitLines({ rateLimits: { primary: { usedPercent: 70, resetsAt } } }, 'Europe/Berlin');
  expect(line).toMatchObject({ resets_at: '2026-12-26T23:15:00.000Z', resets: 'Dec 27, 2026, 12:15 AM Berlin' });
});
