import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPeopleChatSignIn } from '../lib/codex-controls.js';
import { createPeopleChatSignInCard } from '../lib/people-chat-sign-in.js';

it('is wired to the bridge, only for a Codex agent', () => {
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  expect(index).toContain('onSignIn: kind => { void peopleChatSignInCard?.need(kind); },');
  expect(index).toContain("const peopleChatSignInCard = peopleChatAgent !== 'codex' ? null : createPeopleChatSignInCard({");
  expect(index).toContain('signIn: signInCodexPeopleChat, onSignedIn: () => peopleChats.checkSignIn(),');
  expect(index).toMatch(/routeControlItem: \(payload\) => \{[^}]*peopleChatSignInCard\.onItem\(payload\);/);
});

describe('the card that asks for a people chat sign-in', () => {
  let folder, file;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'people-chat-sign-in-'));
    file = path.join(folder, 'card.json');
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  function journal() {
    let next = 1;
    const answer = (status, data = {}) => async () => ({ status, data });
    return {
      create: vi.fn(async () => ({ status: 201, data: { item: { id: `it_${next++}` } } })),
      comment: vi.fn(answer(201)), close: vi.fn(answer(200)),
    };
  }
  function login() {
    let settle;
    const done = new Promise(resolve => { settle = resolve; });
    return { url: 'https://example.com/device', code: 'ABCD-1234', done, settle, cancel: vi.fn(() => settle(false)) };
  }
  function setup({ client = journal(), attempts = [login()], outcome = { ok: true } } = {}) {
    const log = { warn: vi.fn() };
    const queue = [...attempts];
    const signIn = createPeopleChatSignIn({
      signIn: async () => { const attempt = queue.shift(); if (attempt instanceof Error) throw attempt; return attempt; },
      onSignedIn: async () => { if (outcome.ok) void card.need(null); return outcome; },
    });
    const card = createPeopleChatSignInCard({ client, convoId: 'bridge-sample', box: () => 'sample-box', file, signIn, retryMs: 1, log });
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

  it('leaves every other item alone', async () => {
    const f = setup();
    expect(f.card.onItem(tap())).toBe(false);
    await f.card.need('first');
    for (const payload of [null, {}, tap('it_2'), tap('it_1', 'Something else'), tap('it_1', 'Sign in', { action: 'closed' }),
      { item_id: 'it_1', action: 'commented', comment: { body: 'Sign in' } }, tap('it_1', 'Sign in', { source: { type: 'integration', name: 'x', device_id: 3 } })]) {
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
