import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPeopleChatSignIn } from '../lib/codex-controls.js';
import { createPeopleChatBlockedCard, createPeopleChatSignInCard } from '../lib/people-chat-sign-in.js';

it('is wired to the bridge, only for a Codex agent', () => {
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  expect(index).toContain('onSignIn: (kind, reason) => { void peopleChatSignInCard?.need(CHAT_SESSION_KIND ? null : kind, reason); },');
  expect(index).toContain("const peopleChatSignInCard = peopleChatAgent !== 'codex' ? null : createPeopleChatSignInCard({");
  expect(index).toContain('signIn: signInCodexPeopleChat, onSignedIn: () => peopleChats.checkSignIn(),');
  expect(index).toContain('onBlocked: reason => { void peopleChatBlockedCard?.need(CHAT_SESSION_KIND ? null : reason); },');
  expect(index).toContain('check: () => peopleChats.checkSignIn({ signedIn: false }),');
  expect(index).toMatch(/routeControlItem: \(payload\) => \{[^}]*peopleChatSignInCard\.onItem\(payload\)\) peopleChatBlockedCard\.onItem\(payload\);/);
});

describe('the card that asks for a people chat sign-in', () => {
  let folder, file;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'people-chat-sign-in-'));
    file = path.join(folder, 'card.json');
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  function journal() {
    // As the journal does it: buttons hand an open item to the person, words
    // from them to the agent, also on a closed one.
    const items = new Map();
    const item = (id, change) => {
      if (!items.has(id)) return { status: 404, data: {} };
      if (change && change(items.get(id)) === false) return { status: 409, data: {} };
      return { status: 200, data: { item: { id, ...items.get(id) } } };
    };
    return {
      items,
      open: () => [...items].filter(([, { state, awaiting }]) => state === 'open' && awaiting === 'user').map(([id]) => id),
      theyType: id => item(id, entry => { Object.assign(entry, { state: 'open', awaiting: 'agent' }); }),
      theyClose: id => item(id, entry => { Object.assign(entry, { state: 'closed', awaiting: null }); }),
      create: vi.fn(async () => { const id = `it_${items.size + 1}`; items.set(id, { state: 'open', awaiting: 'user' }); return { ...item(id), status: 201 }; }),
      get: vi.fn(async id => item(id)),
      comment: vi.fn(async (id, { actions }) => item(id, entry => actions && entry.state === 'closed' ? false : void (actions && (entry.awaiting = 'user')))),
      close: vi.fn(async id => item(id, entry => entry.state === 'closed' ? false : void Object.assign(entry, { state: 'closed', awaiting: null }))),
      reopen: vi.fn(async id => item(id, entry => entry.state === 'open' ? false : void Object.assign(entry, { state: 'open', awaiting: 'user' }))),
    };
  }
  function login() {
    let settle;
    const done = new Promise(resolve => { settle = resolve; });
    return { url: 'https://example.com/device', code: 'ABCD-1234', done, settle, cancel: vi.fn(() => settle(false)) };
  }
  function setup({ client = journal(), attempts = [login()], outcome = { ok: true }, now } = {}) {
    const log = { warn: vi.fn() };
    const queue = [...attempts];
    const signIn = createPeopleChatSignIn({
      signIn: async () => { const attempt = queue.shift(); if (attempt instanceof Error) throw attempt; return attempt; },
      onSignedIn: async () => { if (outcome.ok) void card.need(null); return outcome; },
    });
    const card = createPeopleChatSignInCard({ client, convoId: 'bridge-sample', box: () => 'sample-box', file, signIn, retryMs: 1, log, ...(now ? { now } : {}) });
    return { card, client, attempts, log, said: () => client.comment.mock.calls.map(([, body]) => body) };
  }
  const tap = (id = 'it_1', action = 'Sign in', extra = {}) => ({ item_id: id, action: 'commented', by: 'user', comment: { id: 'c', body: action, action }, ...extra });
  const settled = condition => vi.waitFor(condition, { timeout: 2000 });

  it('is filed once, for the person alone, in the bridge’s own conversation', async () => {
    const f = setup();
    await Promise.all([f.card.need('first'), f.card.need('first')]);
    await f.card.need('first');
    expect(f.client.create).toHaveBeenCalledTimes(1);
    expect(f.client.create.mock.calls[0][0]).toMatchObject({
      kind: 'question', title: 'Sign in the agent for your chats with people', actions: ['Sign in'], private: true, awaiting: 'user', convo_id: 'bridge-sample',
    });
    expect(f.client.create.mock.calls[0][0].body).toContain('sample-box');
    const restarted = setup({ client: f.client });
    await restarted.card.need('first');
    expect(f.client.create).toHaveBeenCalledTimes(1);
  });

  it('says so when a sign-in died, in place of an older card', async () => {
    const f = setup();
    await f.card.need('first');
    await f.card.need('again');
    expect(f.client.close.mock.calls[0][0]).toBe('it_1');
    expect(f.client.create.mock.calls[1][0].title).toBe('Codex needs you to sign in again');
  });

  it('shows the page and the code after a tap, and closes when the agent works', async () => {
    const f = setup();
    await f.card.need('first');
    expect(f.card.onItem(tap())).toBe(true);
    await settled(() => expect(f.said()).toHaveLength(1));
    expect(f.said()[0].body).toContain('https://example.com/device');
    expect(f.said()[0].body).toContain('**ABCD-1234**');
    // A comment without buttons would leave the answered card out of For you.
    expect(f.said()[0].actions).toEqual(['New code']);
    f.attempts[0].settle(true);
    await settled(() => expect(f.client.close).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.said()).toHaveLength(1);
    expect(f.card.onItem(tap())).toBe(false);
    await f.card.need('again');
    expect(f.client.create).toHaveBeenCalledTimes(2);
  });

  it('says what is wrong when the check fails after the code', async () => {
    const f = setup({ outcome: { ok: false, problem: 'Codex loaded a hook' } });
    await f.card.need('first');
    f.card.onItem(tap());
    f.attempts[0].settle(true);
    await settled(() => expect(f.said()).toHaveLength(2));
    expect(f.said()[1]).toMatchObject({ body: expect.stringContaining('Codex loaded a hook.'), actions: ['New code'] });
    expect(f.client.close).not.toHaveBeenCalled();
  });

  it('gives a new code, and says which file is in the way', async () => {
    const f = setup({ attempts: [login(), Object.assign(new Error('x'), { forPerson: 'Remove /state/auth.json.' })] });
    await f.card.need('first');
    f.card.onItem(tap());
    f.card.onItem(tap('it_1', 'New code'));
    await settled(() => expect(f.said().at(-1).body).toContain('Remove /state/auth.json.'));
    expect(f.attempts[0].cancel).toHaveBeenCalled();
  });

  it('says why a start was refused and checks again on a tap', async () => {
    const client = journal();
    const results = [{ ok: false, problem: 'Codex loaded a hook.' }, { ok: false, problem: null }, { ok: true, problem: null }];
    const card = createPeopleChatBlockedCard({ client, convoId: 'bridge-sample', box: () => 'sample-box', file, check: async () => results.shift(), retryMs: 1, log: { warn: vi.fn() } });
    await card.need('Codex loaded a hook.');
    await card.need('Codex loaded a hook.');
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(client.create.mock.calls[0][0]).toMatchObject({ title: 'Codex can’t start for your chats with people', actions: ['Check again'], private: true, awaiting: 'user' });
    expect(client.create.mock.calls[0][0].body).toContain('Codex loaded a hook.');
    const said = () => client.comment.mock.calls.map(([, body]) => body);
    expect(card.onItem(tap('it_1', 'Sign in'))).toBe(true);
    await settled(() => expect(said().at(-1)).toEqual({ body: expect.stringContaining('Tap Check again'), actions: ['Check again'] }));
    expect(results).toHaveLength(3);
    card.onItem(tap('it_1', 'Check again'));
    await settled(() => expect(said().at(-1)).toEqual({ body: 'Still not working. Codex loaded a hook.', actions: ['Check again'] }));
    card.onItem(tap('it_1', 'Check again'));
    await settled(() => expect(said().at(-1).body).toMatch(/^Still not working\. The check did not finish/));
    card.onItem(tap('it_1', 'Check again'));
    await settled(() => expect(client.items.get('it_1').state).toBe('closed'));
    expect(client.close.mock.calls[0][1].comment).toContain('starts again');
  });

  it('names what is in the way, once for each reason', async () => {
    const f = setup();
    await f.card.need('first', 'Remove /sample/config.toml.');
    expect(f.client.create.mock.calls[0][0].body).toContain('Remove /sample/config.toml.');
    await f.card.need('first', 'Remove /sample/config.toml.');
    expect(f.said()).toEqual([]);
    await f.card.need('first', 'Remove /sample/AGENTS.md.');
    await f.card.need('first', 'Remove /sample/AGENTS.md.');
    await f.card.need('first', null);
    expect(f.said()).toEqual([{ body: expect.stringContaining('Remove /sample/AGENTS.md.'), actions: ['Sign in'] }]);
    expect(f.client.create).toHaveBeenCalledTimes(1);
  });

  it('answers typed words with the button, so the card stays in For you', async () => {
    const f = setup();
    await f.card.need('first');
    f.client.theyType('it_1');
    expect(f.client.open()).toEqual([]);
    expect(f.card.onItem({ item_id: 'it_1', action: 'commented', by: 'user', comment: { id: 'c', body: 'how?' } })).toBe(true);
    await settled(() => expect(f.client.open()).toEqual(['it_1']));
    expect(f.said()).toEqual([{ body: expect.stringContaining('Tap Sign in'), actions: ['Sign in'] }]);
    expect(f.attempts[0].cancel).not.toHaveBeenCalled();
    f.card.onItem(tap());
    await settled(() => expect(f.said().at(-1).body).toContain('ABCD-1234'));
    f.client.theyType('it_1');
    f.card.onItem({ item_id: 'it_1', action: 'commented', by: 'user', comment: { id: 'c2', body: 'done' } });
    await settled(() => expect(f.said().at(-1)).toEqual({ body: expect.stringContaining('Enter the code above'), actions: ['New code'] }));
    expect(f.client.open()).toEqual(['it_1']);
    expect(f.attempts.at(-1).cancel).not.toHaveBeenCalled();
  });

  it('puts right a card that waits for an answer nobody gave', async () => {
    const f = setup();
    await f.card.need('first');
    f.client.theyType('it_1');
    // Its marker never arrived.
    const restarted = setup({ client: f.client });
    await restarted.card.need('first');
    await restarted.card.need('first');
    expect(f.client.open()).toEqual(['it_1']);
    expect(f.said()).toHaveLength(1);
  });

  it('brings a closed card back after a restart or a day, as the same card', async () => {
    let time = Date.now();
    const f = setup({ now: () => time });
    await f.card.need('first');
    f.client.theyClose('it_1');
    await f.card.need('first');
    // Not at once: they just closed it.
    expect(f.client.open()).toEqual([]);
    const restarted = setup({ client: f.client, now: () => time });
    await restarted.card.need('first');
    await restarted.card.need('first');
    expect(f.client.open()).toEqual(['it_1']);
    f.client.theyClose('it_1');
    await restarted.card.need('first');
    expect(f.client.open()).toEqual([]);
    time += 25 * 3600_000;
    await restarted.card.need('first');
    expect(f.client.open()).toEqual(['it_1']);
    expect(f.client.create).toHaveBeenCalledTimes(1);
    expect(restarted.card.onItem(tap())).toBe(true);
    await settled(() => expect(f.said().at(-1).body).toContain('ABCD-1234'));
  });

  it('files a new card when the old one is gone, or was closed before a sign-in died', async () => {
    const f = setup();
    await f.card.need('first');
    f.client.items.delete('it_1');
    f.client.items.set('it_other', { state: 'closed' });
    await f.card.need('first');
    expect(f.client.open()).toEqual(['it_2']);
    f.client.theyClose('it_2');
    await f.card.need('again');
    expect(f.client.open()).toEqual(['it_3']);
  });

  it('leaves every other item alone', async () => {
    const f = setup();
    expect(f.card.onItem(tap())).toBe(false);
    await f.card.need('first');
    for (const payload of [null, {}, tap('it_2'), tap('it_1', 'Sign in', { action: 'closed' }),
      { item_id: 'it_1', action: 'commented' }, tap('it_1', 'Sign in', { source: { type: 'integration', name: 'x', device_id: 3 } })]) {
      expect(f.card.onItem(payload)).toBe(false);
    }
    expect(f.client.comment).not.toHaveBeenCalled();
  });

  it('offers a new code when the bridge restarted before the sign-in was done', async () => {
    const f = setup();
    await f.card.need('first');
    f.card.onItem(tap());
    await settled(() => expect(f.said()).toHaveLength(1));
    const restarted = setup({ client: f.client });
    await restarted.card.need('first');
    await restarted.card.need('first');
    expect(f.said()).toHaveLength(2);
    expect(f.said()[1]).toMatchObject({ body: expect.stringContaining('restarted'), actions: ['New code'] });
  });

  it('files the card later when the journal was away, and never throws', async () => {
    const client = journal();
    client.create.mockResolvedValueOnce({ status: 0 }).mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 0 });
    const f = setup({ client });
    await f.card.need('first');
    expect(f.log.warn).toHaveBeenCalledTimes(1);
    await f.card.need('first');
    expect(client.create).toHaveBeenCalledTimes(4);
    expect(new Set(client.create.mock.calls.map(([, { idemKey }]) => idemKey)).size).toBe(1);
    expect(f.card.onItem(tap())).toBe(true);
    const none = setup({ client: null });
    await none.card.need('first');
    expect(none.card.onItem(tap())).toBe(false);
  });
});
