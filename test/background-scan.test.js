import { describe, it, expect, vi } from 'vitest';
import { createBackgroundScanner, noteTurnBoundary, backgroundScanEligible, BACKGROUND_LEASE_MS } from '../lib/background-scan.js';
import { beginTurn, endTurn } from '../lib/turn-cause.js';

// A table read the test resolves by hand, so a turn can start or end while a
// scan is in flight.
function controlledReads() {
  const reads = [];
  const readTable = vi.fn(() => new Promise((resolve) => reads.push(resolve)));
  return { reads, readTable };
}
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function harness(over = {}) {
  const { reads, readTable } = controlledReads();
  const leases = [];
  const timers = [];
  const scanner = createBackgroundScanner({
    readTable,
    hasWork: (session, table) => table.work === true,
    setBackground: (session, until) => leases.push([session.id, until]),
    now: () => 1_000,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    ...over,
  });
  return { scanner, reads, readTable, leases, timers };
}
const idle = (id = 's') => ({ id, alive: true, busy: false, currentTurn: null });

describe('background scans', () => {
  it('leases while work remains and drops the lease once it is gone', async () => {
    const { scanner, reads, leases } = harness();
    const s = idle();
    scanner.schedule(s);
    reads.shift()({ work: true });
    await flush();
    scanner.schedule(s);
    reads.shift()({ work: false });
    await flush();
    expect(leases).toEqual([['s', 1_000 + BACKGROUND_LEASE_MS], ['s', null]]);
  });

  it('drops a scan whose idle period ended while it was in flight', async () => {
    const { scanner, reads, leases } = harness();
    const s = idle();
    scanner.schedule(s);
    // A new turn starts and ends before the table comes back.
    beginTurn(s, null);
    endTurn(s);
    reads.shift()({ work: true });
    await flush();
    expect(leases).toEqual([]);
  });

  it('never scans, or applies, while a turn is on the session, busy or not', async () => {
    const { scanner, readTable, reads, leases } = harness();
    // A turn the harness started by itself: a turn, not busy, before its first output.
    const harnessTurn = { ...idle(), currentTurn: { causes: null } };
    expect(scanner.schedule(harnessTurn, 5000)).toBe(false);
    expect(scanner.schedule({ ...idle(), busy: true })).toBe(false);
    expect(readTable).not.toHaveBeenCalled();
    // A scan that began idle but finds a turn on the session when it lands.
    const s = idle();
    scanner.schedule(s);
    s.currentTurn = { causes: null };
    reads.shift()({ work: true });
    await flush();
    expect(leases).toEqual([]);
  });

  it('a turn boundary cancels a scan still waiting on its timer', () => {
    const cleared = [];
    const { scanner, timers, readTable } = harness();
    const s = idle();
    scanner.schedule(s, 5000);
    expect(timers).toHaveLength(1);
    noteTurnBoundary(s, (t) => cleared.push(t));
    expect(cleared).toEqual([timers[0]]);
    expect(s._backgroundScan).toBeNull();
    expect(readTable).not.toHaveBeenCalled();
  });

  it('coalesces: one scan in flight per session and idle period', async () => {
    const { scanner, readTable, reads, leases } = harness();
    const s = idle();
    expect(scanner.schedule(s)).toBe(true);
    expect(scanner.schedule(s)).toBe(false);
    expect(scanner.schedule(s, 5000)).toBe(false);
    expect(readTable).toHaveBeenCalledTimes(1);
    // A later idle period gets its own scan; the stale one lands and is dropped.
    noteTurnBoundary(s);
    noteTurnBoundary(s);
    expect(scanner.schedule(s)).toBe(true);
    reads.shift()({ work: true });
    reads.shift()({ work: false });
    await flush();
    expect(leases).toEqual([['s', null]]);
  });

  it('does nothing when journal publishing is off', () => {
    const { scanner, readTable, timers } = harness({ enabled: () => false });
    expect(scanner.schedule(idle(), 5000)).toBe(false);
    expect(scanner.schedule(idle())).toBe(false);
    expect(timers).toHaveLength(0);
    expect(readTable).not.toHaveBeenCalled();
  });

  it('apply honours the generation taken before a shared read', () => {
    const { scanner, leases } = harness();
    const s = idle();
    const ticket = scanner.begin(s);
    noteTurnBoundary(s);
    expect(scanner.apply(s, ticket, { work: true })).toBe(false);
    expect(scanner.apply(s, scanner.begin(s), { work: true })).toBe(true);
    expect(leases).toEqual([['s', 1_000 + BACKGROUND_LEASE_MS]]);
  });

  it('latest start wins: an older read landing late cannot re-lease', async () => {
    const { scanner, reads, leases } = harness();
    const s = idle();
    // The maintenance tick starts its shared read; the last task then
    // finishes and its own scan starts, lands first and finds no work.
    const tick = scanner.begin(s);
    scanner.schedule(s);
    reads.shift()({ work: false });
    await flush();
    expect(leases).toEqual([['s', null]]);
    // The tick's older read lands, still showing the work: ignored.
    expect(scanner.apply(s, tick, { work: true })).toBe(false);
    expect(leases).toEqual([['s', null]]);
    // A later scan applies as usual.
    expect(scanner.apply(s, scanner.begin(s), { work: true })).toBe(true);
    expect(leases.at(-1)).toEqual(['s', 1_000 + BACKGROUND_LEASE_MS]);
  });

  it('a dead or reaped session is never eligible', () => {
    expect(backgroundScanEligible({ ...idle(), alive: false })).toBe(false);
    expect(backgroundScanEligible({ ...idle(), _autoStopped: true })).toBe(false);
    expect(backgroundScanEligible(idle())).toBe(true);
  });
});
