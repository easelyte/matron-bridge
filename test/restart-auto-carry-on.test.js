import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planRestartAutoCarryOn, restartAutoCarryOnEnabled, loadHistory, saveHistory,
  saveWaiting, takeWaiting, mergeWaiting,
  MAX_AGE_MS, LOOP_WINDOW_MS, LOOP_MAX_BOOTS, HISTORY_MAX, RESTART_AUTO_CARRY_ON_TEXT,
  RESTART_AUTO_CARRY_ON_BACKGROUND_TEXT, restartAutoCarryOnBackgroundEnabled, restartAutoCarryOnText,
} from '../lib/restart-auto-carry-on.js';
import { createInflightMarker } from '../lib/inflight-marker.js';
import { takeNoteDeliveries } from '../lib/restart-notes.js';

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

  it('after a second stop the held note still rides with the background resume', () => {
    const f = file();
    saveWaiting(f, [waiting('bg', 30, { kind: 'background' })]);
    const note = { convoId: 'bg', text: 'check the build log', writtenAt: T0 - 60_000 };
    const { deliveries, stale } = takeNoteDeliveries({
      store: { take: () => [note] }, stale: mergeWaiting([], takeWaiting(f, { now: T0 })), resumable: new Set(['bg']), now: () => T0,
    });
    // Not sent as a turn of its own, outside the stagger.
    expect(deliveries).toEqual([]);
    const [a] = planRestartAutoCarryOn(stale, { now: T0, eligible, background: true }).auto;
    expect(restartAutoCarryOnText(a)).toBe(`${RESTART_AUTO_CARRY_ON_BACKGROUND_TEXT} You left yourself this note before the restart: check the build log`);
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
    expect(boot).toMatch(/carryOnConvo\(rec\.convoId, null, null, restartAutoCarryOnText\(rec, frameSafeBody\), notice\)\.then\([\s\S]*?\}\);\s*\}, CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS \+ i \* RESTART_AUTO_CARRY_ON_STAGGER_MS\)/);
    expect(boot).toMatch(/if \(!remembered\) remembered = saveRestartAutoCarryOnHistory\(RESTART_AUTO_CARRY_ON_FILE, unplanned\.history\);/);
    // Nothing is written at plan time.
    expect(boot.match(/saveRestartAutoCarryOnHistory\(/g)).toHaveLength(1);
  });

  it('checks, in order: superseded, shutting down, locked, already live, remembered; then resumes', () => {
    const order = [
      'if (pendingRestartAutoCarryOn.get(rec.convoId) !== timer) { showNote(rec); return; }',
      'if (shuttingDown) return;',
      'dropRestartAutoCarryOn(rec.convoId);',
      'if (accountLock.isLocked()) { publishCard(rec); return; }',
      'if (findSessionByClaudeSessionId(rec.convoId)?.alive) { showNote(rec); return; }',
      'if (!remember()) { publishCard(rec); return; }',
      'carryOnConvo(rec.convoId, null, null, restartAutoCarryOnText(rec, frameSafeBody), notice)',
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
    expect(index).toMatch(/function dropRestartAutoCarryOn\(convoId\) \{\s*if \(restartAutoCarryOnBackEarly\) restartAutoCarryOnBackEarly\.add\(convoId\);\s*pendingRestartAutoCarryOn\.delete\(convoId\);\s*if \(waitingRestartAutoCarryOn\.delete\(convoId\) \|\| restartAutoCarryOnWaitingUnsaved\) saveRestartAutoCarryOnWaitingNow\(\);\s*\}/);
    // Written once the stagger is planned, before any timer can fire.
    expect(boot).toMatch(/waitingRestartAutoCarryOn\.set\(rec\.convoId, rec\);\s*\}\);[\s\S]{0,300}?if \(!saveRestartAutoCarryOnWaitingNow\(\)\) \{\s*for \(const rec of unplanned\.auto\) \{\s*clearTimeout\(pendingRestartAutoCarryOn\.get\(rec\.convoId\)\);[\s\S]{0,200}?publishCard\(rec\);/);
    // A failed write is tried again.
    expect(index).toMatch(/restartAutoCarryOnWaitingUnsaved = !saved;/);
    // Taken in right after the markers, before notes, the stamp and the plan.
    // Whatever the setting says, and never a chat that is back already.
    expect(boot).toMatch(/const waiting = takeRestartAutoCarryOnWaiting\(RESTART_AUTO_CARRY_ON_WAITING_FILE, \{ maxAgeMs: RESTART_CARRY_ON_MAX_AGE_MS \}\)\s*\.filter\(rec => !backEarly\.has\(rec\.convoId\) && !findSessionByClaudeSessionId\(rec\.convoId\)\?\.alive\);/);
    const take = boot.indexOf('stale = mergeRestartAutoCarryOnWaiting(stale, waiting);');
    expect(take).toBeGreaterThan(boot.indexOf('inflightMarker.takeStale('));
    expect(take).toBeLessThan(boot.indexOf('takeSelfRestartStamp('));
  });

  it('keeps a held note on disk until the turn, the card or the chat has it', () => {
    expect(boot).toMatch(/const heldIds = new Set\(!RESTART_AUTO_CARRY_ON_BACKGROUND \? \[\] : stale\s*\.filter\(rec => rec\.note && !\(stamp && rec\.bootId === stamp\.bootId\)\)/);
    expect(boot).toMatch(/restartNoteDelivery\.start\(noteResult\.deliveries, taken\.filter\(n => !heldIds\.has\(n\.convoId\)\)\);/);
    expect(boot).toMatch(/if \(published && rec\.note\) dropHeldNote\(rec\);/);
    expect(boot).toMatch(/journalPublishNotice\(rec\.convoId, `📝[^`]*\$\{String\(rec\.note\)\}"`\);\s*dropHeldNote\(rec\);/);
    expect(boot).toMatch(/if \(sent\) \{ if \(rec\.note\) dropHeldNote\(rec\); return; \}\s*if \(rec\.kind === 'background'\) publishCard\(rec\);/);
    expect(boot).toMatch(/const published = publishCard\(rec\);/);
    // The notice and log say what was cut off.
    expect(boot).toMatch(/const was = rec\.kind === 'background' \? 'had background work running' : 'was mid-turn';/);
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
