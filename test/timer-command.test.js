import { describe, it, expect, vi } from 'vitest';
import {
  parseDuration, parseClockTime, parseClockHourMinute, formatDuration, parseTimerCommand, timerListLine, createTimerStore,
  timerCancelButton, timerSendNowButton, timerPromptId, keepAwakeMarker, MIN_TIMER_MS, MAX_TIMER_MS, OVERDUE_GRACE_MS,
  MAX_TIMER_CHUNK_MS,
} from '../lib/timer-command.js';

// Local-time epoch builder: clock parsing is defined in the HOST's local
// timezone, so every fixture is constructed the same way rather than from a
// UTC literal — these assertions must hold in any TZ the suite runs under.
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const at = (h, m = 0, s = 0, day = 15) => new Date(2026, 7, day, h, m, s, 0).getTime();

describe('parseDuration', () => {
  it('parses single units', () => {
    expect(parseDuration('30s')).toBe(30_000);
    expect(parseDuration('10m')).toBe(600_000);
    expect(parseDuration('2h')).toBe(7_200_000);
    expect(parseDuration('1d')).toBe(86_400_000);
    expect(parseDuration('3w')).toBe(21 * 86_400_000);
  });

  it('parses descending combos', () => {
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration('1d2h')).toBe(93_600_000);
    expect(parseDuration('1d2h3m4s')).toBe(93_784_000);
    expect(parseDuration('2w3d')).toBe(17 * 86_400_000);
    expect(parseDuration('3d1w')).toBeNull();
  });

  it('is case/whitespace tolerant', () => {
    expect(parseDuration(' 2H ')).toBe(7_200_000);
  });

  it('rejects bare numbers, repeats, ascending order, junk', () => {
    expect(parseDuration('5')).toBeNull();
    expect(parseDuration('2h2h')).toBeNull();
    expect(parseDuration('30m1h')).toBeNull();
    expect(parseDuration('2 h')).toBeNull();
    expect(parseDuration('soon')).toBeNull();
    expect(parseDuration('')).toBeNull();
    expect(parseDuration(null)).toBeNull();
  });
});

