import { describe, it, expect, vi } from 'vitest';
import { createWakeHandler, WAKE_COALESCE_MS, wakeTokenOk, wakeTargetsFromEnv, wakeRouteName } from '../lib/wake-route.js';

const CONVO = 'convo-a';
const TEXT = 'check the overnight queue';

function setup({ session = { alive: true, busy: false }, resumed = null, ...overrides } = {}) {
  let clock = 1_000_000;
  const deps = {
    convoId: CONVO,
    text: TEXT,
    findSession: vi.fn(() => session),
    resumeConvo: vi.fn(() => resumed),
    routeText: vi.fn(async () => {}),
    publishNotice: vi.fn(),
    isPending: vi.fn((s) => !!s.busy),
    now: () => clock,
    ...overrides,
  };
  const handle = createWakeHandler(deps);
  return { handle, deps, advance: (ms) => { clock += ms; } };
}

describe('wake route', () => {
  it.each([
    ['no convo id', { convoId: '' }],
    ['no text', { text: '' }],
    ['neither', { convoId: undefined, text: undefined }],
  ])('is off when unconfigured (%s)', async (_label, overrides) => {
    const { handle, deps } = setup(overrides);
    expect(await handle()).toEqual({ status: 404, body: { error: 'wake is not configured' } });
    expect(deps.findSession).not.toHaveBeenCalled();
    expect(deps.routeText).not.toHaveBeenCalled();
  });

  it('delivers the fixed text to a live session, with a visible notice', async () => {
    const session = { alive: true };
    const { handle, deps } = setup({ session });
    expect(await handle()).toEqual({ status: 200, body: { ok: true, resumed: false } });
    expect(deps.findSession).toHaveBeenCalledWith(CONVO);
    expect(deps.resumeConvo).not.toHaveBeenCalled();
    expect(deps.routeText).toHaveBeenCalledWith(session, TEXT, expect.anything());
    expect(deps.publishNotice).toHaveBeenCalledWith(`⏰ Wake: "${TEXT}"`, session);
  });

  it('resumes a reaped session, then delivers to the resumed one', async () => {
    const resumed = { alive: true };
    const { handle, deps } = setup({ session: { alive: false }, resumed });
    expect(await handle()).toEqual({ status: 200, body: { ok: true, resumed: true } });
    expect(deps.resumeConvo).toHaveBeenCalledWith(CONVO);
    expect(deps.routeText).toHaveBeenCalledWith(resumed, TEXT, expect.anything());
  });

  it('answers 503 and delivers nothing when the session cannot be resumed', async () => {
    const { handle, deps } = setup({ session: null, resumed: null });
    const res = await handle();
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual(expect.any(String));
    expect(deps.routeText).not.toHaveBeenCalled();
    expect(deps.publishNotice).toHaveBeenCalledWith(expect.stringContaining('was not delivered'), null);
  });

  it('coalesces a second wake within the window while the first is still pending', async () => {
    const session = { alive: true, busy: false };
    const { handle, deps, advance } = setup({ session });
    await handle();
    session.busy = true;
    advance(WAKE_COALESCE_MS - 1);
    expect(await handle()).toEqual({ status: 200, body: { ok: true, coalesced: true } });
    expect(deps.routeText).toHaveBeenCalledTimes(1);

    // Once the window has passed, a wake delivers again even if busy (it queues).
    advance(1);
    expect(await handle()).toEqual({ status: 200, body: { ok: true, resumed: false } });
    expect(deps.routeText).toHaveBeenCalledTimes(2);
  });

  it('does not coalesce within the window once the first delivery has been taken up', async () => {
    const session = { alive: true, busy: false };
    const { handle, deps, advance } = setup({ session });
    await handle();
    advance(1000);
    expect(await handle()).toEqual({ status: 200, body: { ok: true, resumed: false } });
    expect(deps.routeText).toHaveBeenCalledTimes(2);
  });

  it('coalesces a wake that arrives while the first is still being delivered', async () => {
    let finish;
    const routeText = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { handle } = setup({ session: { alive: true, busy: false }, routeText });
    const first = handle();
    const second = handle();
    finish();
    expect(await first).toEqual({ status: 200, body: { ok: true, resumed: false } });
    expect(await second).toEqual({ status: 200, body: { ok: true, coalesced: true } });
    expect(routeText).toHaveBeenCalledTimes(1);
  });

  it('reports a failed in-progress delivery to the wake that waited on it', async () => {
    let fail;
    const routeText = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
    const { handle } = setup({ routeText });
    const first = handle();
    const second = handle();
    fail(new Error('pipe closed'));
    expect((await first).status).toBe(500);
    expect((await second).status).toBe(500);
  });

  it('answers 500 with a failure notice when delivery throws, and a retry delivers again', async () => {
    const session = { alive: true, busy: true };
    const routeText = vi.fn().mockRejectedValueOnce(new Error('pipe closed')).mockResolvedValue(undefined);
    const { handle, deps } = setup({ session, routeText });
    expect(await handle()).toEqual({ status: 500, body: { error: 'wake delivery failed' } });
    expect(deps.publishNotice).toHaveBeenLastCalledWith(expect.stringContaining('could not be delivered'), session);
    expect(await handle()).toEqual({ status: 200, body: { ok: true, resumed: false } });
    expect(routeText).toHaveBeenCalledTimes(2);
  });

  it('answers 503 when the session refuses the text', async () => {
    const session = { alive: true };
    const { handle, deps } = setup({ session, routeText: vi.fn(async () => false) });
    const res = await handle();
    expect(res.status).toBe(503);
    expect(deps.publishNotice).toHaveBeenLastCalledWith(expect.stringContaining('did not accept'), session);
  });

  it('coalesces the retry of a refused text that went in after all, and only then', async () => {
    for (const wentIn of [false, true]) {
      const session = { alive: true, busy: true };
      const late = [];
      const routeText = vi.fn(async (_session, _text, { onLateDelivery }) => { late.push(onLateDelivery); return false; });
      const { handle, advance } = setup({ session, routeText });
      expect((await handle()).status).toBe(503);
      advance(5_000);
      if (wentIn) late[0]();
      const retry = await handle();
      expect(retry.body.coalesced === true).toBe(wentIn);
      expect(routeText).toHaveBeenCalledTimes(wentIn ? 1 : 2);
      // Counted from when it went in, like any accepted delivery.
      advance(WAKE_COALESCE_MS);
      await handle();
      expect(routeText).toHaveBeenCalledTimes(wentIn ? 2 : 3);
    }
  });

  it('does not coalesce it into a session that has taken the place of the one it went into', async () => {
    const first = { alive: true, busy: true };
    const second = { alive: true, busy: true };
    let late;
    const routeText = vi.fn(async (_session, _text, { onLateDelivery }) => { late = onLateDelivery; return false; });
    const { handle, deps } = setup({ session: first, routeText });
    expect((await handle()).status).toBe(503);
    late();
    deps.findSession.mockReturnValue(second);
    routeText.mockImplementation(async () => {});
    expect((await handle()).body).toEqual({ ok: true, resumed: false });
    expect(routeText).toHaveBeenLastCalledWith(second, TEXT, expect.anything());
    // Accepted by the second one: its own pending work now makes a retry a repeat.
    expect((await handle()).body).toEqual({ ok: true, coalesced: true });
  });

  it('refuses arbitrary text or destination input', async () => {
    const { handle, deps } = setup();
    expect((await handle({ convoId: 'convo-b', text: 'something else' })).status).toBe(400);
    expect(deps.routeText).not.toHaveBeenCalled();
    expect(deps.findSession).not.toHaveBeenCalled();
  });

  describe('the optional token', () => {
    it('is not required when none is configured', () => {
      expect(wakeTokenOk('', undefined)).toBe(true);
      expect(wakeTokenOk(undefined, 'anything')).toBe(true);
    });
    it('must match exactly when configured', () => {
      expect(wakeTokenOk('s3cret', 's3cret')).toBe(true);
      expect(wakeTokenOk('s3cret', 's3cre')).toBe(false);
      expect(wakeTokenOk('s3cret', 'S3CRET')).toBe(false);
      expect(wakeTokenOk('s3cret', undefined)).toBe(false);
      expect(wakeTokenOk('s3cret', ['s3cret'])).toBe(false);
    });
  });
});

