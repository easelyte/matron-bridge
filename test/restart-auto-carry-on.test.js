import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planRestartAutoCarryOn, restartAutoCarryOnEnabled, loadHistory, saveHistory,
  saveWaiting, takeWaiting, mergeWaiting,
  MAX_AGE_MS, LOOP_WINDOW_MS, LOOP_MAX_BOOTS, HISTORY_MAX, RESTART_AUTO_CARRY_ON_TEXT,
  RESTART_AUTO_CARRY_ON_BACKGROUND_TEXT, restartAutoCarryOnBackgroundEnabled, restartAutoCarryOnText,
} from '../lib/restart-auto-carry-on.js';
import * as carry from '../lib/restart-auto-carry-on.js';
import { createInflightMarker } from '../lib/inflight-marker.js';
import { createRestartNotes, takeNoteDeliveries, restartNoteTurnText } from '../lib/restart-notes.js';
import { createNoteDelivery, createHeldNotes } from '../lib/restart-note-delivery.js';
import { selectAutoCarryOn, takeSelfRestartStamp } from '../lib/code-update-restart.js';
import { bridgeCause, mergeCauses, userMessageCause } from '../lib/turn-cause.js';

// Chats cut off by a restart nobody planned carry on by themselves at the
// next boot, unless the bridge keeps dying (then a person has to look).

const T0 = Date.parse('2026-11-02T08:00:00Z');
const rec = (convoId, ageS, extra = {}) => ({ convoId, bootId: 'boot-0', ageMs: ageS * 1000, ...extra });

describe('restartAutoCarryOnEnabled', () => {
  it('is on unless switched off', () => {
    for (const v of [undefined, '', '1', 'on', 'yes']) expect(restartAutoCarryOnEnabled(v)).toBe(true);
    for (const v of ['0', 'false', 'OFF', ' no ']) expect(restartAutoCarryOnEnabled(v)).toBe(false);
  });
});

describe('planRestartAutoCarryOn', () => {
  it('resumes every eligible turn, most recently active first, and remembers the boot', () => {
    const a = rec('a', 300);
    const b = rec('b', 60);
    const c = rec('c', 120);
    const plan = planRestartAutoCarryOn([a, b, c], { now: T0 });
    expect(plan.auto).toEqual([b, c, a]);
    expect(plan.card).toEqual([]);
    expect(plan.history).toEqual([T0]);
    expect(plan.held).toBe(null);
  });

  it('leaves the card for turns the caller rules out and for old ones', () => {
    const mine = rec('mine', 30);
    const foreign = rec('foreign', 30, { foreignPerson: 'someone' });
    const old = rec('old', MAX_AGE_MS / 1000 + 1);
    const noAge = { convoId: 'no-age', bootId: 'boot-0' };
    const plan = planRestartAutoCarryOn([mine, foreign, old, noAge], { now: T0, eligible: r => !r.foreignPerson });
    expect(plan.auto).toEqual([mine]);
    expect(plan.card).toEqual([foreign, old, noAge]);
  });

  it('switched off, everything is a card and nothing is remembered', () => {
    const a = rec('a', 30);
    expect(planRestartAutoCarryOn([a], { now: T0, enabled: false })).toEqual({ auto: [], card: [a], history: [], held: null });
  });

  it('does not count a boot that resumed nothing', () => {
    const old = rec('old', MAX_AGE_MS / 1000 + 1);
    expect(planRestartAutoCarryOn([old], { now: T0 }).history).toEqual([]);
    expect(planRestartAutoCarryOn([], { now: T0 }).history).toEqual([]);
    expect(planRestartAutoCarryOn(null, { now: T0 })).toEqual({ auto: [], card: [], history: [], held: null });
  });

  it('goes back to cards when the bridge keeps dying', () => {
    const a = rec('a', 30);
    const history = Array.from({ length: LOOP_MAX_BOOTS }, (_, i) => T0 - (i + 1) * 60_000);
    const plan = planRestartAutoCarryOn([a], { now: T0, history });
    expect(plan.auto).toEqual([]);
    expect(plan.card).toEqual([a]);
    expect(plan.held).toBe('loop');
    // Held boots are not added: the guard lets go once the window has passed.
    expect(plan.history).toHaveLength(LOOP_MAX_BOOTS);
  });

  it('forgets boots outside the window', () => {
    const a = rec('a', 30);
    const history = [T0 - LOOP_WINDOW_MS - 1, T0 - LOOP_WINDOW_MS - 2, T0 - 60_000];
    const plan = planRestartAutoCarryOn([a], { now: T0, history });
    expect(plan.auto).toEqual([a]);
    expect(plan.history).toEqual([T0 - 60_000, T0]);
  });

  it('ignores junk and future timestamps in the history', () => {
    const a = rec('a', 30);
    const plan = planRestartAutoCarryOn([a], { now: T0, history: ['x', NaN, T0 + 5_000, null] });
    expect(plan.auto).toEqual([a]);
    expect(plan.history).toEqual([T0]);
  });

  it('never lets the history grow past its cap', () => {
    const a = rec('a', 30);
    const history = Array.from({ length: HISTORY_MAX + 5 }, (_, i) => T0 - i);
    const plan = planRestartAutoCarryOn([a], { now: T0, history, loopMaxBoots: 1000 });
    expect(plan.history).toHaveLength(HISTORY_MAX);
    expect(plan.history.at(-1)).toBe(T0);
  });

  it('marks its text so the journal reader can tell the bridge said it', () => {
    expect(RESTART_AUTO_CARRY_ON_TEXT).toMatch(/^\[auto-continue after bridge restart\] /);
  });
});