describe('parseClockTime', () => {
  it('parses 24h H:MM / HH:MM as a delay to that time today', () => {
    expect(parseClockTime('14:30', at(9))).toBe(5 * HOUR + 30 * MINUTE);
    expect(parseClockTime('9:05', at(9))).toBe(5 * MINUTE);
    expect(parseClockTime('00:10', at(0))).toBe(10 * MINUTE);
    expect(parseClockTime('23:59', at(0))).toBe(23 * HOUR + 59 * MINUTE);
  });

  it('parses 12h forms with a meridiem, including hour-only', () => {
    expect(parseClockTime('9:30am', at(9))).toBe(30 * MINUTE);
    expect(parseClockTime('9pm', at(9))).toBe(12 * HOUR);
    expect(parseClockTime('11:45pm', at(9))).toBe(14 * HOUR + 45 * MINUTE);
    expect(parseClockTime('1am', at(0))).toBe(1 * HOUR);
  });

  it('maps 12am to midnight and 12pm to noon', () => {
    expect(parseClockTime('12pm', at(9))).toBe(3 * HOUR);
    expect(parseClockTime('12:10am', at(0))).toBe(10 * MINUTE);
    // 12am today is already past at 00:30 -> tomorrow's midnight.
    expect(parseClockTime('12am', at(0, 30))).toBe(23 * HOUR + 30 * MINUTE);
    expect(parseClockTime('12:30pm', at(0))).toBe(12 * HOUR + 30 * MINUTE);
  });

  it('is case-insensitive and whitespace tolerant', () => {
    expect(parseClockTime(' 9PM ', at(9))).toBe(12 * HOUR);
    expect(parseClockTime('9Am', at(0))).toBe(9 * HOUR);
  });

  it('rolls to tomorrow when the time today has already passed', () => {
    expect(parseClockTime('08:00', at(9))).toBe(23 * HOUR);
    // Exactly now -> tomorrow, never a zero delay.
    expect(parseClockTime('09:00', at(9))).toBe(DAY);
  });

  it('rolls to tomorrow when today is within MIN_TIMER_MS, but keeps the boundary', () => {
    // 3s away — under the minimum, so it means tomorrow, not "instantly".
    expect(parseClockTime('09:00', at(8, 59, 57))).toBe(DAY + 3_000);
    // Exactly MIN_TIMER_MS away — still today.
    expect(parseClockTime('09:00', at(8, 59, 55))).toBe(MIN_TIMER_MS);
  });

  it('rejects out-of-range and non-clock tokens', () => {
    expect(parseClockTime('24:00', at(9))).toBeNull();
    expect(parseClockTime('25:00', at(9))).toBeNull();
    expect(parseClockTime('12:60', at(9))).toBeNull();
    expect(parseClockTime('25:70', at(9))).toBeNull();
    expect(parseClockTime('13pm', at(9))).toBeNull();
    expect(parseClockTime('0pm', at(9))).toBeNull();
    expect(parseClockTime('9:5', at(9))).toBeNull(); // minutes must be 2 digits
    expect(parseClockTime('9', at(9))).toBeNull(); // bare number is a duration's problem
    expect(parseClockTime('12:10 am', at(9))).toBeNull(); // spaced form is unreachable anyway
    expect(parseClockTime('2h', at(9))).toBeNull();
    expect(parseClockTime('soon', at(9))).toBeNull();
    expect(parseClockTime('', at(9))).toBeNull();
    expect(parseClockTime(null, at(9))).toBeNull();
  });

  it('is pure — it reads the injected now, never the real clock', () => {
    const spy = vi.spyOn(Date, 'now');
    try {
      expect(parseClockTime('9pm', at(9))).toBe(12 * HOUR);
      expect(parseClockTime('9pm', at(10))).toBe(11 * HOUR);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('formatDuration', () => {
  it('formats compactly', () => {
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(7_200_000)).toBe('2h');
    expect(formatDuration(5_400_000)).toBe('1h 30m');
    expect(formatDuration(90_061_000)).toBe('1d 1h 1m');
  });

  it('drops sub-minute remainders past a minute and never goes negative', () => {
    expect(formatDuration(61_000)).toBe('1m');
    expect(formatDuration(-5)).toBe('0s');
  });
});

describe('parseTimerCommand', () => {
  it('bare -> list', () => {
    expect(parseTimerCommand('')).toEqual({ kind: 'list' });
    expect(parseTimerCommand('   ')).toEqual({ kind: 'list' });
  });

  it('cancel forms', () => {
    expect(parseTimerCommand('cancel')).toEqual({ kind: 'cancel', which: 'all' });
    expect(parseTimerCommand('cancel all')).toEqual({ kind: 'cancel', which: 'all' });
    expect(parseTimerCommand('cancel 3')).toEqual({ kind: 'cancel', which: 3 });
    expect(parseTimerCommand('cancel #12')).toEqual({ kind: 'cancel', which: 12 });
    expect(parseTimerCommand('cancel nope').kind).toBe('error');
  });

  it('set with plain message keeps original spacing', () => {
    expect(parseTimerCommand("2h hey  what's up")).toEqual({
      kind: 'set', delayMs: 7_200_000, message: "hey  what's up",
    });
  });

  it('set with a slash command as message', () => {
    expect(parseTimerCommand('2h /compact')).toEqual({
      kind: 'set', delayMs: 7_200_000, message: '/compact',
    });
  });

  it('rejects bad duration, too short, too long, empty message', () => {
    expect(parseTimerCommand('soon hello').kind).toBe('error');
    expect(parseTimerCommand('1s hello').kind).toBe('error');
    expect(parseTimerCommand('367d hello').kind).toBe('error');
    expect(parseTimerCommand('30d hello')).toMatchObject({ kind: 'set', delayMs: 30 * DAY });
    expect(parseTimerCommand('366d hello').kind).toBe('set');
    expect(parseTimerCommand('2h').kind).toBe('error');
    expect(MIN_TIMER_MS).toBeLessThan(MAX_TIMER_MS);
  });

  it('duration forms parse identically whatever now is injected', () => {
    const spy = vi.spyOn(Date, 'now');
    try {
      for (const now of [at(0), at(9), at(23, 59)]) {
        expect(parseTimerCommand('1h30m ping', now)).toEqual({
          kind: 'set', delayMs: 5_400_000, message: 'ping',
        });
      }
      expect(parseTimerCommand('cancel 3', at(9))).toEqual({ kind: 'cancel', which: 3 });
      expect(parseTimerCommand('', at(9))).toEqual({ kind: 'list' });
      expect(spy).not.toHaveBeenCalled(); // pure when now is supplied
    } finally {
      spy.mockRestore();
    }
  });

  it('sets from a clock time in both 24h and 12h forms', () => {
    expect(parseTimerCommand('00:10 stand up', at(0))).toEqual({
      kind: 'set', delayMs: 10 * MINUTE, message: 'stand up',
    });
    expect(parseTimerCommand('12:10am stand up', at(0))).toEqual({
      kind: 'set', delayMs: 10 * MINUTE, message: 'stand up',
    });
    expect(parseTimerCommand('9pm /compact', at(9))).toEqual({
      kind: 'set', delayMs: 12 * HOUR, message: '/compact',
    });
    expect(parseTimerCommand("14:30 hey  what's up", at(9))).toEqual({
      kind: 'set', delayMs: 5 * HOUR + 30 * MINUTE, message: "hey  what's up",
    });
  });

  it('rolls a past clock time to tomorrow rather than refusing it', () => {
    expect(parseTimerCommand('00:10 morning', at(9))).toEqual({
      kind: 'set', delayMs: 15 * HOUR + 10 * MINUTE, message: 'morning',
    });
    // Under MIN_TIMER_MS today -> tomorrow, so the min guard never trips.
    expect(parseTimerCommand('09:00 morning', at(8, 59, 57))).toEqual({
      kind: 'set', delayMs: DAY + 3_000, message: 'morning',
    });
  });

  it('only reads the first token, so a spaced meridiem lands in the message', () => {
    // Documented non-support: "12:10 am hi" reads the token as the 24h form
    // (12:10 = ten past NOON, not past midnight) and sends "am hi" — which is
    // exactly why the spaced meridiem isn't part of the grammar.
    expect(parseTimerCommand('12:10 am hi', at(0))).toEqual({
      kind: 'set', delayMs: 12 * HOUR + 10 * MINUTE, message: 'am hi',
    });
  });

  it('needs a message for a clock time too', () => {
    expect(parseTimerCommand('00:10', at(0)).kind).toBe('error');
    expect(parseTimerCommand('9pm', at(0)).kind).toBe('error');
  });

  it('errors on clock-shaped but out-of-range tokens, naming the clock forms', () => {
    for (const bad of ['25:70', '24:00', '12:60', '13pm', '0pm', '9:5']) {
      const parsed = parseTimerCommand(`${bad} hi`, at(9));
      expect(parsed.kind).toBe('error');
      expect(parsed.message).toContain(bad);
      expect(parsed.message).toMatch(/clock time/i);
    }
  });

  it('teaches both forms when the token is neither', () => {
    const parsed = parseTimerCommand('soon hello', at(9));
    expect(parsed.kind).toBe('error');
    expect(parsed.message).toMatch(/duration/i);
    expect(parsed.message).toMatch(/clock time/i);
    // Bare numbers stay ambiguous-and-refused, not read as an hour.
    expect(parseTimerCommand('5 hello', at(9)).kind).toBe('error');
  });
});

describe('timerCancelButton', () => {
  it('emits the picker-convention shape the router and dispatcher key on', () => {
    // id prefix `timer-` -> non-answerable frame (journal-input-router
    // PICKER_OPTION_ID); value -> what a Matron tap sends back as the
    // prompt_reply choice (picker-dispatch TIMER_ARG).
    expect(timerCancelButton(12)).toEqual({
      id: 'timer-cancel-12',
      label: '🚫 Cancel timer',
      value: 'timer:cancel:12',
    });
  });
});

describe('timerSendNowButton', () => {
  it('emits the same picker-convention shape with the send verb', () => {
    expect(timerSendNowButton(12)).toEqual({
      id: 'timer-send-12',
      label: '📤 Send now',
      value: 'timer:send:12',
    });
  });
});

// Harness: fake clock + captured timers, no real time or fs.
function makeStore({ persisted, onFire = () => {}, start = 1_000_000 } = {}) {
  let clock = start;
  const scheduled = new Map(); // handle -> { fn, delay }
  let nextHandle = 1;
  const saves = [];
  const store = createTimerStore({
    load: () => persisted,
    save: (data) => saves.push(JSON.parse(JSON.stringify(data))),
    now: () => clock,
    setTimer: (fn, delay) => {
      const handle = nextHandle++;
      scheduled.set(handle, { fn, delay });
      return handle;
    },
    clearTimer: (handle) => scheduled.delete(handle),
    onFire,
  });
  return {
    store, saves, scheduled,
    tick(ms) {
      clock += ms;
      for (const [handle, t] of [...scheduled]) {
        t.delay -= ms;
        if (t.delay <= 0) {
          scheduled.delete(handle);
          t.fn();
        }
      }
    },
  };
}

describe('createTimerStore: waits past the setTimeout ceiling', () => {
  // Node fires a setTimeout over 2^31-1 ms (~24.8 days) at once, so a long
  // wait is armed as a chain of links no longer than MAX_TIMER_CHUNK_MS.
  const CEILING = 2 ** 31 - 1;

  it('never hands setTimeout a delay over the ceiling, and fires once at the exact time', () => {
    const fired = [];
    const h = makeStore({ onFire: (r) => fired.push(r) });
    h.store.add({ convoId: 'c1', text: 'Christmas eve check', delayMs: 90 * DAY });
    const delays = [];
    for (let elapsed = 0; elapsed < 90 * DAY;) {
      const [t] = [...h.scheduled.values()];
      expect(t.delay).toBeLessThanOrEqual(CEILING);
      expect(t.delay).toBeLessThanOrEqual(MAX_TIMER_CHUNK_MS);
      delays.push(t.delay);
      elapsed += t.delay;
      expect(fired).toHaveLength(0);
      h.tick(t.delay);
    }
    expect(fired).toEqual([expect.objectContaining({ text: 'Christmas eve check' })]);
    expect(delays.reduce((a, b) => a + b, 0)).toBe(90 * DAY);
    expect(h.scheduled.size).toBe(0);
    expect(h.store.listForConvo('c1')).toHaveLength(0);
  });

  it('a link waking does not touch the file; only the real fire removes the record', () => {
    const h = makeStore();
    h.store.add({ convoId: 'c1', text: 'x', delayMs: 60 * DAY });
    const saves = h.saves.length;
    h.tick(MAX_TIMER_CHUNK_MS);
    expect(h.saves.length).toBe(saves);
    expect(h.store.listForConvo('c1')).toHaveLength(1);
  });

  it('cancel stops a chain part-way, and Send now delivers at once', () => {
    const fired = [];
    const h = makeStore({ onFire: (r) => fired.push(r.text) });
    h.store.add({ convoId: 'c1', text: 'cancelled', delayMs: 300 * DAY });
    h.store.add({ convoId: 'c1', text: 'sent now', delayMs: 300 * DAY });
    h.tick(MAX_TIMER_CHUNK_MS * 2);
    expect(h.store.cancel('c1', 1)).toHaveLength(1);
    expect(h.store.fireNow('c1', 2)).toBeTruthy();
    expect(fired).toEqual(['sent now']);
    h.tick(300 * DAY);
    expect(fired).toEqual(['sent now']);
    expect(h.scheduled.size).toBe(0);
  });

  it('init re-arms a far-off record from disk as a chain too', () => {
    const fired = [];
    const start = 1_000_000;
    const h = makeStore({ start, onFire: (r) => fired.push(r.id), persisted: { nextId: 8, timers: [{ id: 7, convoId: 'c1', text: 'x', fireAt: start + 200 * DAY, createdAt: 1 }] } });
    h.store.init();
    expect([...h.scheduled.values()][0].delay).toBe(MAX_TIMER_CHUNK_MS);
    let elapsed = 0;
    while (h.scheduled.size) {
      const [t] = [...h.scheduled.values()];
      elapsed += t.delay;
      h.tick(t.delay);
    }
    expect(elapsed).toBe(200 * DAY);
    expect(fired).toEqual([7]);
  });
});

describe('createTimerStore', () => {
  it('add persists, arms, and fires exactly once with the record', () => {
    const fired = [];
    const h = makeStore({ onFire: (r) => fired.push(r) });
    const rec = h.store.add({ convoId: 'c1', roomId: 'r1', text: 'hello', delayMs: 60_000 });
    expect(rec.id).toBe(1);
    expect(h.saves.at(-1).timers).toHaveLength(1);

    h.tick(59_999);
    expect(fired).toHaveLength(0);
    h.tick(1);
    expect(fired).toEqual([expect.objectContaining({ id: 1, convoId: 'c1', text: 'hello' })]);
    // Removed + persisted BEFORE onFire ran, so a crash there can't replay.
    expect(h.saves.at(-1).timers).toHaveLength(0);
    expect(h.store.listForConvo('c1')).toHaveLength(0);
  });

  it('removes and persists before invoking onFire, and survives onFire throwing', () => {
    let timersAtFire = null;
    const h = makeStore({
      onFire: () => {
        timersAtFire = h.saves.at(-1).timers.length;
        throw new Error('boom');
      },
    });
    h.store.add({ convoId: 'c1', text: 'x', delayMs: 10_000 });
    expect(() => h.tick(10_000)).not.toThrow();
    expect(timersAtFire).toBe(0);
  });

  it('list is convo-scoped and sorted by fireAt', () => {
    const h = makeStore();
    h.store.add({ convoId: 'c1', text: 'later', delayMs: 120_000 });
    h.store.add({ convoId: 'c2', text: 'other convo', delayMs: 30_000 });
    h.store.add({ convoId: 'c1', text: 'sooner', delayMs: 60_000 });
    expect(h.store.listForConvo('c1').map(t => t.text)).toEqual(['sooner', 'later']);
  });

  it('cancel by id and cancel all are convo-scoped', () => {
    const fired = [];
    const h = makeStore({ onFire: (r) => fired.push(r.text) });
    const a = h.store.add({ convoId: 'c1', text: 'a', delayMs: 60_000 });
    h.store.add({ convoId: 'c1', text: 'b', delayMs: 60_000 });
    h.store.add({ convoId: 'c2', text: 'keep', delayMs: 60_000 });

    expect(h.store.cancel('c2', a.id)).toEqual([]); // wrong convo can't cancel it
    expect(h.store.cancel('c1', a.id).map(t => t.text)).toEqual(['a']);
    expect(h.store.cancel('c1', 'all').map(t => t.text)).toEqual(['b']);
    expect(h.store.cancel('c1', 'all')).toEqual([]);

    h.tick(60_000);
    expect(fired).toEqual(['keep']); // cancelled handles were cleared
  });

  it('fireNow delivers immediately, convo-scoped, removing the record and its handle', () => {
    const fired = [];
    const h = makeStore({ onFire: (r) => fired.push(r.text) });
    const a = h.store.add({ convoId: 'c1', text: 'a', delayMs: 60_000 });
    h.store.add({ convoId: 'c2', text: 'other', delayMs: 60_000 });

    expect(h.store.fireNow('c2', a.id)).toBeNull(); // wrong convo can't fire it
    expect(fired).toEqual([]);

    expect(h.store.fireNow('c1', a.id)).toEqual(expect.objectContaining({ id: a.id, text: 'a' }));
    expect(fired).toEqual(['a']);
    // Removed + persisted (same fire path as natural expiry) — the armed
    // timeout was cleared, so ticking past the original delay can't
    // double-fire, and a repeat tap finds nothing.
    expect(h.saves.at(-1).timers.map(t => t.text)).toEqual(['other']);
    expect(h.store.fireNow('c1', a.id)).toBeNull();
    h.tick(60_000);
    expect(fired).toEqual(['a', 'other']);
  });

  it('ids keep incrementing across cancels (no renumbering races)', () => {
    const h = makeStore();
    const a = h.store.add({ convoId: 'c1', text: 'a', delayMs: 60_000 });
    h.store.cancel('c1', a.id);
    const b = h.store.add({ convoId: 'c1', text: 'b', delayMs: 60_000 });
    expect(b.id).toBe(a.id + 1);
  });

  it('init re-arms persisted timers with remaining delay and graces ONLY overdue ones', () => {
    const fired = [];
    const persisted = {
      nextId: 7,
      timers: [
        { id: 3, convoId: 'c1', roomId: 'r1', fireAt: 1_000_000 + 30_000, text: 'future', createdAt: 0 },
        // Due sooner than the grace window — must still fire at its stored
        // fireAt, NOT be pushed out to the grace (Bugbot, PR #171).
        { id: 4, convoId: 'c1', roomId: 'r1', fireAt: 1_000_000 + 2_000, text: 'near-due', createdAt: 0 },
        { id: 5, convoId: 'c1', roomId: 'r1', fireAt: 1_000_000 - 999_999, text: 'overdue', createdAt: 0 },
      ],
    };
    const h = makeStore({ persisted, onFire: (r) => fired.push(r.text) });
    expect(h.store.init()).toBe(3);

    h.tick(2_000);
    expect(fired).toEqual(['near-due']);
    h.tick(OVERDUE_GRACE_MS - 2_000);
    expect(fired).toEqual(['near-due', 'overdue']);
    h.tick(30_000 - OVERDUE_GRACE_MS);
    expect(fired).toEqual(['near-due', 'overdue', 'future']);

    // nextId carried over — new ids don't collide with persisted ones.
    expect(h.store.add({ convoId: 'c1', text: 'new', delayMs: 60_000 }).id).toBe(7);
  });

  it('a new id is above every kept timer, whatever nextId the file gives', () => {
    const kept = [
      { id: 4, convoId: 'c1', fireAt: 1_500_000, text: 'four' },
      { id: 9, convoId: 'c2', fireAt: 1_600_000, text: 'nine' },
    ];
    for (const nextId of [undefined, 'x', 1, 9, 0, -3]) {
      const h = makeStore({ persisted: { nextId, timers: kept.map((t) => ({ ...t })) } });
      h.store.init();
      expect(h.store.add({ convoId: 'c1', text: 'new', delayMs: 60_000 }).id, String(nextId)).toBe(10);
      expect(h.store.add({ convoId: 'c1', text: 'newer', delayMs: 60_000 }).id, String(nextId)).toBe(11);
    }
    // A counter already past the kept timers is left alone.
    const h = makeStore({ persisted: { nextId: 20, timers: kept.map((t) => ({ ...t })) } });
    expect(h.store.add({ convoId: 'c1', text: 'new', delayMs: 60_000 }).id).toBe(20);
  });

  it('tolerates a corrupt/empty persisted file and malformed records', () => {
    const bad = { nextId: 'x', timers: [null, { id: 1 }, { id: 2, convoId: 'c1', fireAt: 1_500_000, text: 'ok' }] };
    const h = makeStore({ persisted: bad });
    expect(h.store.init()).toBe(1);
    expect(h.store.listForConvo('c1')).toHaveLength(1);

    const throwing = createTimerStore({
      load: () => { throw new Error('corrupt'); },
      save: () => {}, now: () => 0, setTimer: () => 1, clearTimer: () => {}, onFire: () => {},
      log: vi.fn(),
    });
    expect(throwing.init()).toBe(0);
  });
});

describe('hold-awake reminders', () => {
  it('add carries holdAwake and source only when set, and persists them', () => {
    const h = makeStore();
    const plain = h.store.add({ convoId: 'c1', text: 'plain', delayMs: 60_000 });
    const held = h.store.add({ convoId: 'c1', text: 'held', delayMs: 120_000, holdAwake: true, source: 'agent' });
    expect(plain).not.toHaveProperty('holdAwake');
    expect(plain).not.toHaveProperty('source');
    expect(held).toMatchObject({ holdAwake: true, source: 'agent' });
    expect(h.saves.at(-1).timers.find(t => t.id === held.id)).toMatchObject({ holdAwake: true, source: 'agent' });
  });

  it('holdAwakeUntil is the latest held fireAt, convo-scoped or global, null when none', () => {
    const h = makeStore();
    expect(h.store.holdAwakeUntil('c1')).toBeNull();
    h.store.add({ convoId: 'c1', text: 'a', delayMs: 60_000 });
    expect(h.store.holdAwakeUntil('c1')).toBeNull();
    h.store.add({ convoId: 'c1', text: 'b', delayMs: 120_000, holdAwake: true });
    const c = h.store.add({ convoId: 'c2', text: 'c', delayMs: 300_000, holdAwake: true });
    expect(h.store.holdAwakeUntil('c1')).toBe(1_000_000 + 120_000);
    expect(h.store.holdAwakeUntil()).toBe(1_000_000 + 300_000);
    h.store.cancel('c2', c.id);
    expect(h.store.holdAwakeUntil()).toBe(1_000_000 + 120_000);
    h.tick(120_000);
    expect(h.store.holdAwakeUntil()).toBeNull();
  });

  it('survives a restart: held records re-arm from disk with the flag intact', () => {
    const persisted = { nextId: 3, timers: [{ id: 2, convoId: 'c1', fireAt: 1_500_000, text: 'held', holdAwake: true, source: 'agent' }] };
    const h = makeStore({ persisted });
    h.store.init();
    expect(h.store.holdAwakeUntil('c1')).toBe(1_500_000);
    expect(h.store.listForConvo('c1')[0]).toMatchObject({ holdAwake: true, source: 'agent' });
  });
});

describe('add({ requirePersist })', () => {
  const failing = (setTimer) => createTimerStore({
    load: () => null, save: () => { throw new Error('ENOSPC'); }, now: () => 0,
    setTimer, clearTimer: () => {}, onFire: () => {}, log: () => {},
  });

  it('rolls the record back and arms nothing when the save fails', () => {
    const setTimer = vi.fn(() => 1);
    const store = failing(setTimer);
    expect(store.add({ convoId: 'c1', text: 'x', delayMs: 60_000, requirePersist: true })).toBeNull();
    expect(store.listForConvo('c1')).toEqual([]);
    expect(setTimer).not.toHaveBeenCalled();
  });

  it('without it a failed save still arms in memory, as /timer always has', () => {
    const setTimer = vi.fn(() => 1);
    const store = failing(setTimer);
    expect(store.add({ convoId: 'c1', text: 'x', delayMs: 60_000 })).toMatchObject({ id: 1 });
    expect(setTimer).toHaveBeenCalledTimes(1);
  });
});

describe('keepAwakeMarker', () => {
  it('is null without held records and the latest held fireAt otherwise', () => {
    expect(keepAwakeMarker([])).toBeNull();
    expect(keepAwakeMarker(null)).toBeNull();
    expect(keepAwakeMarker([{ id: 1, fireAt: 5, text: 'x' }])).toBeNull();
    expect(keepAwakeMarker([
      { id: 1, fireAt: 5, holdAwake: true },
      { id: 2, fireAt: 9, holdAwake: true },
      { id: 3, fireAt: 99 },
      null,
    ])).toEqual({ until: 9, reminders: 2 });
  });
});

describe('holdAwakeMarker', () => {
  it('is the same marker the save path derives, including records re-armed from disk', () => {
    const now = 1_700_000_000_000;
    const persisted = { nextId: 3, timers: [
      { id: 1, convoId: 'c1', fireAt: now + 60_000, text: 'a', createdAt: now, holdAwake: true, source: 'agent' },
      { id: 2, convoId: 'c2', fireAt: now + 120_000, text: 'b', createdAt: now },
    ] };
    const store = createTimerStore({ load: () => persisted, save: () => {}, now: () => now, setTimer: () => 1, clearTimer: () => {}, onFire: () => {} });
    expect(store.holdAwakeMarker()).toEqual(keepAwakeMarker(persisted.timers));
    expect(store.holdAwakeMarker()).toEqual({ until: now + 60_000, reminders: 1 });
    store.cancel('c1', 1);
    expect(store.holdAwakeMarker()).toBeNull();
  });
});

describe('parseClockHourMinute', () => {
  it('is the clock grammar parseClockTime accepts, as an hour and a minute', () => {
    expect(parseClockHourMinute('08:00')).toEqual({ hour: 8, minute: 0 });
    expect(parseClockHourMinute('17:05')).toEqual({ hour: 17, minute: 5 });
    expect(parseClockHourMinute('9pm')).toEqual({ hour: 21, minute: 0 });
    expect(parseClockHourMinute('12:10am')).toEqual({ hour: 0, minute: 10 });
    for (const bad of ['25:00', '13pm', '9', 'soon', '', null]) expect(parseClockHourMinute(bad)).toBeNull();
  });
});

// Daily repeating reminders (reminder_create repeat: "daily"). The clock is
// real UTC instants and the zone is named, so these hold in any host TZ.
describe('daily repeating reminders', () => {
  const utc = (iso) => Date.parse(iso);
  const LONDON_8AM = { kind: 'daily', hour: 8, minute: 0, tz: 'Europe/London' };
  // 2026-10-24 06:00Z = 07:00 BST, the day before the clocks go back.
  const START = utc('2026-10-24T06:00:00Z');
  const addDaily = (h, extra = {}) => h.store.add({
    convoId: 'c1', roomId: 'r1', text: 'run the sweep', delayMs: utc('2026-10-24T07:00:00Z') - START,
    source: 'agent', repeat: LONDON_8AM, ...extra,
  });
  // The armed delay of the one pending handle.
  const armed = (h) => [...h.scheduled.values()].map(t => t.delay);

  it('persists the repeat on the record, next to the fireAt the host greps', () => {
    const h = makeStore({ start: START });
    const rec = addDaily(h);
    expect(rec.repeat).toEqual(LONDON_8AM);
    expect(h.saves.at(-1).timers[0]).toMatchObject({ id: rec.id, fireAt: utc('2026-10-24T07:00:00Z'), repeat: LONDON_8AM });
    // The host's wake probe is `grep -o '"fireAt": *[0-9]*'` over the file:
    // exactly one fireAt per record, the next fire, and nothing else that
    // matches it.
    const json = JSON.stringify(h.saves.at(-1), null, 2);
    expect(json.match(/"fireAt": *[0-9]*/g)).toEqual([`"fireAt": ${utc('2026-10-24T07:00:00Z')}`]);
  });

  it('on fire: delivers, then keeps the same record (same id) re-armed for the next occurrence, across the clock change', () => {
    const fired = [];
    const h = makeStore({ start: START, onFire: (r) => fired.push({ ...r }) });
    const rec = addDaily(h);
    h.tick(HOUR);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ id: rec.id, text: 'run the sweep', fireAt: utc('2026-10-24T07:00:00Z') });
    // 08:00 GMT on the 25th is 08:00Z — 25 hours later, same wall clock.
    const [next] = h.store.listForConvo('c1');
    expect(next).toMatchObject({ id: rec.id, fireAt: utc('2026-10-25T08:00:00Z'), repeat: LONDON_8AM });
    expect(h.saves.at(-1).timers).toEqual([expect.objectContaining({ id: rec.id, fireAt: utc('2026-10-25T08:00:00Z') })]);
    expect(armed(h)).toEqual([25 * HOUR]);

    h.tick(25 * HOUR);
    expect(fired.map(f => f.id)).toEqual([rec.id, rec.id]);
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-26T08:00:00Z'));
  });

  it('delivers BEFORE the re-arm is persisted: a crash in between replays the fire, it never loses the schedule', () => {
    let onDiskAtFire = null;
    const h = makeStore({
      start: START,
      onFire: () => { onDiskAtFire = h.saves.at(-1).timers.map(t => ({ id: t.id, fireAt: t.fireAt })); },
    });
    const rec = addDaily(h);
    h.tick(HOUR);
    // What a crash inside onFire would leave on disk: the record, still due
    // at the occurrence being delivered.
    expect(onDiskAtFire).toEqual([{ id: rec.id, fireAt: utc('2026-10-24T07:00:00Z') }]);
  });

  it('a throwing delivery still re-arms', () => {
    const h = makeStore({ start: START, onFire: () => { throw new Error('boom'); } });
    addDaily(h);
    expect(() => h.tick(HOUR)).not.toThrow();
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-25T08:00:00Z'));
  });

  it('survives a restart: the re-armed record is re-armed from disk and keeps its id and repeat', () => {
    const h = makeStore({ start: START });
    const rec = addDaily(h);
    h.tick(HOUR);
    const onDisk = h.saves.at(-1);

    const fired = [];
    const h2 = makeStore({ start: utc('2026-10-24T12:00:00Z'), persisted: JSON.parse(JSON.stringify(onDisk)), onFire: (r) => fired.push(r.id) });
    expect(h2.store.init()).toBe(1);
    expect(armed(h2)).toEqual([utc('2026-10-25T08:00:00Z') - utc('2026-10-24T12:00:00Z')]);
    h2.tick(utc('2026-10-25T08:00:00Z') - utc('2026-10-24T12:00:00Z'));
    expect(fired).toEqual([rec.id]);
    expect(h2.store.listForConvo('c1')[0]).toMatchObject({ id: rec.id, repeat: LONDON_8AM, fireAt: utc('2026-10-26T08:00:00Z') });
    // New ids still don't collide with the repeating one.
    expect(h2.store.add({ convoId: 'c1', text: 'x', delayMs: HOUR }).id).toBe(rec.id + 1);
  });

  it('a restart between the fire and the re-arm fires it again once (duplicate, not lost), then re-arms', () => {
    // The file as a crash inside onFire leaves it: the occurrence just
    // delivered is still the pending fireAt.
    const persisted = { nextId: 2, timers: [{ id: 1, convoId: 'c1', roomId: 'r1', text: 'run the sweep', createdAt: START, fireAt: utc('2026-10-24T07:00:00Z'), source: 'agent', repeat: LONDON_8AM }] };
    const fired = [];
    const h = makeStore({ start: utc('2026-10-24T07:00:30Z'), persisted, onFire: (r) => fired.push(r.id) });
    h.store.init();
    h.tick(OVERDUE_GRACE_MS);
    expect(fired).toEqual([1]);
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-25T08:00:00Z'));
  });

  it('missed occurrences while the box slept fire ONCE, then the next future occurrence is armed — no burst', () => {
    // Due three days ago; the bridge comes back at 12:00 BST on the 24th.
    const persisted = { nextId: 5, timers: [{ id: 4, convoId: 'c1', roomId: 'r1', text: 'run the sweep', createdAt: 0, fireAt: utc('2026-10-21T07:00:00Z'), source: 'agent', repeat: LONDON_8AM }] };
    const fired = [];
    const h = makeStore({ start: utc('2026-10-24T11:00:00Z'), persisted, onFire: (r) => fired.push(r.id) });
    h.store.init();
    h.tick(OVERDUE_GRACE_MS);
    expect(fired).toEqual([4]);
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-25T08:00:00Z'));
    expect(armed(h)).toHaveLength(1);
    h.tick(HOUR);
    expect(fired).toEqual([4]);
  });

  it('cancel stops it for good', () => {
    const fired = [];
    const h = makeStore({ start: START, onFire: (r) => fired.push(r.id) });
    const rec = addDaily(h);
    h.tick(HOUR);
    expect(h.store.cancel('c1', rec.id).map(t => t.id)).toEqual([rec.id]);
    expect(h.saves.at(-1).timers).toEqual([]);
    expect(h.scheduled.size).toBe(0);
    h.tick(3 * 24 * HOUR);
    expect(fired).toEqual([rec.id]);
  });

  it('Send-now delivers it now and keeps the schedule it already had', () => {
    const fired = [];
    const h = makeStore({ start: START, onFire: (r) => fired.push(r.id) });
    const rec = addDaily(h);
    h.tick(10 * MINUTE);
    expect(h.store.fireNow('c1', rec.id)).toEqual(expect.objectContaining({ id: rec.id }));
    expect(fired).toEqual([rec.id]);
    // Today's 08:00 is still ahead, so it still comes — the tap was an extra
    // delivery, not a skip.
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-24T07:00:00Z'));
    expect(h.scheduled.size).toBe(1);
    h.tick(50 * MINUTE);
    expect(fired).toEqual([rec.id, rec.id]);
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-25T08:00:00Z'));
  });

  it('Send-now never moves the schedule, even a tap within MIN_TIMER_MS of the occurrence: that occurrence still fires', () => {
    const fired = [];
    const h = makeStore({ start: START, onFire: (r) => fired.push(r.id) });
    const rec = addDaily(h);
    // 2 s before today's 08:00 BST (07:00Z) — inside the minimum gap.
    h.tick(HOUR - 2_000);
    const savesBefore = h.saves.length;
    const handlesBefore = [...h.scheduled.keys()];
    h.store.fireNow('c1', rec.id);
    expect(fired).toEqual([rec.id]);
    // Record, armed handle and file all untouched: a pure extra delivery.
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-24T07:00:00Z'));
    expect([...h.scheduled.keys()]).toEqual(handlesBefore);
    expect(h.saves.length).toBe(savesBefore);
    h.tick(2_000);
    expect(fired).toEqual([rec.id, rec.id]);
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-25T08:00:00Z'));
  });

  it('Send-now on a repeating record survives a throwing delivery and keeps it armed', () => {
    const h = makeStore({ start: START, onFire: () => { throw new Error('boom'); } });
    const rec = addDaily(h);
    expect(h.store.fireNow('c1', rec.id)).toEqual(expect.objectContaining({ id: rec.id }));
    expect(h.scheduled.size).toBe(1);
    expect(h.store.listForConvo('c1')[0].fireAt).toBe(utc('2026-10-24T07:00:00Z'));
  });

  it('never holds the box awake: a repeating record is left out of the keep-awake marker', () => {
    const h = makeStore({ start: START });
    addDaily(h, { holdAwake: true });
    expect(h.store.holdAwakeMarker()).toBeNull();
    expect(h.store.holdAwakeUntil('c1')).toBeNull();
    expect(keepAwakeMarker([{ fireAt: 5, holdAwake: true, repeat: LONDON_8AM }])).toBeNull();
  });

  it('a persisted repeat that no longer parses degrades to a one-shot: it fires once and is removed', () => {
    const persisted = { nextId: 2, timers: [{ id: 1, convoId: 'c1', text: 'x', createdAt: 0, fireAt: START + HOUR, repeat: { kind: 'daily', hour: 8, minute: 0, tz: 'Gone/Zone' } }] };
    const fired = [];
    const h = makeStore({ start: START, persisted, onFire: (r) => fired.push(r.id) });
    h.store.init();
    h.tick(HOUR);
    expect(fired).toEqual([1]);
    expect(h.store.listForConvo('c1')).toEqual([]);
  });
});

describe('timerPromptId', () => {
  it('is derived from the id and createdAt', () => {
    expect(timerPromptId({ id: 3, createdAt: 1234 })).toBe('timer_3_1234');
  });
});

it('reads a clock timer in the conversation zone and lists the next local wall time', () => {
  const now = Date.parse('2026-09-30T22:30:00Z');
  const zone = 'Europe/Berlin';
  expect(parseTimerCommand('01:30 check', now, zone)).toEqual({ kind: 'set', delayMs: HOUR, message: 'check' });
  expect(parseTimerCommand('1h check', now, zone).delayMs).toBe(HOUR);
  // The repeated hour: today's second 01:30 is 15 minutes away.
  expect(parseTimerCommand('01:30 check', Date.parse('2026-10-25T01:15:00Z'), 'Europe/London').delayMs).toBe(HOUR / 4);
  expect(parseTimerCommand('01:30 check', now, 'Bad/Zone')).toEqual(parseTimerCommand('01:30 check', now));
  const record = { fireAt: now + HOUR, createdAt: now - DAY, id: 1, text: 'check' };
  expect(timerListLine(record, zone, now)).toContain('1:30 AM Berlin');
  expect(timerListLine(record, null, now)).toBe(`#${record.id} — in 1h: "check"`);
  expect(timerListLine({ ...record, repeat: { hour: 9, minute: 0, tz: 'Asia/Tokyo' } }, zone, now))
    .toContain('daily at 09:00 Asia/Tokyo, next in 1h (at 1:30 AM Berlin)');
});
