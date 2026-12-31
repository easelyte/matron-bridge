// Session-state latch for the journal mirror (index.js journalSessionState).
//
// A conversation's session_state ('running' | 'waiting' | 'done') is mirrored
// to the journal as a convo_upsert on every transition, and only on a real
// transition: busy/prompt/turn-end seams fire far more often than the state
// flips, so the last state offered to the publisher is latched on
// session._journalState and an identical offer is suppressed.
//
// The latch used to mean "sent". It actually means "handed to the publisher's
// bounded queue", and during a journal outage that queue overflows and drops
// its oldest frames. A dropped session_state frame left the latch claiming the
// state was out, so the next identical publish was suppressed too, the server
// row stayed at whatever it last heard (`running`), and every client showed a
// permanent "Thinking" for that conversation.
//
// Fix, and the whole of this module: each offer carries the publisher's
// per-frame onEvicted hook. When the publisher evicts a session_state frame,
// the hook releases the latch (only if it still holds that exact state — a
// newer state offered since has its own frame in the queue) and remembers the
// convo as pending. The publisher's send-capacity hook then re-offers ONE
// pending convo per tick (headroom is guaranteed for one frame, and a
// re-offer that overflowed would only evict something else): the live
// session's current state, or `done` straight to the publisher when the
// session is gone, so the row cannot stay `running`. No sweeps, no disk, no
// steady-state traffic — the only new frames are re-offers after an actual
// eviction.
//
// Background work: a turn can end while work it started keeps going (a
// background subagent, a background Bash command). The session is then
// 'waiting' with a lease, `background_until` (epoch ms), on the same frame:
// the apps show it as still working until then, and the bridge renews the
// lease while the work lasts. A lease nobody renews (the bridge crashed, the
// box went away) simply runs out. The journal keeps it only on a 'waiting'
// frame that carries it, so every other state frame clears it. The latch
// holds the state with its lease: a renewal (a new `until`) and a clear are
// both real changes and go out.
//
// Frames can be `silent` (the journal's silent marker: no push, no desktop
// alert): lease changes are bookkeeping, and the end of a turn nobody asked
// for (the harness started it) is not news either. Silence is not latched;
// an evicted frame is re-offered with it.
//
// Dependencies (all injected so the logic is testable without index.js):
//   publish(session, state, options, { backgroundUntil, silent })
//                                               — index.js journalUpsertConvo
//   upsertConvoDirect(convoId, state, options, { silent })
//                                               — publisher.upsertConvo, for a
//                                                  session that does not exist
//   resolveSession(convoId) -> session | null    — live session for a convo id
//   warn(msg)
const LEASE_SEP = '@';

const validUntil = (until) => Number.isSafeInteger(until) && until > 0;

// The latched value: the state, with the lease's end when background work
// rides on it. Only 'waiting' can carry one (a running turn is already shown
// as working; a finished session has none).
export function latchKey(state, backgroundUntil = null) {
  return state === 'waiting' && validUntil(backgroundUntil) ? `${state}${LEASE_SEP}${backgroundUntil}` : state;
}

function parseKey(key) {
  if (typeof key !== 'string') return null;
  const at = key.indexOf(LEASE_SEP);
  if (at === -1) return { state: key, backgroundUntil: null, background: false };
  const until = Number(key.slice(at + 1));
  return { state: key.slice(0, at), backgroundUntil: until, background: true };
}

export function createSessionStateLatch({ publish, upsertConvoDirect, resolveSession, warn = () => {} }) {
  // convoId -> {key, silent} of the frame that was evicted and not yet re-offered.
  const pending = new Map();

  function onEvicted(frame) {
    const convoId = frame?.convo_id;
    const state = frame?.session_state;
    if (!convoId || state === undefined) return;
    const key = latchKey(state, frame.background_until);
    // Release on the LIVE object: index.js restarts copy _journalState onto a
    // replacement session under the same convo id, so the object that offered
    // the frame may no longer be the one that matters.
    const live = resolveSession(convoId);
    if (live && live._journalState === key) live._journalState = undefined;
    pending.set(convoId, { key, silent: frame.silent === true });
  }

  // Offer a state for a session: suppressed when it matches the latched
  // state (and lease), otherwise latched and published with the eviction hook
  // attached. `backgroundUntil` is the background-work lease ('waiting' only;
  // ignored for any other state); `silent` marks the frame as bookkeeping.
  // Returns whether a publish was issued.
  function offer(session, state, { backgroundUntil = null, silent = false } = {}) {
    const key = latchKey(state, backgroundUntil);
    if (!session || session._journalState === key) return false;
    session._journalState = key;
    try {
      publish(session, state, { onEvicted }, { backgroundUntil: key === state ? null : backgroundUntil, silent: silent === true });
    } catch (e) {
      warn(`[journal-session-state] publish failed: ${e?.message ?? String(e)}`);
    }
    return true;
  }

  // Background work seen (a lease to `until`), or gone (null), while no turn
  // runs: re-offer 'waiting' with it, silently. Only when the session's
  // latched state is 'waiting': a running turn already shows as working, and
  // a session that is done, or has not published a state yet, has nothing to
  // qualify. Returns whether a publish was issued.
  function setBackground(session, until) {
    if (!session || parseKey(session._journalState)?.state !== 'waiting') return false;
    return offer(session, 'waiting', { backgroundUntil: validUntil(until) ? until : null, silent: true });
  }

  // A turn that died with the previous bridge process, in a chat that waits
  // for the user now: the row still says 'running', and no turn end will ever
  // correct it. Silent, because no turn finished. A session that is back and
  // works, or has said how it is, keeps its own state. Returns whether a
  // publish was issued.
  function settle(convoId) {
    const live = resolveSession(convoId);
    if (live?.alive) return !live.busy && live._journalState === undefined && offer(live, 'waiting', { silent: true });
    try { upsertConvoDirect(convoId, 'waiting', { onEvicted }, { silent: true }); }
    catch (e) { warn(`[journal-session-state] direct upsert failed: ${e?.message ?? String(e)}`); return false; }
    return true;
  }

  // The latched {state, backgroundUntil, background}, or null before the
  // first offer.
  function latched(session) {
    return parseKey(session?._journalState);
  }

  // Called from the publisher's onSendCapacity hook (a send confirmed, queue
  // below its limit). Re-offers at most one pending convo; returns whether it
  // did. The rest wait for the next confirmation, which is guaranteed to come
  // while the queue still holds frames.
  function onCapacity() {
    for (const [convoId, evicted] of pending) {
      pending.delete(convoId);
      const live = resolveSession(convoId);
      if (live) {
        // A newer state offered after the release has its own frame queued
        // (or evicted, which re-armed pending itself): nothing to repeat.
        if (live._journalState !== undefined) continue;
        warn(`[journal-session-state] re-offering session_state=${evicted.key} for ${convoId} after queue eviction`);
        const { state, backgroundUntil } = parseKey(evicted.key);
        offer(live, state, { backgroundUntil, silent: evicted.silent });
      } else {
        warn(`[journal-session-state] session for ${convoId} is gone; re-offering session_state=done after queue eviction`);
        try { upsertConvoDirect(convoId, 'done', { onEvicted }, { silent: evicted.silent }); }
        catch (e) { warn(`[journal-session-state] direct upsert failed: ${e?.message ?? String(e)}`); }
      }
      return true;
    }
    return false;
  }

  return { offer, setBackground, settle, latched, onCapacity, pendingCount: () => pending.size };
}