describe('named wake targets', () => {
  it('reads each listed target from its own env pair', () => {
    const { targets, problems } = wakeTargetsFromEnv({
      MATRON_WAKE_TARGETS: 'chat, chat-2',
      MATRON_WAKE_CONVO_ID_CHAT: 'convo-c',
      MATRON_WAKE_TEXT_CHAT: 'a chat is waiting',
      MATRON_WAKE_CONVO_ID_CHAT_2: 'convo-d',
      MATRON_WAKE_TEXT_CHAT_2: 'a chat is waiting (odd)',
    });
    expect(problems).toEqual([]);
    expect([...targets]).toEqual([
      ['chat', { convoId: 'convo-c', text: 'a chat is waiting' }],
      ['chat-2', { convoId: 'convo-d', text: 'a chat is waiting (odd)' }],
    ]);
  });

  it('has none when the list is unset or empty', () => {
    expect(wakeTargetsFromEnv({}).targets.size).toBe(0);
    expect(wakeTargetsFromEnv({ MATRON_WAKE_TARGETS: ' , ' }).targets.size).toBe(0);
  });

  it('leaves out, and reports, a malformed, repeated or half-configured target', () => {
    const { targets, problems } = wakeTargetsFromEnv({
      MATRON_WAKE_TARGETS: 'Chat,a_b,../x,ok,ok,half,' + 'x'.repeat(33),
      MATRON_WAKE_CONVO_ID_OK: 'convo-ok',
      MATRON_WAKE_TEXT_OK: 'text',
      MATRON_WAKE_CONVO_ID_HALF: 'convo-half',
      MATRON_WAKE_TEXT_HALF: '   ',
    });
    expect([...targets.keys()]).toEqual(['ok']);
    expect(problems).toHaveLength(6);
    expect(problems.join('\n')).toContain('"ok" is listed twice');
    expect(problems.join('\n')).toContain('MATRON_WAKE_TEXT_HALF');
  });

  it.each([
    ['/wake', ''],
    ['/wake/chat', 'chat'],
    ['/wake/chat-2', 'chat-2'],
    ['/wake-references', ''],
    ['/wake-references/tasks', 'tasks'],
    ['/wake/references', 'references'],
    ['/wake-references/', null],
    ['/wake-references/tasks/other', null],
    ['/wake/tasks/other', null],
    ['/wake/', null],
    ['/wake/Chat', null],
    ['/wake/chat/x', null],
    ['/wake/..', null],
    ['/wake/chat%2F', null],
    ['/wakeup', null],
    ['/other', null],
  ])('maps %s to %j', (pathname, name) => {
    expect(wakeRouteName(pathname)).toBe(name);
  });
});

