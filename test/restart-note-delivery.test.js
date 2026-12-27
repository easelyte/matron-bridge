import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNoteDelivery, createHeldNotes, NOTE_FIRST_DELAY_MS, NOTE_RETRY_MS, NOTE_MAX_ATTEMPTS,
} from '../lib/restart-note-delivery.js';
import { createRestartNotes, takeNoteDeliveries } from '../lib/restart-notes.js';

const NOW = 1_800_000_000_000;

// A manual scheduler: timers run when the test says so, in due order.
function clock() {
  const state = { t: 0, timers: [] };
  const schedule = (fn, ms) => { const timer = { at: state.t + ms, fn }; state.timers.push(timer); return timer; };
  const cancelTimer = (timer) => { state.timers = state.timers.filter(x => x !== timer); };
  const advance = async (ms) => {
    const end = state.t + ms;
    for (;;) {
      state.timers.sort((a, b) => a.at - b.at);
      const next = state.timers[0];
      if (!next || next.at > end) break;
      state.timers.shift();
      state.t = next.at;
      next.fn();
      // Let the async attempt settle before the next timer.
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    state.t = end;
  };
  return { state, schedule, cancelTimer, advance, now: () => NOW + state.t };
}

const note = (convoId, extra = {}) => ({ convoId, text: `note for ${convoId}`, writtenAt: 1, ageMs: 0, interrupted: false, ...extra });
const key = (n) => ({ convoId: n.convoId, writtenAt: n.writtenAt });

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-delivery-'));
  const file = path.join(dir, 'notes.json');
  return { file, store: createRestartNotes({ file, now: () => NOW }) };
}

// results: per-convo list of outcomes for deliver, in order.
function setup(results, opts = {}) {
  const c = clock();
  const calls = [];
  const cards = [];
  const discards = [];
  const logs = [];
  const queue = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, [...v]]));
  const delivery = createNoteDelivery({
    deliver: async (n) => { calls.push({ ...n, at: c.state.t }); const r = queue[n.convoId].shift(); if (r instanceof Error) throw r; return r; },
    recover: (n) => { cards.push(n.convoId); if (opts.recoverThrows) throw new Error('card failed'); return opts.cardPublished === false ? false : true; },
    discard: (entries) => { discards.push(entries); if (opts.discardThrows) throw new Error('EACCES'); },
    schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now, log: (m) => logs.push(m),
  });
  return { c, calls, cards, discards, logs, delivery };
}

