import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { beginInflightInput, hasInflightInput } from '../lib/inflight-input.js';
import { WORK_HOLD_MAX_MS, liveWorkChildren, workHold } from '../lib/work-hold.js';
import { handoffIdleSince } from '../lib/pre-reap-handoff.js';
import { createJournalMediaRouter } from '../lib/journal-media.js';

// A message or media upload still being delivered has not set `busy` and is in
// no queue yet. The hold on a bridge update must see it, or the update drops
// the input.
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const now = 1_700_000_000_000;
const noCodexRuns = { forSession: () => [], all: () => [] };

function functionSource(name) {
  const start = index.indexOf(`function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  return index.slice(start, index.indexOf('\n}\n', start) + 3);
}

const sessionWorkHold = new Function('workHold', 'liveWorkChildren', 'sessionChildPid', 'MCP_SERVER_SIGNATURES', 'codexOpenRuns', `
  ${functionSource('sessionWorkHold')}
  return sessionWorkHold;
`)(workHold, liveWorkChildren, () => null, [], noCodexRuns);

function holders(session, unreadable = false) {
  return holdersIn(new Map([['room', session]]), unreadable);
}

function holdersIn(sessions, unreadable = false) {
  const table = unreadable ? Object.assign([], { unreadable: true }) : [];
  const make = new Function('sessions', 'readProcessTable', 'handoffIdleSince', 'sessionWorkHold', 'workHold', 'debug', 'Date', 'hasInflightInput', 'codexOpenRuns', `
    ${functionSource('sessionsHoldingRestart')}
    return sessionsHoldingRestart();
  `);
  return make(sessions, () => table, handoffIdleSince, sessionWorkHold, workHold, () => {}, { now: () => now }, hasInflightInput, noCodexRuns).holders;
}

describe('in-flight input counter', () => {
  it('counts until released, and releases once', () => {
    const s = {};
    const a = beginInflightInput(s);
    const b = beginInflightInput(s);
    expect(hasInflightInput(s)).toBe(true);
    a(); a();
    expect(hasInflightInput(s)).toBe(true);
    b();
    expect(hasInflightInput(s)).toBe(false);
  });
});

describe('the hold waits for input still being delivered', () => {
  for (const unreadable of [false, true]) {
    it(`holds while input is in flight (ps ${unreadable ? 'unreadable' : 'readable'})`, () => {
      const session = { alive: true, busy: false, lastActivityAt: now };
      expect(holders(session, unreadable)).toEqual([]);
      const finish = beginInflightInput(session);
      expect(holders(session, unreadable).map((h) => h.reason)).toEqual(['input queued for delivery']);
      finish();
      expect(holders(session, unreadable)).toEqual([]);
    });
  }

  it('releases the hold at the age cap', () => {
    const session = { alive: true, busy: false, lastActivityAt: now - WORK_HOLD_MAX_MS };
    beginInflightInput(session);
    expect(holders(session)).toEqual([]);
  });
});

describe('the input paths count themselves in flight', () => {
  it('typed text and wake text count as in flight until routing settles', () => {
    const typed = functionSource('journalOnText');
    expect(typed).toContain('const finishInput = beginInflightInput(session);');
    expect(typed).toMatch(/\}\)\.finally\(finishInput\);/);
    const wake = functionSource('makeWakeHandler');
    expect(wake).toContain('beginInflightInput(session)');
    expect(wake).toContain('.finally(finishInput)');
  });

  it('a media frame holds the session until it is delivered', async () => {
    const session = { alive: true, busy: false, lastActivityAt: now, claudeSessionId: 'c1', roomId: '!r:s' };
    let release;
    const gate = new Promise((r) => { release = r; });
    let seenDuring;
    const route = createJournalMediaRouter({
      isCanonicalSession: () => true,
      beginInput: beginInflightInput,
      fetchMedia: vi.fn(async () => { await gate; return { buffer: Buffer.from('x'), contentType: 'application/pdf' }; }),
      buildSavedBlocks: () => [{ type: 'text', text: 'saved' }],
      injectBlocks: () => { seenDuring = hasInflightInput(session); return true; },
      queueMedia: async () => {},
      publishNotice: () => {},
      log: { warn() {}, error() {} },
    });
    const done = route(session, { type: 'file', blobRef: 'b', contentType: 'application/pdf', name: 'a.pdf' }, {});
    expect(holders(session).map((h) => h.reason)).toEqual(['input queued for delivery']);
    release();
    await done;
    expect(seenDuring).toBe(true);
    expect(hasInflightInput(session)).toBe(false);
    expect(holders(session)).toEqual([]);
  });
});

describe('the hold survives a session replaced under the same room', () => {
  const reasons = (sessions) => holdersIn(sessions).map((h) => h.reason);

  it('an item input in flight still holds after its session is replaced', () => {
    const old = { alive: true, busy: false, lastActivityAt: now, roomId: '!r:s' };
    const finish = beginInflightInput(old);
    const replacement = { alive: true, busy: false, lastActivityAt: now, roomId: '!r:s' };
    expect(reasons(new Map([['!r:s', replacement]]))).toEqual(['input queued for delivery']);
    finish();
    expect(reasons(new Map([['!r:s', replacement]]))).toEqual([]);
  });

  it('counts per room and ignores other rooms', () => {
    const a = { roomId: '!a:s' };
    const b = { roomId: '!b:s' };
    const finishA = beginInflightInput(a);
    expect(hasInflightInput(b)).toBe(false);
    const finishA2 = beginInflightInput({ roomId: '!a:s' });
    finishA();
    expect(hasInflightInput(a)).toBe(true);
    finishA2();
    expect(hasInflightInput(a)).toBe(false);
  });

  it('a media batch that adopts the replacement session holds until it finalises', async () => {
    const mk = () => ({ alive: true, busy: false, lastActivityAt: now, claudeSessionId: 'c2', roomId: '!batch:s' });
    const old = mk();
    const replacement = mk();
    const injected = [];
    const route = createJournalMediaRouter({
      isCanonicalSession: () => true,
      beginInput: beginInflightInput,
      fetchMedia: vi.fn(async () => ({ buffer: Buffer.from('x'), contentType: 'application/pdf' })),
      buildSavedBlocks: (_s, { name }) => [{ type: 'text', text: `saved:${name}` }],
      injectBlocks: (s, blocks) => { injected.push({ s, blocks }); return true; },
      queueMedia: async () => {},
      publishNotice: () => {},
      log: { warn() {}, error() {} },
    });
    const frame = (index) => ({ type: 'file', blobRef: `b${index}`, contentType: 'application/pdf', name: `f${index}.pdf`, batch: { id: 'batch-1', total: 3, index } });
    const live = new Map([['!batch:s', old]]);
    await route(old, frame(1), {});
    expect(reasons(live)).toEqual(['input queued for delivery']);
    // The session is replaced; the next frame arrives on the new object.
    live.set('!batch:s', replacement);
    await route(replacement, frame(2), {});
    expect(injected).toEqual([]);
    expect(reasons(live)).toEqual(['input queued for delivery']);
    await route(replacement, frame(3), {});
    expect(injected.length).toBe(1);
    expect(hasInflightInput(replacement)).toBe(false);
    expect(reasons(live)).toEqual([]);
  });
});