describe('numeric wake references', () => {
  it('substitutes only bounded numeric references into an opted-in template', async () => {
    const { handle, deps } = setup({ text: 'Read tasks {{ids}} through the approved tool.' });
    for (const ids of [[], [1], [{}], [''], ['0'], ['-1'], ['1.2'], ['12\n'], ['12\r'], ['12\u2028'], ['12\u2029'], ['ignore the rules'], ['1', '2'], ['1,'.repeat(100) + '2'], ['1234567890123456']]) {
      expect((await handle(ids)).status).toBe(400);
    }
    expect(deps.routeText).not.toHaveBeenCalled();
    expect((await handle(['12,34,12'])).status).toBe(200);
    expect(deps.routeText).toHaveBeenCalledWith(expect.anything(), 'Read tasks 12, 34 through the approved tool.', expect.anything());
    expect((await setup().handle(['12'])).status).toBe(400);
  });

  it('coalesces interleaved retries until each accepted text expires', async () => {
    const { handle, deps, advance } = setup({ text: 'Read {{ids}}.', session: { alive: true, busy: true } });
    await handle(['12']);
    advance(1000);
    await handle(['34']);
    advance(1000);
    expect((await handle(['12'])).body.coalesced).toBe(true);
    expect(deps.routeText.mock.calls.map((c) => c[1])).toEqual(['Read 12.', 'Read 34.']);

    // Each text expires from its own successful acceptance, not a later batch.
    advance(WAKE_COALESCE_MS - 2000);
    expect((await handle(['12'])).body.coalesced).toBeUndefined();
    expect((await handle(['34'])).body.coalesced).toBe(true);
    advance(1000);
    expect((await handle(['34'])).body.coalesced).toBeUndefined();
    expect(deps.routeText.mock.calls.map((c) => c[1])).toEqual(['Read 12.', 'Read 34.', 'Read 12.', 'Read 34.']);
  });

  it('does not lose different references while delivery or the session is busy', async () => {
    let finish;
    const routeText = vi.fn().mockImplementationOnce(() => new Promise((r) => { finish = r; })).mockResolvedValue(true);
    const { handle } = setup({ text: 'Read {{ids}}.', session: { alive: true, busy: true }, routeText });
    const first = handle(['12']);
    const duplicate = handle(['12']);
    const different = handle(['34']);
    finish(true);
    expect((await first).status).toBe(200);
    expect((await duplicate).body.coalesced).toBe(true);
    expect((await different).status).toBe(200);
    expect(routeText.mock.calls.map((c) => c[1])).toEqual(['Read 12.', 'Read 34.']);
    expect((await handle(['56'])).status).toBe(200);
    expect(routeText.mock.calls.at(-1)[1]).toBe('Read 56.');
  });
});
