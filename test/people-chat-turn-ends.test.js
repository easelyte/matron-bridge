import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatTurns } from '../lib/people-chat-turns.js';
import { createChatWork } from '../lib/chat-work.js';
import { limitsOf, OPEN, STRICT } from '../lib/people-chat-limit.js';
import { cause, mergeCauses, ownTurnMustWait, userMessageCause } from '../lib/turn-cause.js';

// What one turn of a people chat leaves for the next one, with the requests as
// the bridge keeps them.
const CAREFUL = limitsOf({ level: 'careful' });
let dir;
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function setup({ patience } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-ends-'));
  const now = { level: 'open', limits: undefined, runs: false, look: null };
  const posts = [];
  const request = async (method, url, { body } = {}) => {
    if (method === 'GET') return { status: 200, data: { chat_id: 'pr_1', level: now.level, limits: now.limits, me: 'Sam', peer: 'Priya', docs: [], new: { count: 0 } } };
    if (url.endsWith('/chat-posts')) { await now.journal; posts.push(body); }
    return { status: 200, data: { shown_to: 'both', docs: [] } };
  };
  const session = { busy: false, peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude' } };
  const convoIdFor = () => 'convo';
  const work = createChatWork({ enabled: true, versions: [2], file: path.join(dir, 'work.json'), request, convoIdFor });
  const turns = createChatTurns({ work, request, convoIdFor, route: async () => true, routePeer: async () => {}, home: '/Users/sam', ...(patience ? { patience } : {}),
    hasBackground: () => now.look ?? Promise.resolve(now.runs), wait: () => new Promise(resolve => { setTimeout(resolve, 2); }) });
  const rest = (ms = 30) => new Promise(resolve => { setTimeout(resolve, ms); });
  const ask = (seq, { by = 'me', level = now.level, limits = now.limits } = {}) => {
    work.note('convo', seq, { v: 2, work_id: `cw_${seq}`, by, level, limits });
    return by === 'peer' ? cause('other', `convo:${seq}`) : userMessageCause('convo', seq);
  };
  return {
    now, posts, session, turns, work, rest, ask,
    begin(...causes) {
      const list = mergeCauses(causes);
      turns.turnBegins(session, [list]);
      Object.assign(session, { busy: true, currentTurn: { causes: list } });
      work.begun(session, list, causes.map(one => ({ cause: [one] })));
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
      expect(await f.turns.limitsNow(f.session)).toEqual(CAREFUL);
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
      expect(await f.turns.limitsNow(f.session)).toEqual(CAREFUL);
      f.end();
      f.now.runs = false;
      await f.rest(60);
      f.begin(f.ask(5));
      expect(await f.turns.limitsNow(f.session)).toEqual(OPEN);
    }
  });
});

