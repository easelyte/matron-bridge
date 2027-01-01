import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatTurns } from '../lib/people-chat-turns.js';
import { createChatWork } from '../lib/chat-work.js';
import { cause, mergeCauses, ownTurnMustWait, userMessageCause } from '../lib/turn-cause.js';

// What one turn of a people chat leaves for the next one, with the requests as
// the bridge keeps them.
let dir;
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function setup({ patience } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-ends-'));
  const now = { level: 'open', runs: false, look: null };
  const posts = [];
  const request = async (method, url, { body } = {}) => {
    if (method === 'GET') return { status: 200, data: { chat_id: 'pr_1', level: now.level, me: 'Sam', peer: 'Priya', docs: [], new: { count: 0 } } };
    if (url.endsWith('/chat-posts')) { await now.journal; posts.push(body); }
    return { status: 200, data: { shown_to: 'both', docs: [] } };
  };
  const session = { busy: false, peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude' } };
  const convoIdFor = () => 'convo';
  const work = createChatWork({ enabled: true, versions: [2], file: path.join(dir, 'work.json'), request, convoIdFor });
  const turns = createChatTurns({ work, request, convoIdFor, route: async () => true, routePeer: async () => {}, home: '/Users/sam', ...(patience ? { patience } : {}),
    hasBackground: () => now.look ?? Promise.resolve(now.runs), wait: () => new Promise(resolve => { setTimeout(resolve, 2); }) });
  const rest = (ms = 30) => new Promise(resolve => { setTimeout(resolve, ms); });
  const ask = (seq, { by = 'me', level = now.level } = {}) => {
    work.note('convo', seq, { v: 2, work_id: `cw_${seq}`, by, level });
    return by === 'peer' ? cause('other', `convo:${seq}`) : userMessageCause('convo', seq);
  };
  return {
    now, posts, session, turns, work, rest, ask,
    begin(...causes) {
      const list = mergeCauses(causes);
      turns.turnBegins(session, [list]);
      Object.assign(session, { busy: true, currentTurn: { causes: list } });
      work.begun(session, list);
    },
    use: tool => turns.check(session, { tool }),
    post: text => turns.tool(session, '/chat-post', { text }),
    end(how = {}) {
      const { causes } = session.currentTurn;
      session.busy = false;
      void turns.turnEnded(session, { causes, ...how });
      session.currentTurn = null;
    },
  };
}

describe('the level of what a turn left running', () => {
  it('counts for as long as it runs, whoever asks next, and whether its question is closed or not', async () => {
    for (const posts of [false, true]) {
      const f = setup();
      f.now.level = 'careful';
      f.begin(f.ask(1));
      expect(await f.turns.levelOf(f.session)).toBe('careful');
      if (posts) await f.post('It runs.');
      else f.turns.said(f.session, 'It runs.');
      f.now.runs = true;
      f.end();
      await f.rest();
      f.now.level = 'open';
      f.begin(f.ask(3, { by: 'peer' }));
      f.turns.said(f.session, 'Hello.');
      f.end();
      // Longer than the last words wait.
      await f.rest(100);
      f.begin();
      expect(await f.turns.levelOf(f.session)).toBe('careful');
      f.end();
      f.now.runs = false;
      await f.rest(60);
      f.begin(f.ask(5));
      expect(await f.turns.levelOf(f.session)).toBe('open');
    }
  });
});

it('is the level of its own question once nothing runs, though the last one is still being closed', async () => {
  const f = setup();
  f.now.level = 'careful';
  f.begin(f.ask(1));
  await f.use('chat_read');
  f.turns.said(f.session, 'The answer.');
  f.now.journal = new Promise(() => {});
  f.end();
  f.now.level = 'open';
  f.begin(f.ask(2));
  expect(await f.turns.levelOf(f.session)).toBe('open');
  expect(f.work.requests('convo').map(({ id }) => id)).toEqual(['cw_1', 'cw_2']);
});

describe('a question asked at another level than the running turn has', () => {
  it('waits for its own turn, in both directions', async () => {
    for (const [turn, next, waits] of [['open', 'strict', true], ['open', 'careful', true], ['careful', 'open', true], ['careful', 'careful', false], ['open', 'open', false]]) {
      const f = setup();
      f.now.level = turn;
      await f.turns.refresh(f.session);
      f.begin(f.ask(1));
      await f.use('chat_read');
      f.now.level = next;
      await f.turns.refresh(f.session);
      const entry = Object.assign([{ type: 'text', text: 'two' }], { cause: [f.ask(2)] });
      expect(ownTurnMustWait(f.session, [entry]), `${next} into ${turn}`).toBe(waits);
      f.end();
      expect(ownTurnMustWait(f.session, [entry])).toBe(false);
    }
  });
});

describe('the marks of a turn that may have left something running', () => {
  async function queued(f) {
    f.begin(f.ask(1));
    await f.use('memory_list');
    await f.post('To one.');
    f.end();
    f.begin(f.ask(2));
  }

  it('are no marks of the next question when nothing runs', async () => {
    const f = setup();
    let look;
    f.now.look = new Promise(resolve => { look = resolve; });
    await queued(f);
    f.turns.said(f.session, 'Let me see.');
    const post = f.post('To two.');
    await f.rest();
    expect(f.posts).toHaveLength(1);
    look(false);
    await post;
    expect(f.posts.map(({ text, private: hidden }) => [text, hidden])).toEqual([['To one.', true], ['To two.', false]]);
  });

  it('stay when something runs, when nobody can say so in time, and in a turn that begins by itself', async () => {
    for (const [look, patience] of [[Promise.resolve(true)], [new Promise(() => {}), async () => true]]) {
      const f = setup({ patience });
      f.now.look = look;
      await queued(f);
      await f.post('To two.');
      expect(f.posts.at(-1)).toMatchObject({ text: 'To two.', private: true });
    }
    const f = setup();
    f.begin(f.ask(1));
    await f.use('memory_list');
    f.now.look = new Promise(() => {});
    f.end();
    f.begin();
    await f.post('It is finished.');
    expect(f.posts.at(-1)).toMatchObject({ text: 'It is finished.', private: true });
  });
});
