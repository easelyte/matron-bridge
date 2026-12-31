import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBridge } from './helpers/bridge-process.js';

const words = id => `[Matron: Sam asked for this in a people chat. Work ${id}, mission #4.]\n\nPlease shorten reel 2`;
const payload = work_id => ({ body: words(work_id), not_typed: true, people_chat_work: { v: 1, work_id, chat_id: 'pr_sample', mission_id: 'mi_1', item: null, follow_up: false } });

let bridge;
afterEach(async () => { await bridge?.close(); bridge = null; });

async function setup({ on = true, interactive = false, env = {}, beforeStart } = {}) {
  const answers = [];
  const waiting = [];
  bridge = await startBridge({
    interactive, env: { ...env, MATRON_CODEX_TRANSPORT: 'exec', ...(on ? { MATRON_PEOPLE_CHAT_WORK: '1' } : {}) },
    journalRequest(req, res) {
      if (req.url === '/chat-work' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ work: waiting }));
        return true;
      }
      if (!req.url.startsWith('/chat-work/')) return false;
      let raw = '';
      req.on('data', chunk => { raw += chunk; }).on('end', () => {
        answers.push({ url: req.url, idem: req.headers['idempotency-key'], frames: bridge.frames.length, ...JSON.parse(raw) });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ work_id: 'cw_1', state: JSON.parse(raw).state, seq: 1 }));
      });
      return true;
    },
  });
  beforeStart?.();
  const session = await bridge.startSession();
  const convo = session.claudeSessionId;
  const ask = id => bridge.sendFrame({ convo_id: convo, type: 'text', payload: payload(id) });
  const answer = body => bridge.postResponse('/chat-work-answer', { roomId: session.roomId, ...body });
  const heard = id => JSON.stringify(bridge.transcript(convo)).includes(`Work ${id}, mission`);
  return { answers, waiting, session, convo, ask, answer, heard };
}