describe('chats with only background work running', () => {
  const bg = (convoId = 'bg', ageS = 30, extra = {}) => rec(convoId, ageS, { kind: 'background', ...extra });
  const eligible = r => !r.foreignPerson;

  it('is off unless switched on', () => {
    for (const v of [undefined, '', '0', 'false', 'off', 'no', '2']) expect(restartAutoCarryOnBackgroundEnabled(v)).toBe(false);
    for (const v of ['1', 'true', 'ON', ' yes ']) expect(restartAutoCarryOnBackgroundEnabled(v)).toBe(true);
  });

  it('keeps the card with the setting off, and does not count the boot', () => {
    const a = bg();
    expect(planRestartAutoCarryOn([a], { now: T0, eligible })).toEqual({ auto: [], card: [a], history: [], held: null });
  });

  it('resumes with the setting on', () => {
    const a = bg();
    const plan = planRestartAutoCarryOn([a], { now: T0, eligible, background: true });
    expect(plan.auto).toEqual([a]);
    expect(plan.history).toEqual([T0]);
  });

  it('keeps the card for another person\'s turn, even once it is only background work', () => {
    let saved = {};
    const marker = (bootId) => createInflightMarker({ load: () => saved, save: (r) => { saved = { ...r }; }, now: () => T0, bootId });
    const before = marker('boot-0');
    before.noteTurnStart('a', 'room', { foreignPerson: 'someone' });
    before.noteTurnEnd('a', { hasWork: true });
    const stale = marker('boot-1').takeStale(MAX_AGE_MS);
    expect(stale[0]).toMatchObject({ kind: 'background', foreignPerson: 'someone' });
    expect(planRestartAutoCarryOn(stale, { now: T0, eligible, background: true }).card).toEqual(stale);
  });

  it('keeps the card when the loop guard holds, or the work is too old, or all resumes are off', () => {
    const a = bg();
    const history = Array.from({ length: LOOP_MAX_BOOTS }, (_, i) => T0 - (i + 1) * 60_000);
    expect(planRestartAutoCarryOn([a], { now: T0, eligible, background: true, history })).toMatchObject({ auto: [], card: [a], held: 'loop' });
    const old = bg('old', MAX_AGE_MS / 1000 + 1);
    expect(planRestartAutoCarryOn([old], { now: T0, eligible, background: true })).toMatchObject({ auto: [], card: [old] });
    expect(planRestartAutoCarryOn([a], { now: T0, eligible, background: true, enabled: false })).toMatchObject({ auto: [], card: [a] });
  });

  it('says background work stopped, not that a turn was cut off', () => {
    const text = restartAutoCarryOnText(bg());
    expect(text).toBe(RESTART_AUTO_CARRY_ON_BACKGROUND_TEXT);
    expect(text).toMatch(/^\[auto-continue after bridge restart\] /);
    expect(text).toMatch(/commands, monitors and subagents/);
    expect(text).not.toMatch(/turn was (running|cut off)|mid-turn/);
    expect(restartAutoCarryOnText(rec('t', 30))).toBe(RESTART_AUTO_CARRY_ON_TEXT);
  });

  it('carries the note held back for the card into the resumed turn', () => {
    const note = { convoId: 'bg', text: 'check the build log', writtenAt: T0 - 60_000 };
    const { deliveries, stale } = takeNoteDeliveries({
      store: { take: () => [note] }, stale: [bg()], resumable: new Set(['bg']), now: () => T0,
    });
    expect(deliveries).toEqual([]);
    const [a] = planRestartAutoCarryOn(stale, { now: T0, eligible, background: true }).auto;
    expect(restartAutoCarryOnText(a, s => `<${s}>`))
      .toBe(`${RESTART_AUTO_CARRY_ON_BACKGROUND_TEXT} You left yourself this note before the restart: <check the build log>`);
  });
});