describe('resume note delivery', () => {
  it('delivers once after the first delay and then removes that note', async () => {
    const t = setup({ a: [true] });
    const a = note('a');
    t.delivery.start([a], [key(a)]);
    expect(t.calls).toHaveLength(0);
    await t.c.advance(NOTE_FIRST_DELAY_MS);
    expect(t.calls).toHaveLength(1);
    expect(t.cards).toEqual([]);
    expect(t.discards).toEqual([[a]]);
    await t.c.advance(10 * NOTE_RETRY_MS);
    expect(t.calls).toHaveLength(1);
  });

  it('retries a failed delivery after the backoff and keeps the note until it works', async () => {
    const t = setup({ a: [false, true] });
    t.delivery.start([note('a')], [key(note('a'))]);
    await t.c.advance(NOTE_FIRST_DELAY_MS);
    expect(t.calls).toHaveLength(1);
    expect(t.discards).toEqual([]);
    await t.c.advance(NOTE_RETRY_MS - 1);
    expect(t.calls).toHaveLength(1);
    await t.c.advance(1);
    expect(t.calls).toHaveLength(2);
    expect(t.discards).toHaveLength(1);
    expect(t.cards).toEqual([]);
  });

  it('a note the session refused (the router answered false) is retried, then delivered', async () => {
    // What deliverRestartNote makes of the router's answer: false is a
    // refusal (an open approval or an unfinished prompt got a notice
    // instead), anything else was taken.
    const router = [false, undefined];
    const c = clock();
    const discards = [];
    const cards = [];
    createNoteDelivery({
      deliver: async () => router.shift() !== false,
      recover: (n) => { cards.push(n.convoId); return true; },
      discard: (e) => discards.push(e),
      schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now,
    }).start([note('a')], [key(note('a'))]);
    await c.advance(NOTE_FIRST_DELAY_MS);
    expect(router).toHaveLength(1);
    expect(discards).toEqual([]);
    await c.advance(NOTE_RETRY_MS);
    expect(router).toHaveLength(0);
    expect(discards).toHaveLength(1);
    expect(cards).toEqual([]);
  });

  it('counts a throw and a non-true result as failures, and numbers the attempts', async () => {
    const t = setup({ a: [new Error('boom'), undefined, true] });
    t.delivery.start([note('a')], []);
    await t.c.advance(NOTE_FIRST_DELAY_MS + 2 * NOTE_RETRY_MS);
    expect(t.calls.map(c => c.attempt)).toEqual([1, 2, 3]);
    expect(t.cards).toEqual([]);
    expect(t.discards).toHaveLength(1);
  });

  it('publishes the Carry on card after the last attempt and then removes the note', async () => {
    const t = setup({ a: [false, false, false] });
    t.delivery.start([note('a')], [key(note('a'))]);
    await t.c.advance(NOTE_FIRST_DELAY_MS + (NOTE_MAX_ATTEMPTS - 1) * NOTE_RETRY_MS);
    expect(t.calls).toHaveLength(NOTE_MAX_ATTEMPTS);
    expect(t.cards).toEqual(['a']);
    expect(t.discards).toEqual([[note('a')]]);
    await t.c.advance(10 * NOTE_RETRY_MS);
    expect(t.calls).toHaveLength(NOTE_MAX_ATTEMPTS);
  });

  it('keeps the note when the card was not published (false) or threw', async () => {
    for (const opts of [{ cardPublished: false }, { recoverThrows: true }]) {
      const t = setup({ a: [false, false, false] }, opts);
      t.delivery.start([note('a')], []);
      await t.c.advance(NOTE_FIRST_DELAY_MS + 2 * NOTE_RETRY_MS);
      expect(t.cards).toEqual(['a']);
      expect(t.discards).toEqual([]);
      expect(t.logs.join('\n')).toMatch(/keeping the note for the next boot/);
    }
  });

  it('removes each note as soon as it is dealt with, not when the others settle', async () => {
    const t = setup({ a: [true], b: [false, false, false] });
    const a = note('a');
    const b = note('b', { writtenAt: 2 });
    t.delivery.start([a, b], [key(a), key(b)]);
    await t.c.advance(NOTE_FIRST_DELAY_MS);
    expect(t.calls.map(c => c.convoId)).toEqual(['a', 'b']);
    // A is gone from disk while B is still failing: a restart now cannot redeliver A.
    expect(t.discards).toEqual([[a]]);
    await t.c.advance(2 * NOTE_RETRY_MS);
    expect(t.discards).toEqual([[a], [b]]);
  });

  it('measures the note age at the time of each attempt', async () => {
    const t = setup({ a: [false, true] });
    t.delivery.start([note('a', { ageMs: 5_000 })], []);
    await t.c.advance(NOTE_FIRST_DELAY_MS + NOTE_RETRY_MS);
    expect(t.calls[0].ageMs).toBe(5_000 + NOTE_FIRST_DELAY_MS);
    expect(t.calls[1].ageMs).toBe(5_000 + NOTE_FIRST_DELAY_MS + NOTE_RETRY_MS);
  });

  it('removes the notes it was not asked to deliver (dropped ones) straight away', () => {
    const t = setup({});
    const gone = { convoId: 'gone', writtenAt: 1 };
    t.delivery.start([], [gone]);
    expect(t.discards).toEqual([[gone]]);
  });

  it('a failed removal is logged, not thrown', async () => {
    const t = setup({ a: [true] }, { discardThrows: true });
    t.delivery.start([note('a')], []);
    await t.c.advance(NOTE_FIRST_DELAY_MS);
    expect(t.logs.join('\n')).toMatch(/could not remove the delivered note for convo=a: EACCES/);
  });

  it('stop() cancels the pending retries: nothing is delivered, carded or removed afterwards', async () => {
    const t = setup({ a: [false, true] });
    t.delivery.start([note('a')], [key(note('a'))]);
    await t.c.advance(NOTE_FIRST_DELAY_MS);
    expect(t.calls).toHaveLength(1);
    t.delivery.stop();
    await t.c.advance(10 * NOTE_RETRY_MS);
    expect(t.calls).toHaveLength(1);
    expect(t.cards).toEqual([]);
    expect(t.discards).toEqual([]);
  });

  it('halted() cancels the pending retries and ignores an attempt in flight, without stop()', async () => {
    let down = false;
    const t = setup({ a: [false, true] });
    const c = clock();
    const calls = [];
    const cards = [];
    const discards = [];
    const delivery = createNoteDelivery({
      deliver: async (n) => { calls.push(n.attempt); return false; },
      recover: (n) => { cards.push(n.convoId); return true; },
      discard: (e) => discards.push(e),
      schedule: c.schedule, cancelTimer: c.cancelTimer, halted: () => down, now: c.now,
    });
    delivery.start([note('a')], []);
    await c.advance(NOTE_FIRST_DELAY_MS);
    expect(calls).toEqual([1]);
    down = true;
    await c.advance(10 * NOTE_RETRY_MS);
    expect(calls).toEqual([1]);
    expect(cards).toEqual([]);
    expect(discards).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it('stop() during a delivery in flight: its result is ignored (no card, no removal)', async () => {
    const c = clock();
    const cards = [];
    const discards = [];
    let release;
    const delivery = createNoteDelivery({
      deliver: () => new Promise((resolve) => { release = resolve; }),
      recover: (n) => { cards.push(n.convoId); return true; },
      discard: (e) => discards.push(e),
      schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now, maxAttempts: 1,
    });
    delivery.start([note('a')], []);
    await c.advance(NOTE_FIRST_DELAY_MS);
    delivery.stop();
    release(false);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(cards).toEqual([]);
    expect(discards).toEqual([]);
  });
});

describe('resume note delivery at shutdown', () => {
  it('a send in flight that succeeds after halted() still removes its note', async () => {
    let down = false;
    const c = clock();
    const discards = [];
    let release;
    const delivery = createNoteDelivery({
      deliver: () => new Promise((resolve) => { release = resolve; }),
      discard: (e) => discards.push(e),
      schedule: c.schedule, cancelTimer: c.cancelTimer, halted: () => down, now: c.now,
    });
    delivery.start([note('a')], []);
    await c.advance(NOTE_FIRST_DELAY_MS);
    down = true;
    release(true);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(discards).toHaveLength(1);
    expect(discards[0][0].convoId).toBe('a');
  });

  it('a send in flight that succeeds after stop() still removes its note', async () => {
    const c = clock();
    const discards = [];
    let release;
    const delivery = createNoteDelivery({
      deliver: () => new Promise((resolve) => { release = resolve; }),
      discard: (e) => discards.push(e),
      schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now,
    });
    delivery.start([note('a')], []);
    await c.advance(NOTE_FIRST_DELAY_MS);
    delivery.stop();
    release(true);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(discards).toHaveLength(1);
  });
});

describe('resume note delivery against the real note store', () => {
  // One boot: peek the notes, choose deliveries, deliver with `results`.
  async function boot(store, results, { crashBeforeRemoval = false } = {}) {
    const c = clock();
    let taken = [];
    const { deliveries } = takeNoteDeliveries({
      store: { take: () => { taken = store.peek(); return taken; } },
      stale: [], resumable: new Set(['c1', 'c2']), now: () => NOW,
    });
    const delivered = [];
    const cards = [];
    const delivery = createNoteDelivery({
      deliver: async (n) => { delivered.push(n.convoId); return results.shift(); },
      recover: (n) => { cards.push(n.convoId); return true; },
      discard: crashBeforeRemoval ? () => { throw new Error('crashed before the note was removed'); } : (entries) => store.discard(entries),
      schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now,
    });
    delivery.start(deliveries, taken);
    await c.advance(NOTE_FIRST_DELAY_MS + NOTE_MAX_ATTEMPTS * NOTE_RETRY_MS);
    return { delivered, cards };
  }

  it('a crash before delivery delivers the note exactly once at the next boot', async () => {
    const { store } = tmpStore();
    store.put('c1', 'carry on with the migration');
    // First boot dies before any timer fires: nothing was delivered or removed.
    takeNoteDeliveries({ store: { take: () => store.peek() }, stale: [], resumable: new Set(['c1']), now: () => NOW });
    const second = await boot(store, [true]);
    expect(second.delivered).toEqual(['c1']);
    const third = await boot(store, [true]);
    expect(third.delivered).toEqual([]);
  });

  it('a crash after a successful delivery but before the removal delivers it once more (at-least-once)', async () => {
    const { store } = tmpStore();
    store.put('c1', 'carry on with the migration');
    const first = await boot(store, [true], { crashBeforeRemoval: true });
    expect(first.delivered).toEqual(['c1']);
    const second = await boot(store, [true]);
    expect(second.delivered).toEqual(['c1']);
    const third = await boot(store, [true]);
    expect(third.delivered).toEqual([]);
  });

  it('a note delivered early is already gone when a later note is still failing', async () => {
    const { store } = tmpStore();
    store.put('c1', 'first');
    store.put('c2', 'second');
    const c = clock();
    let taken = [];
    const { deliveries } = takeNoteDeliveries({
      store: { take: () => { taken = store.peek(); return taken; } }, stale: [], resumable: new Set(['c1', 'c2']), now: () => NOW,
    });
    const delivery = createNoteDelivery({
      deliver: async (n) => n.convoId === 'c1',
      recover: () => true, discard: (e) => store.discard(e), schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now,
    });
    delivery.start(deliveries, taken);
    await c.advance(NOTE_FIRST_DELAY_MS);
    expect(store.peek().map(n => n.convoId)).toEqual(['c2']);
  });

  it('a note written for the next restart while retrying survives the removal', async () => {
    const { store } = tmpStore();
    store.put('c1', 'old');
    const c = clock();
    let taken = [];
    const { deliveries } = takeNoteDeliveries({
      store: { take: () => { taken = store.peek(); return taken; } }, stale: [], resumable: new Set(['c1', 'c2']), now: () => NOW,
    });
    const delivery = createNoteDelivery({ deliver: async () => true, discard: (e) => store.discard(e), schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now });
    delivery.start(deliveries, taken);
    store.put('c2', 'for the next restart');
    await c.advance(NOTE_FIRST_DELAY_MS);
    expect(store.peek().map(n => n.convoId)).toEqual(['c2']);
  });

  it('notes the choice step dropped are removed with the first delivery step', async () => {
    const { store } = tmpStore();
    store.put('not-resumable', 'x');
    store.put('c1', 'y');
    const c = clock();
    let taken = [];
    const { deliveries } = takeNoteDeliveries({
      store: { take: () => { taken = store.peek(); return taken; } }, stale: [], resumable: new Set(['c1']), now: () => NOW,
    });
    createNoteDelivery({ deliver: async () => true, discard: (e) => store.discard(e), schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now }).start(deliveries, taken);
    expect(store.peek().map(n => n.convoId)).toEqual(['c1']);
  });
});

describe('a note held back for a background-work card', () => {
  const boot = (store, stale) => {
    const c = clock();
    let taken = [];
    const r = takeNoteDeliveries({
      store: { take: () => { taken = store.peek(); return taken; } }, stale, resumable: new Set(['c1', 'c2']), now: () => NOW,
    });
    const held = createHeldNotes({ discard: (e) => store.discard(e) });
    held.hold(r.held);
    createNoteDelivery({ deliver: async () => true, discard: (e) => store.discard(e), schedule: c.schedule, cancelTimer: c.cancelTimer, now: c.now })
      .start(r.deliveries, taken, r.held);
    return { held, r };
  };
  const background = [{ convoId: 'c1', kind: 'background', bootId: 'b1', ageMs: 5 }];

  it('stays on disk until its card has been published', () => {
    const { store } = tmpStore();
    store.put('c1', 'finish the deploy check');
    const { held } = boot(store, background);
    expect(store.peek().map(n => n.convoId)).toEqual(['c1']);
    held.carded('c1');
    expect(store.peek()).toEqual([]);
  });

  it('a card that was not published leaves the note for the next boot, which delivers it', () => {
    const { store } = tmpStore();
    store.put('c1', 'finish the deploy check');
    const { held } = boot(store, background);
    expect(held.peek('c1')).toBe(null);
    // Next boot: the marker is gone, so the note is an ordinary delivery.
    const next = takeNoteDeliveries({ store: { take: () => store.peek() }, stale: [], resumable: new Set(['c1']), now: () => NOW });
    expect(next.deliveries.map(d => d.text)).toEqual(['finish the deploy check']);
  });

  it('Carry on gets the whole note, and keeps it until it has been sent', () => {
    const { store } = tmpStore();
    const long = `${'a'.repeat(1990)} the end`;
    store.put('c1', long);
    const { held } = boot(store, background);
    held.carded('c1');
    const got = held.peek('c1');
    expect(got.text).toBe(long);
    expect(Number.isFinite(got.writtenAt)).toBe(true);
    // A send that failed: the note is still there for the next tap.
    expect(held.peek('c1')).toBe(got);
    held.sent(got);
    expect(held.peek('c1')).toBe(null);
  });

  it('keeps the causes stored with the note', () => {
    const { store } = tmpStore();
    store.put('c1', 'n', [{ kind: 'user_message', ref: 'c1:3', at: 5 }]);
    const { held } = boot(store, background);
    held.carded('c1');
    expect(held.peek('c1').causes.map(c => c.kind)).toEqual(['user_message']);
  });

  it('a note written for the next restart after the card survives', () => {
    const { store } = tmpStore();
    store.put('c1', 'old');
    const { held } = boot(store, background);
    store.put('c2', 'for the next restart');
    held.carded('c1');
    expect(store.peek().map(n => n.convoId)).toEqual(['c2']);
  });

  it('a failed removal is logged, not thrown, and Carry on still gets the note', () => {
    const logs = [];
    const held = createHeldNotes({ discard: () => { throw new Error('disk full'); }, log: (m) => logs.push(m) });
    held.hold([{ convoId: 'c1', text: 'n', writtenAt: 1 }]);
    expect(() => held.carded('c1')).not.toThrow();
    expect(logs.join(' ')).toMatch(/disk full/);
    expect(held.peek('c1').text).toBe('n');
  });

  // What the Carry on tap does with the result of its send (index.js
  // carryOnFromButton), over the real held-note registry.
  const tap = async (held, convoId, send) => {
    const note = held.peek(convoId);
    if (!note) return null;
    const sent = (await send(note)) !== false;
    if (sent) held.sent(note);
    return sent;
  };

  it('a send the session refused keeps the note for the next Carry on', async () => {
    const { store } = tmpStore();
    store.put('c1', 'finish the deploy check');
    const { held } = boot(store, background);
    held.carded('c1');
    // The router answers false when it only posted a notice (an open
    // approval or an unfinished prompt took the place of the turn).
    expect(await tap(held, 'c1', async () => false)).toBe(false);
    expect(held.peek('c1').text).toBe('finish the deploy check');
    const seen = [];
    expect(await tap(held, 'c1', async (n) => { seen.push(n.text); })).toBe(true);
    expect(seen).toEqual(['finish the deploy check']);
    expect(held.peek('c1')).toBe(null);
  });

  it('Carry on with a question drawn only in part on screen keeps the note', async () => {
    // The router's own mapping of the resolver's answer, lifted from
    // index.js so the test runs the line that decides it.
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const line = index.match(/if \(interactiveAnswer === [^\n]*\) return false;/)[0];
    const route = new Function('interactiveAnswer', `${line} return undefined;`);
    expect(route(true)).toBe(undefined);
    expect(route('blocked')).toBe(false);
    const { store } = tmpStore();
    store.put('c1', 'finish the deploy check');
    const { held } = boot(store, background);
    held.carded('c1');
    expect(await tap(held, 'c1', async () => route('refused'))).toBe(false);
    expect(held.peek('c1').text).toBe('finish the deploy check');
    // The question finished drawing and was answered; the next Carry on is taken.
    expect(await tap(held, 'c1', async () => route(false))).toBe(true);
    expect(held.peek('c1')).toBe(null);
  });

  it('a chat with no held note has nothing to take', () => {
    const held = createHeldNotes({});
    held.carded('nope');
    expect(held.peek('nope')).toBe(null);
    held.sent({ convoId: 'nope' });
  });
});

describe('resume note delivery wiring', () => {
  it('a delivered note keeps its causes through the retry layer and merges with the bridge cause', async () => {
    const { mergeCauses, bridgeCause } = await import('../lib/turn-cause.js');
    const user = { kind: 'user_message', ref: 'c1:3', at: 5 };
    const seen = [];
    const timers = [];
    const nd = createNoteDelivery({
      deliver: async (n) => { seen.push(mergeCauses([bridgeCause('restart_note'), n.causes])); return true; },
      schedule: (fn) => { timers.push(fn); return timers.length; }, cancelTimer: () => {},
    });
    nd.start([{ convoId: 'c1', text: 't', writtenAt: 1, ageMs: 0, causes: [user] }], []);
    timers.shift()();
    await Promise.resolve();
    expect(seen[0].map(c => c.kind)).toEqual(['other', 'user_message']);
    expect(seen[0][0].ref).toBe('bridge:restart_note');
  });

  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  it('removes a held note only once its card is published, and Carry on sends the whole note', () => {
    expect(index).toMatch(/heldRestartNotes\.hold\(noteResult\.held\)/);
    expect(index).toMatch(/restartNoteDelivery\.start\(noteResult\.deliveries, taken, noteResult\.held\)/);
    const loop = index.slice(index.indexOf('const published = journalPublishCardForConvo(rec.convoId'));
    expect(loop.slice(0, 900)).toMatch(/if \(published\) \{\s*heldRestartNotes\.carded\(rec\.convoId\);/);
    expect(index).toMatch(/carryOnConvo: carryOnFromButton,/);
    const fn = index.slice(index.indexOf('function carryOnFromButton'), index.indexOf('function carryOnFromButton') + 900);
    expect(fn).toMatch(/heldRestartNotes\.peek\(convoId\)/);
    expect(fn).toMatch(/if \(sent\) heldRestartNotes\.sent\(note\);/);
    expect(fn).toMatch(/restartNoteTurnText\(note\.text, note\.ageMs, /);
    expect(fn).not.toMatch(/Date\.now\(\)/);
    expect(fn).toMatch(/causes: mergeCauses\(\[bridgeCause\('restart_note'\), note\.causes\]\)/);
  });

  it('the text router reports a text it only answered with a notice as not delivered', () => {
    const fn = index.slice(index.indexOf('async function journalRouteTextToSession('));
    const codex = fn.slice(fn.indexOf('if (session.codexPrompts?.active'), fn.indexOf('const interactiveAnswer ='));
    expect(codex).toMatch(/if \(!answer\) \{\s*journalPublishNotice\([^\n]*Choose one of Codex[^\n]*\n(\s*\/\/[^\n]*\n)*\s*return false;\s*\}\s*return;\s*\}/);
    const incomplete = fn.slice(fn.indexOf('INCOMPLETE_PROMPT_NOTICE);'), fn.indexOf('INCOMPLETE_PROMPT_NOTICE);') + 200);
    expect(incomplete).toMatch(/INCOMPLETE_PROMPT_NOTICE\);\n(\s*\/\/[^\n]*\n)*\s*return false;\n\s*\}/);
    // A question drawn only in part: the resolver posts the notice itself and
    // answers 'refused', which the router must not pass on as delivered.
    const resolver = index.slice(index.indexOf('function maybeResolveInteractivePrompt('), index.indexOf('function maybeResolveInteractivePrompt(') + 500);
    expect(resolver).toMatch(/if \(p\.questionComplete === false\) \{[\s\S]*?INCOMPLETE_PROMPT_NOTICE\);\s*return 'refused';/);
    expect(fn.slice(0, fn.indexOf('if (session.waitingForAnswer)'))).toMatch(/if \(interactiveAnswer === 'blocked' \|\| interactiveAnswer === 'refused'\) return false;/);
    // Both callers that keep a note until it is taken read false as "not sent".
    const carry = index.slice(index.indexOf('async function carryOnConvo('), index.indexOf('async function carryOnFromButton'));
    expect(carry).toMatch(/return result !== false;/);
    const deliver = index.slice(index.indexOf('async function deliverRestartNote'), index.indexOf('function publishNoteRecoveryCard'));
    expect(deliver).toMatch(/return result !== false;/);
  });

  it('reads the notes with peek and removes them only through the delivery', () => {
    expect(index).toMatch(/store: \{ take: \(\) => \{ taken = restartNotes\.peek\(\)/);
    expect(index).toMatch(/discard: \(entries\) => restartNotes\.discard\(entries\)/);
    expect(index).not.toMatch(/restartNotes\.take\(/);
  });
  it('delivers through a function that reports failure, with a bridge `other` cause', () => {
    const fn = index.slice(index.indexOf('async function deliverRestartNote'), index.indexOf('function publishNoteRecoveryCard'));
    expect(fn).toMatch(/journalRouteTextToSession\(target,/);
    expect(fn).toMatch(/causes: mergeCauses\(\[bridgeCause\('restart_note'\), note\.causes\]\)/);
    expect(fn).toMatch(/return false;/);
  });
  it('refuses to deliver while shutting down, and the delivery is told the bridge is going down', () => {
    const fn = index.slice(index.indexOf('async function deliverRestartNote'), index.indexOf('function publishNoteRecoveryCard'));
    expect(fn).toMatch(/if \(shuttingDown\) return false;/);
    const shutdown = index.slice(index.indexOf('async function gracefulShutdown'));
    expect(index).toMatch(/halted: \(\) => shuttingDown,/);
    expect(shutdown).not.toMatch(/restartNoteDelivery/);
  });
  it('posts the resuming notice on the first attempt only', () => {
    const fn = index.slice(index.indexOf('async function deliverRestartNote'), index.indexOf('function publishNoteRecoveryCard'));
    expect(fn).toMatch(/note\.attempt > 1 \? ''/);
    expect(index).toMatch(/if \(!JOURNAL_ENABLED \|\| !convoId \|\| !body\) return;/);
  });
  it('reports whether the recovery card was published', () => {
    const fn = index.slice(index.indexOf('function publishNoteRecoveryCard'), index.indexOf('function publishNoteRecoveryCard') + 700);
    expect(fn).toMatch(/if \(!JOURNAL_ENABLED\) return false;/);
    expect(fn).toMatch(/return journalPublishCardForConvo\(/);
  });
});
