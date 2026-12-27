import { describe, it, expect, vi } from 'vitest';
import { createInflightMarker } from '../lib/inflight-marker.js';

function harness({ initial = {}, bootId = 'boot-2', clock = 1_000_000 } = {}) {
  const state = { data: JSON.parse(JSON.stringify(initial)) };
  let t = clock;
  const save = vi.fn((d) => { state.data = JSON.parse(JSON.stringify(d)); });
  const marker = createInflightMarker({
    load: () => state.data,
    save,
    now: () => t,
    bootId,
    touchDebounceMs: 60_000,
  });
  return { marker, state, save, advance: (ms) => { t += ms; }, at: () => t };
}

describe('noteTurnStart / noteTurnEnd', () => {
  it('records a marker stamped with the current bootId and persists it', () => {
    const { marker, state } = harness();
    marker.noteTurnStart('convo-a', 'room-a');
    expect(state.data['convo-a']).toEqual({
      roomId: 'room-a', bootId: 'boot-2', kind: 'turn', startedAt: 1_000_000, touchedAt: 1_000_000,
    });
  });

  it('keeps the name of another person who started the turn, and hands it back with the stale record', () => {
    const { marker, state } = harness({ bootId: 'boot-1' });
    marker.noteTurnStart('convo-a', 'room-a', { foreignPerson: 'bob' });
    expect(state.data['convo-a'].foreignPerson).toBe('bob');
    const next = harness({ initial: state.data, bootId: 'boot-2' });
    const [rec] = next.marker.takeStale(60_000);
    expect(rec).toMatchObject({ convoId: 'convo-a', foreignPerson: 'bob' });
  });

  it('records no person for a turn of the user\'s own', () => {
    const { marker, state } = harness();
    marker.noteTurnStart('convo-a', 'room-a', { foreignPerson: null });
    expect(state.data['convo-a']).not.toHaveProperty('foreignPerson');
  });

  it('removes the marker at turn end', () => {
    const { marker, state } = harness();
    marker.noteTurnStart('convo-a', 'room-a');
    marker.noteTurnEnd('convo-a');
    expect(state.data['convo-a']).toBeUndefined();
  });

  it('tolerates a turn end for an unknown convo', () => {
    const { marker } = harness();
    expect(() => marker.noteTurnEnd('nope')).not.toThrow();
  });
});

describe('touch', () => {
  it('does not persist again inside the debounce window', () => {
    const { marker, save, advance } = harness();
    marker.noteTurnStart('convo-a', 'room-a');
    const callsAfterStart = save.mock.calls.length;
    advance(30_000);
    marker.touch('convo-a');
    expect(save.mock.calls.length).toBe(callsAfterStart);
  });

  it('persists a fresh touchedAt once the debounce window has passed', () => {
    const { marker, state, advance } = harness();
    marker.noteTurnStart('convo-a', 'room-a');
    advance(61_000);
    marker.touch('convo-a');
    expect(state.data['convo-a'].touchedAt).toBe(1_061_000);
    expect(state.data['convo-a'].startedAt).toBe(1_000_000);
  });

  it('ignores a touch for an unknown convo', () => {
    const { marker, state, advance } = harness();
    advance(61_000);
    marker.touch('ghost');
    expect(state.data.ghost).toBeUndefined();
  });
});