describe('background-only chats: order and a second stop', () => {
  const eligible = r => !r.foreignPerson;
  const bg = (convoId, ageS) => rec(convoId, ageS, { kind: 'background' });
  const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-bg-')), 'waiting.json');
  const waiting = (convoId, ageS, extra = {}) => ({ convoId, roomId: null, bootId: 'boot-0', touchedAt: T0 - ageS * 1000, ...extra });

  it('resumes chats cut off mid-turn before background-only ones, however recent', () => {
    const plan = planRestartAutoCarryOn([bg('bg-new', 1), rec('turn-old', 600), bg('bg-old', 700), rec('turn-new', 60)],
      { now: T0, eligible, background: true });
    expect(plan.auto.map(r => r.convoId)).toEqual(['turn-new', 'turn-old', 'bg-new', 'bg-old']);
  });

  it('stays a background chat on the waiting list, behind the mid-turn ones', () => {
    const f = file();
    saveWaiting(f, [waiting('bg', 1, { kind: 'background' }), waiting('turn', 60, { kind: 'turn' })]);
    const got = takeWaiting(f, { now: T0 });
    expect(got.map(r => [r.convoId, r.kind])).toEqual([['bg', 'background'], ['turn', 'turn']]);
    expect(planRestartAutoCarryOn(got, { now: T0, eligible, background: true }).auto.map(r => r.convoId)).toEqual(['turn', 'bg']);
    saveWaiting(f, [waiting('bg', 1, { kind: 'background' })]);
    const off = takeWaiting(f, { now: T0 });
    expect(planRestartAutoCarryOn(off, { now: T0, eligible })).toMatchObject({ auto: [], card: off });
  });

});