describe('the level of a turn', () => {
  it('is the strictest of every open question, also of one its causes don\'t name', async () => {
    const f = setup();
    f.begin(...Array.from({ length: 9 }, (_, k) => f.ask(k + 1, { level: k === 8 ? 'strict' : 'open' })));
    expect(f.session.currentTurn.causes.some(({ ref }) => ref === 'convo:9')).toBe(false);
    expect(await f.turns.limitsNow(f.session)).toEqual(STRICT);
  });

  it('counts the last question as well when that one isn\'t closed yet as it begins', async () => {
    for (const journal of [null, new Promise(() => {})]) {
      const f = setup();
      f.now.level = 'careful';
      f.begin(f.ask(1));
      await f.use('chat_read');
      f.turns.said(f.session, 'The answer.');
      f.now.journal = journal;
      f.end();
      f.now.level = 'open';
      f.begin(f.ask(2));
      expect(await f.turns.limitsNow(f.session)).toEqual(CAREFUL);
    }
  });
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

describe('settings that are no level', () => {
  const PARTS = [{ own: 'asks' }, { own: 'files' }, { theirs: 'never' }, { posts: 'ok' }];

  it('keep a question out of a turn with others, whichever of the three differs', async () => {
    for (const part of PARTS) {
      for (const [turn, next, waits] of [[OPEN, { ...OPEN, ...part }, true], [{ ...OPEN, ...part }, OPEN, true], [{ ...OPEN, ...part }, { ...OPEN, ...part }, false]]) {
        // Whether or not the turn has taken a step yet.
        for (const step of [true, false]) {
          const f = setup();
          f.now.limits = turn;
          await f.turns.refresh(f.session);
          f.begin(f.ask(1));
          if (step) await f.use('chat_read');
          f.now.limits = next;
          const entry = Object.assign([{ type: 'text', text: 'two' }], { cause: [f.ask(2)] });
          await f.turns.refresh(f.session);
          // A turn without a step has less as well, if the journal says so now.
          expect(ownTurnMustWait(f.session, [entry]), JSON.stringify([turn, next, step])).toBe(waits && (step || turn !== OPEN));
        }
      }
    }
  });

  it('count for as long as what they allowed runs, each of the three', async () => {
    for (const part of PARTS) {
      const f = setup();
      f.now.limits = { ...OPEN, ...part };
      f.begin(f.ask(1));
      await f.use('chat_read');
      await f.post('It runs.');
      f.now.runs = true;
      f.end();
      await f.rest(100);
      f.now.limits = OPEN;
      f.begin(f.ask(2));
      expect(await f.turns.limitsNow(f.session)).toEqual({ ...OPEN, ...part });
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

  it('stay in a turn that begins by itself after a private one, whenever its first step comes', async () => {
    for (const first of ['before', 'after', 'later']) {
      const f = setup();
      let look;
      f.begin(f.ask(1, { level: 'careful' }));
      await f.use('memory_list');
      await f.post('To one.');
      if (first !== 'later') f.now.look = new Promise(resolve => { look = resolve; });
      f.end();
      if (first === 'later') await f.rest();
      f.begin();
      if (first === 'before') await f.use('chat_read');
      look?.(false);
      await f.rest();
      await f.post('It is finished.');
      expect(f.posts.at(-1), first).toMatchObject({ text: 'It is finished.', private: true });
      expect(await f.turns.limitsNow(f.session), first).toEqual(CAREFUL);
      f.end();
      // And in the next one of the kind, though this one did nothing else.
      f.begin();
      await f.post('One more thing.');
      expect(f.posts.at(-1), first).toMatchObject({ text: 'One more thing.', private: true });
      f.end();
      await f.rest();
      f.begin(f.ask(2));
      await f.post('To two.');
      expect(f.posts.at(-1), first).toMatchObject({ text: 'To two.', private: false });
    }
  });
});

describe('a step that waits while its turn is stopped and another one begins', () => {
  async function waits(f, step, next) {
    f.begin(f.ask(1));
    await f.use('memory_list');
    await f.post('To one.');
    let look;
    f.now.look = new Promise(resolve => { look = resolve; });
    f.end();
    f.begin(f.ask(2));
    const waiting = step();
    await f.rest();
    f.turns.stopped(f.session);
    f.end();
    f.begin(f.ask(3, next));
    look(false);
    return waiting;
  }

  it('posts nothing, least of all as the answer to the other question', async () => {
    const f = setup();
    expect(await waits(f, () => f.post('To two.'), { by: 'peer' })).toMatchObject({ status: 409 });
    await f.post('To three.');
    expect(f.posts.map(({ work_id, to, text }) => [work_id, to, text])).toEqual([['cw_1', 'chat', 'To one.'], ['cw_3', 'other_person', 'To three.']]);
  });

  it('does nothing else, and leaves no mark on that turn', async () => {
    const f = setup();
    expect(await waits(f, () => f.use('memory_list'))).toMatchObject({ decision: 'deny' });
    await f.post('To three.');
    expect(f.posts.at(-1)).toMatchObject({ work_id: 'cw_3', private: false });
  });
});
