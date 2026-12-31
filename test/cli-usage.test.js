import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexUsageHomes, createCliUsageScanner, LOOK_BACK_MS, SCAN_EVERY_MS } from '../lib/cli-usage.js';

const NOW = Date.parse('2026-06-10T12:00:00Z');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = min => new Date(NOW + min * 60_000).toISOString();
const usage = ([input, cached, write, output]) => ({ input_tokens: input, cached_input_tokens: cached,
  cache_write_input_tokens: write, output_tokens: output, total_tokens: input + output });
const meta = (min, payload = {}) => ({ timestamp: at(min), type: 'session_meta', payload: { originator: 'codex_exec', source: 'exec', ...payload } });
const model = (min, name = 'gpt-a') => ({ timestamp: at(min), type: 'turn_context', payload: { model: name } });
const tokens = (min, total, last = total) => ({ timestamp: at(min), type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: usage(total), last_token_usage: last && usage(last) } } });
const prose = min => ({ timestamp: at(min), type: 'response_item', payload: { text: 'PRIVATE "token_count" words' } });
const jsonl = events => events.map(e => JSON.stringify(e) + '\n').join('');

let dir, home, sent, chats, clock, scanner, who;
const make = (options = {}) => createCliUsageScanner({
  stateFile: path.join(dir, 'state.json'), codexHomes: () => [home], claudeProjects: path.join(dir, 'projects'),
  publish: (frame, delivered) => { sent.push(frame); delivered(); return true; },
  identity: () => who, chatThreads: () => chats, now: () => clock, warn: () => {}, ...options,
});
const rollout = (n, day = '2026/06/10') => path.join(home, 'sessions', day, `rollout-2026-06-10T10-00-00-${id(n)}.jsonl`);
function put(file, events, { mtime = clock, append = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  (append ? fs.appendFileSync : fs.writeFileSync)(file, typeof events === 'string' ? events : jsonl(events));
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
}
const line = (m, i, c, w, o) => ({ model: m, inputTokens: i, cacheReadInputTokens: c, cacheCreationInputTokens: w, outputTokens: o });
const summed = (frames = sent) => {
  const byModel = {};
  for (const u of frames.flatMap(f => f.models)) {
    const s = byModel[u.model] ??= [0, 0, 0, 0];
    [u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens, u.outputTokens].forEach((n, i) => { s[i] += n; });
  }
  return byModel;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-usage-'));
  home = path.join(dir, 'codex');
  sent = []; chats = new Set(); clock = NOW; who = 'journal-a#1';
  scanner = make();
});
afterEach(() => { scanner.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('Codex logs', () => {
  it('sends what a run used, split by model, with its own time and login, and no words from it', async () => {
    put(rollout(1), [meta(-60, { creator_account_id: 'acct-1' }), model(-59), prose(-58), tokens(-57, [100, 60, 10, 5]),
      tokens(-57, [100, 60, 10, 5]), model(-50, 'gpt-b'), tokens(-49, [300, 160, 10, 25], [200, 100, 0, 20])]);
    expect(await scanner.pass()).toBe(false);
    expect(sent).toEqual([{ convo_id: `codex:${id(1)}`, agent: 'codex', turn_id: expect.any(String), ts: NOW - 49 * 60_000,
      account: 'acct-1', models: [line('gpt-a', 30, 60, 10, 5), line('gpt-b', 100, 100, 0, 20)] }]);
    expect(JSON.stringify(sent) + fs.readFileSync(path.join(dir, 'state.json'))).not.toContain('PRIVATE');
  });

  it('reads only what was added, leaves an unfinished line for next time, and gives each day its own frame', async () => {
    put(rollout(1), [meta(-800), model(-799), tokens(-790, [10, 0, 0, 1])]);
    await scanner.pass();
    const next = JSON.stringify(tokens(-5, [30, 0, 0, 4], [20, 0, 0, 3]));
    clock += 1000;
    put(rollout(1), next.slice(0, 40), { append: true });
    await scanner.pass();
    expect(sent).toHaveLength(1);
    clock += 1000;
    put(rollout(1), next.slice(40) + '\n', { append: true });
    await scanner.pass();
    await scanner.pass();
    expect(sent.map(f => new Date(f.ts).toISOString().slice(0, 10))).toEqual(['2026-06-09', '2026-06-10']);
    expect(summed()).toEqual({ 'gpt-a': [30, 0, 0, 4] });
    expect(new Set(sent.map(f => f.turn_id)).size).toBe(2);
  });

  it("leaves the bridge's own chats out for good, and counts their sub-agents", async () => {
    chats.add(id(1));
    const run = [model(-20), tokens(-10, [10, 0, 0, 1])];
    put(rollout(1), [meta(-20), ...run]);
    put(rollout(2), [meta(-20, { originator: 'matron_bridge', source: 'vscode' }), ...run]);
    put(rollout(3), [meta(-20, { originator: 'matron_bridge', source: { subagent: { thread_spawn: { parent_thread_id: id(1) } } } }), ...run]);
    await scanner.pass();
    expect(sent.map(f => f.convo_id)).toEqual([`codex:${id(3)}`]);
    chats.clear();
    clock += 1000;
    put(rollout(1), [tokens(-1, [50, 0, 0, 5], [40, 0, 0, 4])], { append: true });
    await scanner.pass();
    expect(sent).toHaveLength(1);
  });

  it('starts a fork from the total it inherits', async () => {
    // The parent's records are only referred to; the first total carries its sum on.
    put(rollout(1), [meta(-20, { forked_from_id: id(9) }), model(-19), tokens(-18, [130, 100, 0, 12], [30, 20, 0, 2])]);
    // Or they are copied in when the fork is made, the parent's header included.
    put(rollout(2), [meta(-20, { forked_from_id: id(9) }), meta(-20), model(-20), tokens(-20, [60, 0, 0, 5]),
      tokens(-20, [100, 80, 0, 10], [40, 80, 0, 5]), model(-19), tokens(-18, [130, 100, 0, 12], [30, 20, 0, 2])]);
    await scanner.pass();
    expect(sent.map(f => f.models)).toEqual([[line('gpt-a', 10, 20, 0, 2)], [line('gpt-a', 10, 20, 0, 2)]]);
  });

  it('counts the last request when a total went down', async () => {
    put(rollout(1), [meta(-20), model(-20), tokens(-19, [100, 0, 0, 10]), tokens(-18, [40, 0, 0, 4], [15, 0, 0, 2]), tokens(-17, [50, 0, 0, 5], null)]);
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [125, 0, 0, 13] });
  });

  it('keeps its starting total when a record has no valid counters', async () => {
    const broken = total => ({ ...tokens(-18, [0, 0, 0, 0]), payload: { type: 'token_count', info: { total_token_usage: total } } });
    put(rollout(1), [meta(-20), model(-20), tokens(-19, [100, 0, 0, 10]), broken({}), broken({ input_tokens: 105, output_tokens: '11' }),
      broken({ input_tokens: 105, output_tokens: 11, cached_input_tokens: -1 }), tokens(-17, [110, 0, 0, 11], [10, 0, 0, 1])]);
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [110, 0, 0, 11] });
  });

  it('puts no more models in a frame than the journal takes', async () => {
    put(rollout(1), [meta(-20), ...Array.from({ length: 33 }, (_, i) => [model(-19, `gpt-${i}`), tokens(-19, [i + 1, 0, 0, 0], [1, 0, 0, 0])]).flat()]);
    await scanner.pass();
    expect(sent.map(f => f.models.length)).toEqual([32, 1]);
    expect(new Set(sent.map(f => f.turn_id)).size).toBe(2);
    expect(Object.values(summed())).toEqual(Array(33).fill([1, 0, 0, 0]));
  });

  it('counts only newer use when a log is cut short or replaced', async () => {
    const first = [meta(-20), model(-20), tokens(-19, [100, 0, 0, 10])];
    put(rollout(1), [...first, ...Array(9).fill(prose(-18))]);
    await scanner.pass();
    clock += 1000;
    put(rollout(1), [...first, tokens(-1, [120, 0, 0, 12], [20, 0, 0, 2])]);
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [120, 0, 0, 12] });
    clock += 1000;
    fs.rmSync(rollout(1));
    fs.writeFileSync(path.join(dir, 'other'), ''); // takes the freed inode
    put(rollout(1), [...first, tokens(-1, [120, 0, 0, 12], [20, 0, 0, 2]), ...Array(9).fill(prose(-1)), tokens(0, [121, 0, 0, 12], [1, 0, 0, 0])]);
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [121, 0, 0, 12] });
  });

  it('looks back seven days, using older records only as the starting total', async () => {
    const old = -9 * 24 * 60;
    put(rollout(1, '2026/06/01'), [meta(old), model(old), tokens(old, [100, 0, 0, 10]), tokens(-5, [110, 0, 0, 11], [10, 0, 0, 1])]);
    put(rollout(2, '2026/06/01'), [meta(old), model(old), tokens(old, [100, 0, 0, 10])], { mtime: NOW + old * 60_000 });
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [10, 0, 0, 1] });
  });

  it('finds an old thread that goes on, at the latest in a full pass, also once archived', async () => {
    for (let i = 0; i < 2; i += 1) await scanner.pass();
    const file = path.join(home, 'archived_sessions', path.basename(rollout(1)));
    put(file, [meta(-20), model(-20), tokens(-19, [10, 0, 0, 1])]);
    for (let i = 0; i < 16; i += 1) await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [10, 0, 0, 1] });
  });

  it('passes over a line too long to hold, and records it does not know', async () => {
    put(rollout(1), [meta(-20), model(-20)]);
    put(rollout(1), JSON.stringify({ type: 'response_item', payload: 'x'.repeat(3 * 1024 * 1024) }) + '\nnot json "token_count"\n'
      + jsonl([{ type: 'event_msg', payload: null }, { type: 'event_msg', payload: { type: 'token_count', info: null } }, tokens(-19, [10, 0, 0, 1])]), { append: true });
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [10, 0, 0, 1] });
  });

  it('spreads a long backlog over passes and still counts all of it once', async () => {
    for (let n = 1; n <= 3; n += 1) {
      put(rollout(n), [meta(-20), model(-20), ...Array.from({ length: 50 }, (_, i) => tokens(-19 + i / 10, [10 * (i + 1), 0, 0, i + 1], [10, 0, 0, 1]))]);
    }
    scanner = make({ maxPassBytes: 4000 });
    let passes = 1;
    while (await scanner.pass()) passes += 1;
    expect(passes).toBeGreaterThan(5);
    expect(summed()).toEqual({ 'gpt-a': [1500, 0, 0, 150] });
    expect(new Set(sent.map(f => f.turn_id)).size).toBe(sent.length);
  });
});