describe('takeStale', () => {
  const prev = (touchedAt) => ({
    roomId: 'room-x', bootId: 'boot-1', startedAt: touchedAt - 5_000, touchedAt,
  });

  it('returns previous-boot markers inside the window, with age', () => {
    const { marker } = harness({ initial: { 'convo-a': prev(940_000) } });
    const stale = marker.takeStale(6 * 3600 * 1000);
    expect(stale).toEqual([{
      convoId: 'convo-a', kind: 'turn', roomId: 'room-x', bootId: 'boot-1', startedAt: 935_000, touchedAt: 940_000, ageMs: 60_000,
    }]);
  });

  it('never returns markers from the current boot', () => {
    const { marker } = harness({
      initial: { 'convo-live': { roomId: 'r', bootId: 'boot-2', startedAt: 999_000, touchedAt: 999_000 } },
    });
    expect(marker.takeStale(6 * 3600 * 1000)).toEqual([]);
  });

  it('leaves current-boot markers in place after a sweep', () => {
    const live = { roomId: 'r', bootId: 'boot-2', startedAt: 999_000, touchedAt: 999_000 };
    const { marker, state } = harness({ initial: { 'convo-live': live, 'convo-old': prev(940_000) } });
    marker.takeStale(6 * 3600 * 1000);
    expect(state.data['convo-live']).toEqual(live);
  });

  it('excludes markers older than the window', () => {
    const { marker } = harness({ initial: { 'convo-a': prev(1_000_000 - 7 * 3600 * 1000) } });
    expect(marker.takeStale(6 * 3600 * 1000)).toEqual([]);
  });

  it('includes a marker exactly at the window edge', () => {
    const { marker } = harness({ initial: { 'convo-a': prev(1_000_000 - 6 * 3600 * 1000) } });
    expect(marker.takeStale(6 * 3600 * 1000)).toHaveLength(1);
  });

  it('clears every previous-boot marker, including out-of-window ones', () => {
    const { marker, state } = harness({
      initial: { fresh: prev(940_000), ancient: prev(1_000_000 - 7 * 3600 * 1000) },
    });
    marker.takeStale(6 * 3600 * 1000);
    expect(state.data.fresh).toBeUndefined();
    expect(state.data.ancient).toBeUndefined();
  });

  it('is fire-once — a second sweep returns nothing', () => {
    const { marker } = harness({ initial: { 'convo-a': prev(940_000) } });
    expect(marker.takeStale(6 * 3600 * 1000)).toHaveLength(1);
    expect(marker.takeStale(6 * 3600 * 1000)).toEqual([]);
  });

  it('drops malformed records without throwing', () => {
    const { marker } = harness({
      initial: { a: null, b: 'nonsense', c: { bootId: 'boot-1' }, d: { bootId: 'boot-1', touchedAt: 'soon' } },
    });
    expect(marker.takeStale(6 * 3600 * 1000)).toEqual([]);
  });
});

// A clear that never reaches disk leaves the markers there for the next boot to
// find. Reporting them anyway would card the same interruption on every
// subsequent boot, and a persistent disk fault never resolves itself — so the
// repeat is unbounded. takeStale fails closed instead.
describe('takeStale when the clear cannot be written', () => {
  const priorBoot = () => ({
    'convo-1': { roomId: 'room-1', bootId: 'boot-1', startedAt: 999_000, touchedAt: 999_000 },
  });

  it('reports nothing rather than cards it cannot clear', () => {
    const { marker, state, save } = harness({ initial: priorBoot() });
    save.mockImplementationOnce(() => { throw new Error('disk full'); });

    expect(marker.takeStale(60_000)).toEqual([]);
    expect(state.data).toEqual(priorBoot());  // disk untouched by the failed write
  });

  it('restores the pre-clear state, so a later successful write does not erase the interruption', () => {
    const { marker, state, save } = harness({ initial: priorBoot() });
    save.mockImplementationOnce(() => { throw new Error('disk full'); });
    marker.takeStale(60_000);

    // Any turn boundary persists. Without the restore this would write the
    // cleared set, dropping an interruption no card was ever published for.
    marker.noteTurnStart('convo-2', 'room-2');

    expect(state.data['convo-1']).toEqual(priorBoot()['convo-1']);
    expect(state.data['convo-2'].bootId).toBe('boot-2');
  });

  it('offers the deferred interruption on the next boot', () => {
    const first = harness({ initial: priorBoot() });
    first.save.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(first.marker.takeStale(60_000)).toEqual([]);  // withheld, not published

    const second = harness({ initial: first.state.data, bootId: 'boot-3' });
    expect(second.marker.takeStale(60_000)).toEqual([
      { convoId: 'convo-1', kind: 'turn', roomId: 'room-1', bootId: 'boot-1', startedAt: 999_000, touchedAt: 999_000, ageMs: 1_000 },
    ]);
    expect(second.state.data).toEqual({});  // this boot's clear did land
  });

  it('logs why the cards were withheld', () => {
    const log = vi.fn();
    const marker = createInflightMarker({
      load: () => priorBoot(),
      save: () => { throw new Error('disk full'); },
      now: () => 1_000_000, bootId: 'boot-2', log,
    });
    expect(marker.takeStale(60_000)).toEqual([]);
    expect(log.mock.calls.flat().join(' ')).toMatch(/deferring carry-on cards/);
  });
});

