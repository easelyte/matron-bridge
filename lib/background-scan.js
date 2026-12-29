// Background-work scans for the journal's `background_until` lease.
//
// A turn can end while work it started keeps going (a background subagent,
// a background Bash command). The bridge reads the process table (index.js
// sessionHasBackgroundWork) and, while work remains, gives the session's
// 'waiting' a lease, `background_until`, about ten minutes ahead, renewed on
// the bridge's maintenance tick (every five minutes) and dropped once the
// work is gone. A lease nobody renews runs out on its own, so a crashed or
// restarted bridge cannot leave a chat looking busy.
//
// A scan is slow (an async process-table read, PowerShell on Windows), so
// its result may belong to an idle period that is already over. Each
// session carries a status generation that moves at every turn start and
// end (noteTurnBoundary, from lib/turn-cause.js). A scan captures it when it
// starts and applies its result only if it is unchanged and the session is
// still idle: not busy and no turn on it (a turn the harness started by
// itself is a turn before its first output, though not busy). One scan per
// session is in flight at a time; a turn boundary cancels a pending one.
//
// Within one idle period scans can still overlap (the maintenance tick's
// shared read and a task-completion scan). Each takes a sequence number when
// it starts, and a result applies only if its scan started after the last
// one applied: latest start wins, so an older read showing work cannot
// re-lease a session a newer read found finished.
//
// Pure: the clock, timers, the table read and the publish are injected.

export const BACKGROUND_LEASE_MS = 10 * 60 * 1000;
// At a turn end: read a few seconds later, so what the turn end itself runs
// (a Stop hook, a tool's last child exiting) is gone and does not read as
// background work.
export const BACKGROUND_SETTLE_MS = 5000;

// Called at every turn start and end. Moves the generation, so a scan begun
// before it is discarded, and cancels a scan still waiting on its timer.
export function noteTurnBoundary(session, clear = clearTimeout) {
  if (!session || typeof session !== 'object') return;
  session.statusGeneration = (session.statusGeneration || 0) + 1;
  if (session._backgroundScan?.timer) clear(session._backgroundScan.timer);
  session._backgroundScan = null;
}

// Idle: a live session with no turn on it.
export function backgroundScanEligible(session) {
  return !!session && !!session.alive && !session._autoStopped && !session.busy && !session.currentTurn;
}

export function createBackgroundScanner({
  enabled = () => true,
  shuttingDown = () => false,
  readTable,
  hasWork,
  setBackground,
  now = Date.now,
  setTimer = setTimeout,
  leaseMs = BACKGROUND_LEASE_MS,
}) {
  // A scan starting now: the generation it belongs to and its sequence.
  function begin(session) {
    session._backgroundScanSeq = (session._backgroundScanSeq || 0) + 1;
    return { gen: session.statusGeneration || 0, seq: session._backgroundScanSeq };
  }

  // Apply a table read for `session` begun with `ticket` (begin). True when
  // it published (or confirmed) the lease state.
  function apply(session, ticket, table) {
    if (shuttingDown() || !backgroundScanEligible(session)) return false;
    if ((session.statusGeneration || 0) !== ticket.gen) return false;
    if (ticket.seq <= (session._backgroundAppliedSeq || 0)) return false;
    let work;
    try { work = hasWork(session, table); } catch { return false; }
    session._backgroundAppliedSeq = ticket.seq;
    setBackground(session, work ? now() + leaseMs : null);
    return true;
  }

  // Scan one session after `delayMs` (0: now). Nothing when journal
  // publishing is off or the session is not idle; coalesced with a scan
  // already in flight for the same generation.
  function schedule(session, delayMs = 0) {
    if (!enabled() || !backgroundScanEligible(session)) return false;
    const gen = session.statusGeneration || 0;
    if (session._backgroundScan && session._backgroundScan.gen === gen) return false;
    const token = { gen, timer: null };
    session._backgroundScan = token;
    const run = () => {
      token.timer = null;
      const ticket = begin(session);
      let read;
      try { read = Promise.resolve(readTable()); } catch (e) { read = Promise.reject(e); }
      read
        .then((table) => {
          if (session._backgroundScan === token) session._backgroundScan = null;
          apply(session, ticket, table);
        }, () => {
          if (session._backgroundScan === token) session._backgroundScan = null;
        });
    };
    if (delayMs > 0) {
      token.timer = setTimer(run, delayMs);
      token.timer?.unref?.();
    } else {
      run();
    }
    return true;
  }

  return { schedule, begin, apply };
}