describe('delivery', () => {
  const run = () => put(rollout(1), [meta(-20), model(-20), tokens(-19, [10, 0, 0, 1])]);

  it('sends the same batch again after a stop before it was delivered, and reads nothing new until then', async () => {
    run();
    await make({ publish: frame => { sent.push(frame); return true; } }).pass();
    clock += 1000;
    put(rollout(1), [tokens(-1, [30, 0, 0, 3], [20, 0, 0, 2])], { append: true });
    expect(await scanner.pass()).toBe(true);
    expect(sent[1]).toEqual(sent[0]);
    await scanner.pass();
    expect(summed(sent.slice(1))).toEqual({ 'gpt-a': [30, 0, 0, 3] });
  });

  it('does not queue a frame twice while it waits, and sends it again once it was dropped', async () => {
    run();
    let evicted;
    scanner = make({ publish: (frame, delivered, dropped) => { sent.push(frame); evicted = dropped; return true; } });
    await scanner.pass();
    await scanner.pass();
    expect(sent).toHaveLength(1);
    evicted();
    await scanner.pass();
    expect(sent).toHaveLength(2);
  });

  it('waits until it knows who it sends to', async () => {
    run();
    who = null;
    expect(await scanner.pass()).toBe(true);
    expect(sent).toEqual([]);
    who = 'journal-a#1';
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [10, 0, 0, 1] });
  });

  it('tells a new journal or account nothing from before the pairing, waiting frames included', async () => {
    run();
    await make({ publish: () => false }).pass(); // saved, never delivered
    who = 'journal-a#2';
    clock += 60_000;
    await scanner.pass();
    expect(sent).toEqual([]);
    // A restart later on does not move the start.
    clock += 60_000;
    put(rollout(1), [tokens(1.5, [30, 0, 0, 3], [20, 0, 0, 2])], { append: true });
    scanner = make();
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [20, 0, 0, 2] });
  });

  it('counts from now on when its saved positions are unreadable', async () => {
    run();
    fs.writeFileSync(path.join(dir, 'state.json'), '{"logs":');
    await scanner.pass();
    clock += 60_000;
    put(rollout(1), [tokens(1, [30, 0, 0, 3], [20, 0, 0, 2])], { append: true });
    await scanner.pass();
    expect(summed()).toEqual({ 'gpt-a': [20, 0, 0, 2] });
  });

  it('sends nothing when the batch cannot be saved', async () => {
    run();
    scanner = make({ fs: { ...fs, writeFileSync: () => { throw new Error('full'); } } });
    await expect(scanner.pass()).rejects.toThrow('full');
    expect(sent).toEqual([]);
    // Nothing was taken as read either.
    await make().pass();
    expect(summed()).toEqual({ 'gpt-a': [10, 0, 0, 1] });
  });

  it('forgets logs idle for longer than it looks back', async () => {
    run();
    await scanner.pass();
    clock += LOOK_BACK_MS + 2 * 24 * 3600_000;
    put(rollout(2, '2026/06/19'), [meta(0), model(0), { ...tokens(0, [1, 0, 0, 1]), timestamp: new Date(clock).toISOString() }]);
    await scanner.pass();
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'))).logs)).toEqual([`codex:${id(2)}`]);
  });
});