describe('history file', () => {
  it('round-trips, and a missing or broken file is an empty history', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-auto-'));
    try {
      const file = path.join(dir, 'history.json');
      expect(loadHistory(file)).toEqual([]);
      expect(saveHistory(file, [T0, T0 + 1])).toBe(true);
      expect(loadHistory(file)).toEqual([T0, T0 + 1]);
      fs.writeFileSync(file, '{not json');
      expect(loadHistory(file)).toEqual([]);
      fs.writeFileSync(file, '{"a":1}');
      expect(loadHistory(file)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says when the history could not be saved', () => {
    expect(saveHistory('/x', [T0], { write: () => { throw new Error('disk full'); } })).toBe(false);
  });
});

describe('boot wiring (index.js)', () => {
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const boot = index.slice(index.indexOf('function publishRestartCarryOnCards()'), index.indexOf('async function main()'));

  it('plans only what the self-restart stamp does not own, with the bridge\'s own eligibility test', () => {
    expect(boot.indexOf('selectAutoCarryOn(')).toBeLessThan(boot.indexOf('planRestartAutoCarryOn('));
    // Not what the stamp owns, even with the self-restart's own carry-on
    // switched off; and nothing while the account is locked.
    expect(boot).toMatch(/planRestartAutoCarryOn\(stale\.filter\(rec => !autoSet\.has\(rec\) && !\(stamp && rec\.bootId === stamp\.bootId\)\), \{\s*enabled: RESTART_AUTO_CARRY_ON && !accountLock\.isLocked\(\),/);
    expect(boot).toMatch(/background: RESTART_AUTO_CARRY_ON_BACKGROUND,\s*eligible: rec => !rec\.foreignPerson && resumable\.has\(rec\.convoId\) && isResumeConvoId\(rec\.convoId\)/);
    expect(index).toMatch(/const RESTART_AUTO_CARRY_ON = restartAutoCarryOnEnabled\(process\.env\.MATRON_RESTART_AUTO_CARRY_ON\)/);
    expect(index).toMatch(/const RESTART_AUTO_CARRY_ON_BACKGROUND = restartAutoCarryOnBackgroundEnabled\(process\.env\.MATRON_RESTART_AUTO_CARRY_ON_BACKGROUND\)/);
  });

  it('staggers the resumes, and counts the boot only at its first real resume', () => {
    expect(boot).toMatch(/carryOnConvo\(rec\.convoId, null, null, restartAutoCarryOnText\(rec, frameSafeBody\), notice, \{ causes \}\)\.then\([\s\S]*?\}\);\s*\}, CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS \+ i \* RESTART_AUTO_CARRY_ON_STAGGER_MS\)/);
    expect(boot).toMatch(/if \(!remembered\) remembered = saveRestartAutoCarryOnHistory\(RESTART_AUTO_CARRY_ON_FILE, unplanned\.history\);/);
    // Nothing is written at plan time.
    expect(boot.match(/saveRestartAutoCarryOnHistory\(/g)).toHaveLength(1);
  });

  it('checks, in order: superseded, shutting down, locked, already live, remembered; then resumes', () => {
    const order = [
      'if (pendingRestartAutoCarryOn.get(rec.convoId) !== timer) return;',
      'if (shuttingDown) return;',
      'dropRestartAutoCarryOn(rec.convoId, { ownTurn: true });',
      'if (accountLock.isLocked()) { cardInstead(rec); return; }',
      'if (findSessionByClaudeSessionId(rec.convoId)?.alive) { showRestartAutoCarryOnNote(rec); sessionStateLatch.settle(rec.convoId); return; }',
      'if (!remember()) { cardInstead(rec); return; }',
      'carryOnConvo(rec.convoId, null, null, restartAutoCarryOnText(rec, frameSafeBody), notice, { causes })',
      'pendingRestartAutoCarryOn.set(rec.convoId, timer);',
    ].map(line => boot.indexOf(line));
    expect(order.every(i => i > -1)).toBe(true);
    expect(order).toEqual(order.slice().sort((a, b) => a - b));
    expect(boot).toMatch(/const publishCard = \(rec\) => \{[\s\S]*?journalPublishCardForConvo\(rec\.convoId, \{[\s\S]*?value: `resume:\$\{rec\.convoId\}`/);
  });

  it('anything else that resumes the chat first cancels its staggered turn', () => {
    const fn = index.slice(index.indexOf('function journalResumeConvo('), index.indexOf('function journalResumeConvo(') + 700);
    expect(fn).toMatch(/dropRestartAutoCarryOn\(convoId\);/);
    // Every way back registers its session, which takes the chat out at once.
    expect(index).toMatch(/set\(key, value\) \{ lastLiveSessionAt = Date\.now\(\); supersedeRestartAutoCarryOn\(value\); return super\.set\(key, value\); \}/);
    expect(index).toMatch(/function supersedeRestartAutoCarryOn\(session\) \{\s*for \(const id of \[session\?\.journalConvoId, session\?\.claudeSessionId\]\) if \(id\) dropRestartAutoCarryOn\(id\);/);
    // And a session whose id is only known later is caught by watching for a live session while
    // chats wait.
    expect(boot).toMatch(/const watch = setInterval\(\(\) => \{\s*for \(const convoId of pendingRestartAutoCarryOn\.keys\(\)\) \{\s*if \(findSessionByClaudeSessionId\(convoId\)\?\.alive\) dropRestartAutoCarryOn\(convoId\);\s*\}\s*if \(pendingRestartAutoCarryOn\.size === 0\) clearInterval\(watch\);\s*\}, 1000\);/);
  });

  it('keeps the waiting chats on disk, and the next boot takes them in', () => {
    // Every way out of the wait goes through one function that also rewrites the file.
    expect(index).toMatch(/function dropRestartAutoCarryOn\(convoId, \{ ownTurn = false \} = \{\}\) \{\s*if \(restartAutoCarryOnBackEarly\) restartAutoCarryOnBackEarly\.add\(convoId\);\s*pendingRestartAutoCarryOn\.delete\(convoId\);[\s\S]{0,100}?if \(waitingRestartAutoCarryOn\.delete\(convoId\) \|\| restartAutoCarryOnWaitingUnsaved\) saveRestartAutoCarryOnWaitingNow\(\);/);
    // Written once the stagger is planned, before any timer can fire.
    expect(boot).toMatch(/waitingRestartAutoCarryOn\.set\(rec\.convoId, rec\);\s*\}\);[\s\S]{0,300}?if \(!saveRestartAutoCarryOnWaitingNow\(\)\) \{\s*for \(const rec of unplanned\.auto\) \{\s*clearTimeout\(pendingRestartAutoCarryOn\.get\(rec\.convoId\)\);[\s\S]{0,200}?cardInstead\(rec\);/);
    // A failed write is tried again.
    expect(index).toMatch(/restartAutoCarryOnWaitingUnsaved = !saved;/);
    // Taken in right after the markers, before notes, the stamp and the plan.
    // Whatever the setting says, and never a chat that is back already.
    expect(boot).toMatch(/const waiting = takeRestartAutoCarryOnWaiting\(RESTART_AUTO_CARRY_ON_WAITING_FILE, \{ maxAgeMs: RESTART_CARRY_ON_MAX_AGE_MS \}\)\s*\.filter\(rec => \{\s*const back = backEarly\.has\(rec\.convoId\) \|\| findSessionByClaudeSessionId\(rec\.convoId\)\?\.alive;/);
    const take = boot.indexOf('stale = mergeRestartAutoCarryOnWaiting(stale, waiting);');
    expect(take).toBeGreaterThan(boot.indexOf('inflightMarker.takeStale('));
    expect(take).toBeLessThan(boot.indexOf('takeSelfRestartStamp('));
  });

  it('a chat that resumes by itself gets no card', () => {
    const plan = boot.indexOf('planRestartAutoCarryOn(');
    const add = boot.indexOf('autoSet.add(rec);');
    const loop = boot.indexOf('for (const rec of stale) {');
    expect(plan).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(plan);
    expect(loop).toBeGreaterThan(add);
    expect(boot.slice(loop, loop + 80)).toMatch(/if \(autoSet\.has\(rec\)\) continue;/);
  });
});

describe('the waiting list', () => {
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-')), 'waiting.json');
  const waiting = (convoId, touchedAt, extra = {}) => ({ convoId, roomId: null, bootId: 'boot-0', kind: 'turn', startedAt: touchedAt - 1000, touchedAt, ageMs: 5, ...extra });

  it('hands the chats a dead boot was still waiting on to the next boot, once', () => {
    const file = tmp();
    expect(saveWaiting(file, [waiting('a', T0 - 60_000), waiting('b', T0 - 120_000, { roomId: 'room-b' })])).toBe(true);
    const got = takeWaiting(file, { now: T0 });
    expect(got).toEqual([
      { convoId: 'a', roomId: null, bootId: 'boot-0', startedAt: T0 - 61_000, touchedAt: T0 - 60_000, kind: 'turn', ageMs: 60_000 },
      { convoId: 'b', roomId: 'room-b', bootId: 'boot-0', startedAt: T0 - 121_000, touchedAt: T0 - 120_000, kind: 'turn', ageMs: 120_000 },
    ]);
    expect(takeWaiting(file, { now: T0 })).toEqual([]);
  });

  it('drops entries that are too old, malformed or repeated', () => {
    const file = tmp();
    fs.writeFileSync(file, JSON.stringify([
      waiting('old', T0 - 2 * MAX_AGE_MS), waiting('a', T0 - 1000), waiting('a', T0 - 2000),
      waiting('future', T0 + 5000), { convoId: 'no-time' }, null, 'x',
    ]));
    expect(takeWaiting(file, { now: T0 }).map(r => r.convoId)).toEqual(['a']);
  });

  it('reports nothing when the file is missing, unreadable or cannot be emptied', () => {
    const file = tmp();
    expect(takeWaiting(file, { now: T0 })).toEqual([]);
    fs.writeFileSync(file, 'not json');
    expect(takeWaiting(file, { now: T0 })).toEqual([]);
    saveWaiting(file, [waiting('a', T0 - 1000)]);
    expect(takeWaiting(file, { now: T0, write: () => { throw new Error('disk full'); } })).toEqual([]);
    // Still there for a boot whose write lands.
    expect(takeWaiting(file, { now: T0 }).map(r => r.convoId)).toEqual(['a']);
  });

  it('saveWaiting says whether the list reached disk', () => {
    expect(saveWaiting(tmp(), [], { write: () => { throw new Error('disk full'); } })).toBe(false);
  });

  it('a chat with a marker of its own keeps the marker', () => {
    const marker = rec('a', 10);
    const merged = mergeWaiting([marker], [waiting('a', T0), waiting('b', T0)]);
    expect(merged.map(r => r.convoId)).toEqual(['a', 'b']);
    expect(merged[0]).toBe(marker);
    expect(mergeWaiting(null, null)).toEqual([]);
  });

  it('a waiting chat taken in at the next boot resumes by itself again', () => {
    const file = tmp();
    saveWaiting(file, [waiting('a', T0 - 60_000)]);
    const plan = planRestartAutoCarryOn(mergeWaiting([], takeWaiting(file, { now: T0 })), { now: T0, history: [T0 - 60_000] });
    expect(plan.auto.map(r => r.convoId)).toEqual(['a']);
    // And the loop guard still sends it to a card when the bridge keeps dying.
    saveWaiting(file, [waiting('a', T0 - 60_000)]);
    const held = planRestartAutoCarryOn(mergeWaiting([], takeWaiting(file, { now: T0 })), { now: T0, history: [T0 - 120_000, T0 - 60_000] });
    expect(held.held).toBe('loop');
    expect(held.card.map(r => r.convoId)).toEqual(['a']);
  });
});

// The boot code itself, run from index.js over real state files. Each boot()
// is a new bridge process on the same disk.
describe('restart notes across boots', () => {
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const source = (name) => {
    const start = index.indexOf(`function ${name}(`);
    return start < 0 ? '' : index.slice(start, index.indexOf('\n}\n', start) + 3);
  };
  const functions = [
    'saveRestartAutoCarryOnWaitingNow', 'showRestartAutoCarryOnNote', 'dropRestartAutoCarryOn',
    'supersedeRestartAutoCarryOn', 'publishRestartCarryOnCards',
  ].map(source).join('\n') + ['carryOnConvo', 'carryOnFromButton'].map(name => `\nasync ${source(name)}`).join('');
  const NOTE = 'check the build log';

  let dir;
  let markers;
  let turns;
  let turnCauses;
  let notices;
  let cards;
  let boots;
  let settled;
  let notes;
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-notes-'));
    [markers, turns, turnCauses, notices, cards, boots, settled] = [{}, [], [], [], [], 0, []];
    notes = createRestartNotes({ file: path.join(dir, 'notes.json') });
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const marker = (bootId) => createInflightMarker({ load: () => markers, save: (r) => { markers = { ...r }; }, now: Date.now, bootId });
  // A chat idle with background work and a note, when its bridge dies.
  const dieWithBackgroundWork = (causes = null) => {
    const before = marker('boot-0');
    before.noteTurnStart('a', 'room');
    before.noteTurnEnd('a', { hasWork: true });
    notes.put('a', NOTE, causes);
  };
  const waitingFile = () => path.join(dir, 'waiting.json');
  const historyFile = () => path.join(dir, 'history.json');

  function boot({ background = true, cardsPublish = true, router = 'accepts', waitingSaves = true } = {}) {
    const live = new Set();
    let route = router;
    const deps = {
      JOURNAL_ENABLED: true,
      console: { log() {}, warn() {} },
      inflightMarker: marker(`boot-${++boots}`),
      RESTART_CARRY_ON_MAX_AGE_MS: MAX_AGE_MS,
      takeRestartAutoCarryOnWaiting: carry.takeWaiting,
      saveRestartAutoCarryOnWaiting: (...args) => waitingSaves && carry.saveWaiting(...args),
      mergeRestartAutoCarryOnWaiting: carry.mergeWaiting,
      RESTART_AUTO_CARRY_ON_WAITING_FILE: waitingFile(),
      RESTART_AUTO_CARRY_ON_FILE: historyFile(),
      loadRestartAutoCarryOnHistory: loadHistory,
      saveRestartAutoCarryOnHistory: saveHistory,
      planRestartAutoCarryOn,
      restartAutoCarryOnText,
      RESTART_AUTO_CARRY_ON: true,
      RESTART_AUTO_CARRY_ON_BACKGROUND: background,
      RESTART_AUTO_CARRY_ON_STAGGER_MS: carry.STAGGER_MS,
      takeSelfRestartStamp,
      SELF_RESTART_STAMP_FILE: path.join(dir, 'stamp.json'),
      selectAutoCarryOn,
      CODE_UPDATE_AUTO_CARRY_ON: true,
      CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS: 15_000,
      CODE_UPDATE_AUTO_CARRY_ON_TEXT: 'updated',
      restartNotes: notes,
      takeNoteDeliveries,
      createNoteDelivery,
      heldRestartNotes: createHeldNotes({ discard: (entries) => notes.discard(entries) }),
      restartNoteTurnText,
      deliverRestartNote: async (note) => { turns.push(note.text); return true; },
      publishNoteRecoveryCard: () => true,
      loadPersistedSessions: () => ({ room: { journalConvoId: 'a' } }),
      isResumeConvoId: () => true,
      findSessionByClaudeSessionId: (id) => (live.has(id) ? { alive: true } : null),
      accountLock: { isLocked: () => false },
      journalResumeConvo: () => ({ alive: true }),
      journalRouteTextToSession: async (_session, text, { causes }) => {
        if (route === 'throws') throw new Error('router down');
        if (route === 'refuses') return false;
        turns.push(text);
        turnCauses.push(causes);
        return undefined;
      },
      bridgeCause,
      mergeCauses,
      journalPublishNotice: (_id, body) => { notices.push(body); },
      sessionStateLatch: { settle: (id) => { settled.push(id); } },
      journalPublishCardForConvo: (_id, card) => { if (cardsPublish) cards.push(card.question); return cardsPublish; },
      plain: () => null,
      frameSafeBody: (text) => text,
      peerField: (text) => text,
      PEER_NAME_MAX: 40,
      formatInterruptedAgo: () => 'just now',
    };
    const bridge = new Function(...Object.keys(deps), `
      let shuttingDown = false;
      let restartAutoCarryOnBackEarly = new Set();
      let restartAutoCarryOnWaitingUnsaved = false;
      const pendingRestartAutoCarryOn = new Map();
      const waitingRestartAutoCarryOn = new Map();
      const restartCarryOnConvos = new Set();
      const restartTakeUps = new Set();
      const [reconcileChatWork, chatSessionsChecked, chatRestartWords] = [() => {}, () => null, () => null];
      ${functions}
      return { start: publishRestartCarryOnCards, registered: supersedeRestartAutoCarryOn, tap: carryOnFromButton };
    `)(...Object.values(deps));
    return {
      start: () => bridge.start(),
      // Something else brings the chat back (SessionMap.set), and it is then stopped.
      resumeByHandAndStop: () => { live.add('a'); bridge.registered({ journalConvoId: 'a' }); live.delete('a'); },
      run: () => vi.advanceTimersByTimeAsync(5 * 60_000),
      die: () => vi.clearAllTimers(),
      // The router takes messages again, and the user taps Carry on.
      tap: () => { route = 'accepts'; return bridge.tap('a'); },
    };
  }
  const shown = () => notices.filter(n => n.includes(NOTE));

  it('a chat that carries on by itself keeps its state; one that can\'t, or is too old for a card, says it waits', async () => {
    const dieMidTurn = () => marker('boot-0').noteTurnStart('a', 'room');
    dieMidTurn();
    let bridge = boot();
    bridge.start();
    await bridge.run();
    expect([turns.length, settled]).toEqual([1, []]);
    dieMidTurn();
    bridge = boot({ router: 'refuses' });
    bridge.start();
    expect(settled).toEqual([]);
    await bridge.run();
    expect(settled).toEqual(['a']);
    dieMidTurn();
    vi.setSystemTime(Date.now() + MAX_AGE_MS + 1);
    boot().start();
    expect([settled, cards]).toEqual([['a', 'a'], []]);
  });

  it('a note stays with its chat through a second stop, and goes out once', async () => {
    dieWithBackgroundWork();
    const first = boot();
    first.start();
    expect(notes.peek()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(waitingFile(), 'utf8'))[0]).toMatchObject({ convoId: 'a', note: NOTE });
    expect(fs.statSync(waitingFile()).mode & 0o777).toBe(0o600);
    first.die();
    const second = boot();
    second.start();
    await second.run();
    expect(turns).toEqual([`${RESTART_AUTO_CARRY_ON_BACKGROUND_TEXT} You left yourself this note before the restart: ${NOTE}`]);
    expect(shown()).toEqual([]);
  });

  it('after a second stop with background resumes off, the note is on the card', async () => {
    dieWithBackgroundWork();
    const first = boot();
    first.start();
    first.die();
    const second = boot({ background: false });
    second.start();
    await second.run();
    expect(turns).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain(NOTE);
  });

  it.each(['refuses', 'throws'])('a send whose router %s puts the note on the card', async (router) => {
    dieWithBackgroundWork();
    const bridge = boot({ router });
    bridge.start();
    await bridge.run();
    expect(turns).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain(NOTE);
    // The tap sends the whole note, once.
    await bridge.tap();
    await bridge.tap();
    expect(turns).toEqual([expect.stringContaining(NOTE), 'carry on']);
  });

  it('chats that cannot be written to the waiting list get a card, whose tap sends the note', async () => {
    dieWithBackgroundWork();
    const bridge = boot({ waitingSaves: false });
    bridge.start();
    await bridge.run();
    expect(turns).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(notes.peek()).toEqual([]);
    await bridge.tap();
    expect(turns).toEqual([expect.stringContaining(NOTE)]);
  });

  it('a send that succeeds is one turn and no card', async () => {
    dieWithBackgroundWork();
    const bridge = boot();
    bridge.start();
    await bridge.run();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(NOTE);
    expect(cards).toEqual([]);
    // A later tap on an older card does not send the note again.
    await bridge.tap();
    expect(turns).toEqual([turns[0], 'carry on']);
  });

  it('the note\'s causes survive two boots and reach the turn', async () => {
    const asked = userMessageCause('a', 42);
    dieWithBackgroundWork([asked]);
    const first = boot();
    first.start();
    first.die();
    const second = boot();
    second.start();
    await second.run();
    expect(turnCauses).toEqual([[{ ...bridgeCause('restart_note'), at: expect.any(Number) }, asked]]);
  });

  it('causes on the waiting list are checked as a stored note\'s are', () => {
    const file = waitingFile();
    const entry = { convoId: 'a', touchedAt: T0, note: NOTE, noteCauses: [userMessageCause('a', 1), { kind: 'nonsense' }, 'x', null] };
    fs.writeFileSync(file, JSON.stringify([entry, { ...entry, convoId: 'b', noteCauses: 'junk' }]));
    const [a, b] = carry.takeWaiting(file, { now: T0 });
    expect(a.noteCauses).toEqual([userMessageCause('a', 1)]);
    expect(b).not.toHaveProperty('noteCauses');
  });

  it('with the loop guard tripped and the card refused, the next boot delivers the note, once', async () => {
    dieWithBackgroundWork();
    saveHistory(historyFile(), [T0 - 120_000, T0 - 60_000]);
    const first = boot({ cardsPublish: false });
    first.start();
    await first.run();
    first.die();
    expect(turns).toEqual([]);
    const second = boot();
    second.start();
    await second.run();
    expect(turns).toEqual([NOTE]);
    expect(notes.peek()).toEqual([]);
  });

  it('a chat resumed by hand and stopped shows its note once, and a further boot sends neither', async () => {
    dieWithBackgroundWork();
    const first = boot();
    first.start();
    first.resumeByHandAndStop();
    first.die();
    const second = boot();
    second.start();
    await second.run();
    expect(turns).toEqual([]);
    expect(shown()).toHaveLength(1);
  });

  it('a chat back before the next boot reads the list gets the note as a notice only', async () => {
    dieWithBackgroundWork();
    const first = boot();
    first.start();
    first.die();
    const second = boot();
    second.resumeByHandAndStop();
    second.start();
    await second.run();
    expect(turns).toEqual([]);
    expect(shown()).toHaveLength(1);
  });
});