describe('load tolerance', () => {
  it('treats a throwing load as empty and logs', () => {
    const log = vi.fn();
    const marker = createInflightMarker({
      load: () => { throw new Error('corrupt'); },
      save: vi.fn(), now: () => 1, bootId: 'boot-2', log,
    });
    expect(marker.takeStale(1000)).toEqual([]);
    expect(log).toHaveBeenCalled();
  });

  it('treats a non-object load as empty', () => {
    const marker = createInflightMarker({
      load: () => 'garbage', save: vi.fn(), now: () => 1, bootId: 'boot-2',
    });
    expect(marker.takeStale(1000)).toEqual([]);
  });

  it('never propagates a save failure', () => {
    const log = vi.fn();
    const marker = createInflightMarker({
      load: () => ({}), save: () => { throw new Error('disk full'); },
      now: () => 1, bootId: 'boot-2', log,
    });
    expect(() => marker.noteTurnStart('c', 'r')).not.toThrow();
    expect(log).toHaveBeenCalled();
  });
});

describe('background work markers', () => {
  const maxAge = 6 * 3600 * 1000;
  const background = (touchedAt = 999_000) => ({
    roomId: 'room-a', bootId: 'boot-1', kind: 'background', startedAt: 0, touchedAt,
  });

  it('marks new turns and retains unfinished work at turn end', () => {
    const { marker, state } = harness();
    marker.noteTurnStart('alice', 'room-a');
    expect(state.data.alice.kind).toBe('turn');
    marker.noteTurnEnd('alice', { hasWork: true });
    expect(state.data.alice?.kind).toBe('background');
    expect(state.data.alice.startedAt).toBe(1_000_000);
    marker.noteTurnEnd('alice', { hasWork: false });
    expect(state.data.alice).toBeUndefined();
  });

  it('refreshes background work immediately without touching active turns', () => {
    const { marker, state, advance } = harness({ initial: { alice: background() } });
    advance(1);
    marker.refreshBackground('alice');
    expect(state.data.alice.touchedAt).toBe(1_000_001);
    expect(state.data.alice.startedAt).toBe(0);
    marker.noteTurnStart('bob', 'room-b');
    advance(1);
    marker.refreshBackground('bob');
    marker.refreshBackground(null);
    marker.refreshBackground('missing');
    expect(state.data.bob.touchedAt).toBe(1_000_001);
    expect(state.data.missing).toBeUndefined();
  });

  it('clears only background work and tolerates missing markers', () => {
    const { marker, state } = harness({ initial: { alice: background() } });
    marker.noteTurnStart('bob', 'room-b');
    marker.clearBackground('alice', undefined); // written before `endedAt` existed
    expect(state.data.alice).toBeUndefined();
    marker.clearBackground('bob', 1_000_000);
    marker.clearBackground(null);
    marker.clearBackground('missing', 0);
    expect(state.data.bob?.kind).toBe('turn');
  });

  it('leaves the background marker of a later turn', () => {
    const { marker, state, advance } = harness();
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnEnd('alice', { hasWork: true });
    const [listed] = marker.backgroundMarkers();
    advance(5_000);
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnEnd('alice', { hasWork: true });
    marker.clearBackground(listed.convoId, listed.endedAt);
    expect(state.data.alice).toMatchObject({ kind: 'background', endedAt: 1_005_000 });
    marker.clearBackground('alice', 1_005_000);
    expect(state.data.alice).toBeUndefined();
  });

  it('two turn ends in the same millisecond, or after the clock stepped back, get different end times', () => {
    const { marker, state, advance } = harness();
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnEnd('alice', { hasWork: true });
    const [first] = marker.backgroundMarkers();
    marker.noteTurnEnd('alice', { hasWork: true });
    const [second] = marker.backgroundMarkers();
    advance(-5_000);
    marker.noteTurnEnd('alice', { hasWork: true });
    const [third] = marker.backgroundMarkers();
    expect([first, second, third].map(m => m.endedAt)).toEqual([1_000_000, 1_000_001, 1_000_002]);
    // Its age is still measured from the real time.
    expect(state.data.alice.touchedAt).toBe(995_000);
    marker.clearBackground('alice', first.endedAt);
    marker.clearBackground('alice', second.endedAt);
    expect(state.data.alice?.kind).toBe('background');
    marker.clearBackground('alice', third.endedAt);
    expect(state.data.alice).toBeUndefined();
  });

  it('a turn that started and ended within the same millisecond does not reuse an earlier end time', () => {
    const { marker, state } = harness();
    const end = () => { marker.noteTurnEnd('alice', { hasWork: true }); return marker.backgroundMarkers()[0].endedAt; };
    marker.noteTurnStart('alice', 'room-a');
    const first = end();
    marker.noteTurnStart('alice', 'room-a');
    const second = end();
    marker.clearBackground('alice', first);
    expect(state.data.alice?.kind).toBe('background');
    // Nor when the marker was dropped in between.
    marker.clearBackground('alice', second);
    marker.noteTurnStart('alice', 'room-a');
    expect(new Set([first, second, end()]).size).toBe(3);
  });

  // A turn the agent starts by itself (a background task reported back, a
  // scheduled wakeup) writes no turn start, so there may be no marker to keep.
  it('writes the marker at turn end when the turn had none and left work running', () => {
    const { marker, state } = harness();
    marker.noteTurnEnd('alice', { hasWork: true });
    expect(state.data.alice).toEqual({
      roomId: null, bootId: 'boot-2', kind: 'background', startedAt: 1_000_000, endedAt: 1_000_000, touchedAt: 1_000_000,
    });
    marker.noteTurnEnd('bob');
    marker.noteTurnEnd(null, { hasWork: true });
    expect(Object.keys(state.data)).toEqual(['alice']);
  });

  it('a marker written at turn end names the other person who started the last turn, until the user starts one', () => {
    const { marker, state } = harness();
    marker.noteTurnStart('alice', 'room-a', { foreignPerson: 'bob' });
    marker.noteTurnEnd('alice');
    marker.noteTurnEnd('alice', { hasWork: true });
    expect(state.data.alice).toMatchObject({ kind: 'background', foreignPerson: 'bob' });
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnEnd('alice');
    marker.noteTurnEnd('alice', { hasWork: true });
    expect(state.data.alice?.kind).toBe('background');
    expect(state.data.alice).not.toHaveProperty('foreignPerson');
  });

  it('returns a seven-hour background job from its recent touch and defaults legacy records to turns', () => {
    const { marker } = harness({ clock: 7 * 3600 * 1000,
      initial: { alice: background(7 * 3600 * 1000 - 1), bob: { ...background(7 * 3600 * 1000 - 1), kind: undefined } } });
    const stale = marker.takeStale(maxAge);
    expect(stale.map(rec => rec.kind)).toEqual(['background', 'turn']);
    expect(stale.map(rec => rec.ageMs)).toEqual([1, 1]);
    expect(marker.takeStale(maxAge)).toEqual([]);
  });

  it.each([maxAge, maxAge + 1])('uses the exact carry-on age boundary at %i milliseconds', (age) => {
    const { marker, state } = harness({ initial: { alice: background(1_000_000 - age) } });
    // Pin the new record shape before checking the expiry decision.
    marker.noteTurnStart('bob', 'room-b');
    expect(state.data.bob?.kind).toBe('turn');
    marker.noteTurnEnd('bob', { hasWork: true });
    const result = marker.takeStale(maxAge);
    if (age === maxAge) expect(result[0]?.kind).toBe('background');
    expect(result).toHaveLength(age === maxAge ? 1 : 0);
  });

  it('defers background cards when a clear fails and retains them for retry', () => {
    const { marker, save, state } = harness({ initial: { alice: background() } });
    marker.refreshBackground('alice');
    expect(state.data.alice.touchedAt).toBe(1_000_000);
    save.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(marker.takeStale(maxAge)).toEqual([]);
    marker.noteTurnStart('bob', 'room-b');
    expect(state.data.alice?.kind).toBe('background');
    expect(marker.takeStale(maxAge).map(rec => rec.kind)).toEqual(['background']);
  });
});