describe('Claude sub-agent logs', () => {
  const log = (name, sub = '') => path.join(dir, 'projects', '-work', 'chat-1', 'subagents', sub, `agent-${name}.jsonl`);
  const user = min => ({ timestamp: at(min), type: 'user', message: { content: 'PRIVATE' } });
  const reply = (min, msg, [i, r, w, o], name = 'claude-x') => ({ timestamp: at(min), type: 'assistant', isSidechain: true,
    message: { id: msg, model: name, usage: { input_tokens: i, cache_read_input_tokens: r, cache_creation_input_tokens: w, output_tokens: o } } });

  it('counts a message once, by its last usage, also when its blocks fall in two passes', async () => {
    put(log('a1'), [user(-9), reply(-8, 'm1', [1, 100, 10, 2]), reply(-8, 'm1', [1, 100, 10, 2]), reply(-7, 'm2', [2, 200, 0, 1]), reply(-7, 'x', [9, 9, 9, 9], '<synthetic>')]);
    put(log('b1', 'workflows/run1'), [user(-9), reply(-8, 'm3', [5, 0, 0, 5])]);
    await scanner.pass();
    clock += 1000;
    put(log('a1'), [reply(-7, 'm2', [2, 200, 0, 6])], { append: true });
    await scanner.pass();
    expect(summed()).toEqual({ 'claude-x': [8, 300, 10, 13] });
    expect(sent[0]).toMatchObject({ convo_id: 'chat-1', agent: 'claude' });
  });

  it("leaves out the parent's message that opens a fork's log", async () => {
    put(log('f1'), [{ type: 'fork-context-ref' }, reply(-9, 'parent', [1, 1000, 0, 50]), user(-9), reply(-8, 'own', [1, 10, 0, 2])]);
    await scanner.pass();
    expect(summed()).toEqual({ 'claude-x': [1, 10, 0, 2] });
  });
});

it('looks in the usual Codex homes and the ones set', () => {
  fs.mkdirSync(path.join(dir, '.codex-homes', 'second'), { recursive: true });
  expect(codexUsageHomes({ CODEX_HOME: path.join(dir, '.codex'), MATRON_CODEX_USAGE_HOMES: ['/srv/a', ' '].join(path.delimiter) }, dir))
    .toEqual([path.join(dir, '.codex'), path.join(dir, '.codex-homes', 'second'), '/srv/a']);
});

it('waits after the start, then looks again on its slow timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const homes = vi.fn(() => []);
    scanner = make({ codexHomes: homes, random: () => 0 });
    scanner.start();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(homes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await scanner.pass();
    const seen = homes.mock.calls.length;
    await new Promise(r => setImmediate(r));
    await vi.advanceTimersByTimeAsync(SCAN_EVERY_MS);
    expect(homes.mock.calls.length).toBeGreaterThan(seen);
  } finally { vi.useRealTimers(); }
});