describe('people chat work in the running bridge', () => {
  it('announces the tool, reports the start and passes the answer on', async () => {
    const f = await setup();
    const hello = bridge.frames.find(frame => frame.op === 'hello');
    expect(hello.features).toContain('chat_work_answer');
    // Codex on the old transport has no bridge tools.
    expect(hello.features).not.toContain('chat_work_answer_codex');
    expect(hello.features).not.toContain('people_chat_work');
    f.ask('cw_1');
    await vi.waitFor(() => expect(f.answers).toHaveLength(1), 8000);
    // The report goes out with the turn; the session writes it down a moment later.
    await vi.waitFor(() => expect(f.heard('cw_1')).toBe(true), 8000);
    expect(f.answers[0]).toMatchObject({ url: '/chat-work/cw_1/answer', convo_id: f.convo, state: 'started', idem: expect.any(String) });
    const reply = await f.answer({ state: 'done', text: 'It is 22 seconds now.' });
    expect(reply.status).toBe(200);
    expect(f.answers[1]).toMatchObject({ convo_id: f.convo, state: 'done', text: 'It is 22 seconds now.' });
    // What the session wrote stays out of every frame but that one request.
    expect(JSON.stringify(bridge.frames)).not.toContain('22 seconds');
    expect((await f.answer({ state: 'done', text: 'x' })).status).toBe(404);
    // An ordinary message starts nothing.
    await bridge.echo('hello');
    expect(f.answers).toHaveLength(2);
  }, 60_000);

  it('waits for a running turn, and says started only when its own begins', async () => {
    const f = await setup({ interactive: true });
    bridge.sendText(f.convo, 'first');
    await vi.waitFor(() => expect(JSON.stringify(bridge.transcript(f.convo))).toContain('echo: first'), 8000);
    f.ask('cw_2');
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(f.answers).toEqual([]);
    expect(f.heard('cw_2')).toBe(false);
    await bridge.post('/turn-end', { session_id: f.convo });
    await vi.waitFor(() => expect(f.answers.map(answer => [answer.url, answer.state])).toEqual([['/chat-work/cw_2/answer', 'started']]), 8000);
    await vi.waitFor(() => expect(f.heard('cw_2')).toBe(true), 8000);
  }, 60_000);

  it.each([
    ['is stopped', 'stopped', f => bridge.sendText(f.convo, '/stop')],
    ['restarts', 'restarted', () => bridge.supervisor.stop('SIGTERM')],
  ])('tells the person when the bridge drops a waiting and a running request, because it %s', async (_name, reason, drop) => {
    const f = await setup({ interactive: true, env: { MATRON_RESTART_AUTO_CARRY_ON: '0' } });
    f.ask('cw_1');
    await vi.waitFor(() => expect(f.answers.map(answer => answer.state)).toEqual(['started']), 8000);
    await vi.waitFor(() => expect(f.heard('cw_1')).toBe(true), 8000);
    f.ask('cw_2');
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(f.answers).toHaveLength(1);
    drop(f);
    await vi.waitFor(() => expect(f.answers.slice(1).map(answer => [answer.url, answer.state, answer.reason, answer.convo_id]).sort()).toEqual([
      ['/chat-work/cw_1/answer', 'failed', reason, f.convo], ['/chat-work/cw_2/answer', 'failed', reason, f.convo],
    ]), 8000);
    // Before the chat's own last status, which would read as "left no answer".
    const over = bridge.frames.findIndex((frame, index) => index >= f.answers[0].frames && frame.convo_id === f.convo && ['done', 'waiting'].includes(frame.session_state));
    if (over >= 0) expect(f.answers.find(answer => answer.url.includes('cw_1') && answer.state === 'failed').frames).toBeLessThanOrEqual(over);
  }, 60_000);

  it('tells the person after a crash, and holds on to what it still gets', async () => {
    const f = await setup({ interactive: true, env: { MATRON_RESTART_AUTO_CARRY_ON: '0' } });
    f.ask('cw_1');
    await vi.waitFor(() => expect(f.heard('cw_1')).toBe(true), 8000);
    f.waiting.push({ work_id: 'cw_1', convo_id: f.convo, state: 'started', begun: true, request_seq: 1 });
    // The place in the journal is saved a moment after the event.
    await new Promise(resolve => setTimeout(resolve, 3000));
    const child = bridge.supervisor.child;
    const gone = new Promise(resolve => child.once('exit', resolve));
    bridge.supervisor.stop('SIGKILL');
    await gone;
    bridge.supervisor.restart();
    await vi.waitFor(() => expect(f.answers.map(answer => [answer.url, answer.state, answer.reason])).toContainEqual(['/chat-work/cw_1/answer', 'failed', 'restarted']), 15_000);
  }, 60_000);

  it.each(['SIGTERM', 'SIGKILL'])('does not tell the person to ask again when the chat carries on after %s', async signal => {
    const f = await setup({ interactive: true });
    f.ask('cw_1');
    await vi.waitFor(() => expect(f.heard('cw_1')).toBe(true), 8000);
    f.waiting.push({ work_id: 'cw_1', convo_id: f.convo, state: 'started', begun: true, request_seq: 1 });
    await new Promise(resolve => setTimeout(resolve, 3000));
    const child = bridge.supervisor.child;
    const gone = new Promise(resolve => child.once('exit', resolve));
    bridge.supervisor.stop(signal);
    await gone;
    bridge.supervisor.restart();
    await vi.waitFor(() => expect(JSON.stringify(bridge.transcript(f.convo))).toContain('auto-continue after bridge restart'), 40_000);
    expect(f.answers.map(answer => answer.state)).toEqual(['started']);
    const session = (await bridge.post('/sessions')).find(entry => entry.claudeSessionId === f.convo);
    const reply = await bridge.postResponse('/chat-work-answer', { roomId: session.roomId, state: 'done', text: 'Finished.' });
    expect(reply.status).toBe(200);
    expect(f.answers.at(-1)).toMatchObject({ url: '/chat-work/cw_1/answer', state: 'done', text: 'Finished.' });
  }, 90_000);

  it('does not ask the journal again for a request it reported lost', async () => {
    const f = await setup({ interactive: true, env: { MATRON_RESTART_AUTO_CARRY_ON: '0' } });
    await new Promise(resolve => setTimeout(resolve, 2500));
    const seq = f.ask('cw_1');
    await vi.waitFor(() => expect(f.answers).toHaveLength(1), 8000);
    const child = bridge.supervisor.child;
    const gone = new Promise(resolve => child.once('exit', resolve));
    bridge.supervisor.stop('SIGTERM');
    await gone;
    expect(f.answers.map(answer => answer.reason)).toEqual([undefined, 'restarted']);
    bridge.supervisor.restart();
    await vi.waitFor(() => expect(bridge.frames.filter(frame => frame.op === 'hello')).toHaveLength(2), 10_000);
    // The journal sends what is newer than this place.
    expect(bridge.frames.filter(frame => frame.op === 'hello').at(-1).cursor).toBe(seq);
  }, 60_000);

  it('is never taken as the answer to a question that is open in the work chat', async () => {
    const f = await setup({ beforeStart() {
      const shim = path.join(bridge.home, 'bin', 'claude');
      fs.writeFileSync(shim, fs.readFileSync(shim, 'utf8').replace("content: [{ type: 'text', text: 'echo: ' + text }]", `content: text === '__ask__'
        ? [{ type: 'tool_use', id: 'tu_1', name: 'AskUserQuestion', input: { questions: [{ header: 'Colour', question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } }]
        : [{ type: 'text', text: 'echo: ' + text }]`));
    } });
    bridge.sendText(f.convo, '__ask__');
    await vi.waitFor(() => expect(JSON.stringify(bridge.frames)).toContain('Which colour?'), 8000);
    f.ask('cw_3');
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(f.heard('cw_3')).toBe(false);
    expect(f.answers).toEqual([]);
    // It goes out as a turn of its own once the question is answered.
    bridge.sendText(f.convo, 'Blue');
    await vi.waitFor(() => expect(f.answers.map(answer => [answer.url, answer.state])).toEqual([['/chat-work/cw_3/answer', 'started']]), 8000);
    const said = bridge.transcript(f.convo).filter(event => event.type === 'user').map(event => JSON.stringify(event.message.content));
    expect(said.at(-2)).toContain('Blue');
    expect(said.at(-2)).not.toContain('cw_3');
    expect(said.at(-1)).toContain('cw_3');
  }, 60_000);

  it('does nothing of it with the switch off', async () => {
    const f = await setup({ on: false });
    const hello = bridge.frames.find(frame => frame.op === 'hello');
    expect(hello.features.join()).not.toContain('work');
    f.ask('cw_1');
    await vi.waitFor(() => expect(f.heard('cw_1')).toBe(true), 8000);
    expect((await f.answer({ state: 'done', text: 'x' })).status).toBe(404);
    expect(f.answers).toEqual([]);
  }, 60_000);
});