describe('backgroundMarkers', () => {
  it('lists only usable background markers, with the end time of their turn', () => {
    const { marker } = harness();
    expect(marker.backgroundMarkers()).toEqual([]);
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnStart('bob', 'room-b');
    expect(marker.backgroundMarkers()).toEqual([]);
    marker.noteTurnEnd('alice', { hasWork: true });
    expect(marker.backgroundMarkers()).toEqual([{ convoId: 'alice', endedAt: 1_000_000 }]);
    marker.clearBackground('alice', 1_000_000);
    expect(marker.backgroundMarkers()).toEqual([]);
  });
});

describe('turnMarkers / clearTurn', () => {
  it('lists this boot\'s turn markers with their start time, and nothing else', () => {
    const { marker } = harness({
      initial: { old: { roomId: 'r', bootId: 'boot-1', kind: 'turn', startedAt: 5, touchedAt: 5 } },
    });
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnStart('bob', 'room-b');
    marker.noteTurnEnd('bob', { hasWork: true });
    expect(marker.turnMarkers()).toEqual([{ convoId: 'alice', startedAt: 1_000_000 }]);
  });

  it('drops a turn marker from memory as well as from disk, so a later write does not bring it back', () => {
    const { marker, state } = harness();
    marker.noteTurnStart('alice', 'room-a');
    marker.clearTurn('alice', 1_000_000);
    expect(state.data).toEqual({});
    marker.noteTurnStart('bob', 'room-b');
    marker.noteTurnEnd('bob');
    expect(state.data).toEqual({});
  });

  it('leaves a turn that started again since the marker was listed', () => {
    const { marker, state, advance } = harness();
    marker.noteTurnStart('alice', 'room-a');
    const [listed] = marker.turnMarkers();
    advance(5_000);
    marker.noteTurnStart('alice', 'room-a');
    marker.clearTurn(listed.convoId, listed.startedAt);
    expect(state.data.alice?.startedAt).toBe(1_005_000);
  });

  it('never touches a background marker or a previous boot\'s marker', () => {
    const { marker, state, save } = harness({
      initial: { old: { roomId: 'r', bootId: 'boot-1', kind: 'turn', startedAt: 5, touchedAt: 5 } },
    });
    marker.noteTurnStart('alice', 'room-a');
    marker.noteTurnEnd('alice', { hasWork: true });
    save.mockClear();
    marker.clearTurn('alice', 1_000_000);
    marker.clearTurn('old', 5);
    marker.clearTurn('nobody', 1);
    expect(save).not.toHaveBeenCalled();
    expect(Object.keys(state.data).sort()).toEqual(['alice', 'old']);
  });
});
