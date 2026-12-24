import { messageModel } from './message-model.js';
// Codex CLI review/execute runs are surfaced as child conversations of the
// Claude session that launched their wrapper. This tracker owns only the
// child-conversation lifecycle; discovery and event decoding live in the
// watcher/formatter modules.

export const CHILD_CONVO_INFIX = ':codex:';
export const CHILD_STATE_RUNNING = 'running';
export const CHILD_STATE_FINISHED = 'done';
export const CHILD_STATE_TERMINAL_PENDING = 'terminal-pending';
export const CODEX_RUN_ID_MAX_LENGTH = 32;
export const DEFAULT_MAX_CODEX_CHILDREN_PER_SESSION = 64;
export const DEFAULT_MAX_RETAINED_FINAL_ANSWER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_RETAINED_FINAL_ANSWER_TOTAL_BYTES = 16 * 1024 * 1024;

const CHILD_LIMIT_NOTE = '⚙ codex live-view child limit reached — additional reviews are not shown';

const SESSION_OUTCOMES = new Set(['completed', 'interrupted', 'failed']);

// Repair terminal outcomes that an older journal server may have ignored
// during a journal-before-bridge deploy skew. Each session is contained by
// the same watcher-isolation boundary as its other Codex entry points, so one
// malformed tracker cannot abort replay for sibling sessions.
export function journalReemitCodexOutcomes({ sessions, publisher } = {}) {
  if (!sessions || !publisher) return;
  for (const session of sessions.values()) {
    const tracker = session?.codexConvos;
    const isolation = session?.codexWatcherIsolation;
    if (!tracker || !isolation) continue;
    isolation.guardRepair('reconnect-repair', () => {
      for (const [runId, finalPayload] of tracker.pendingFinalAnswers?.() ?? []) {
        const childId = tracker.convoIdFor(runId);
        if (!childId || typeof publisher.publishTextBestEffort !== 'function') continue;
        publisher.publishTextBestEffort(childId, finalPayload, {
          idemKey: `${runId}:final`,
          onDelivered: () => tracker.markFinalAnswerDelivered?.(runId),
        });
      }
      for (const [runId, sessionOutcome] of tracker.terminalChildren()) {
        const childId = tracker.convoIdFor(runId);
        if (!childId) continue;
        // The parent rides every child upsert: if the earlier frames were lost, this repair
        // creates the row, and the journal records a parent only at creation.
        publisher.upsertConvoBestEffort(childId, {
          parentConvoId: parentOfChildConvoId(childId),
          agentKind: 'codex',
          sessionState: CHILD_STATE_FINISHED,
          sessionOutcome,
        });
      }
      if (typeof publisher.publishTextBestEffort === 'function') {
        // F7: replay a pending cap note (from the tracker) and a pending breaker
        // note (from the watcher isolation) on reconnect. Stable idem keys make
        // this at-least-once + idempotent; the latch closes only when the
        // best-effort delivery is acknowledged (onDelivered).
        const capNote = tracker.pendingCapNote?.();
        if (capNote) {
          publisher.publishTextBestEffort(capNote.parentConvoId, capNote.payload, {
            idemKey: capNote.idemKey,
            onDelivered: () => tracker.markCapNoteDelivered?.(),
          });
        }
        const breakerNote = isolation.pendingBreakerNote?.();
        if (breakerNote) {
          publisher.publishTextBestEffort(breakerNote.parentConvoId, breakerNote.payload, {
            idemKey: breakerNote.idemKey,
            onDelivered: () => isolation.markBreakerNoteDelivered?.(),
          });
        }
      }
    });
  }
}

// Wrapper-owned identity: <epoch_ms>-<pid>-<4hex>. Keep this strict because
// runId becomes part of a durable conversation id and the sink directory is
// inherited by every child process.
const CODEX_RUN_ID_RE = /^\d{13}-[1-9]\d{0,9}-[0-9a-f]{4}$/;

export function isValidCodexRunId(runId) {
  return typeof runId === 'string' &&
    runId.length <= CODEX_RUN_ID_MAX_LENGTH &&
    CODEX_RUN_ID_RE.test(runId);
}

export function childConvoId(parentConvoId, runId) {
  return `${parentConvoId}${CHILD_CONVO_INFIX}${runId}`;
}

/** The parent conversation a child id was built from (childConvoId's first part). */
export function parentOfChildConvoId(convoId) {
  const at = convoId.lastIndexOf(CHILD_CONVO_INFIX);
  return at > 0 ? convoId.slice(0, at) : undefined;
}

export function createCodexConvoTracker({
  sessionId,
  publisher,
  getParentConvoId,
  log = console,
  maxChildren = DEFAULT_MAX_CODEX_CHILDREN_PER_SESSION,
  maxHistoricalChildren = maxChildren,
  maxRetainedFinalAnswerBytes = DEFAULT_MAX_RETAINED_FINAL_ANSWER_BYTES,
  maxRetainedFinalAnswerTotalBytes = DEFAULT_MAX_RETAINED_FINAL_ANSWER_TOTAL_BYTES,
  redact,
} = {}) {
  const children = new Map();
  const childLimit = Number.isInteger(maxChildren) && maxChildren >= 0
    ? maxChildren
    : DEFAULT_MAX_CODEX_CHILDREN_PER_SESSION;
  const historicalChildLimit = Number.isInteger(maxHistoricalChildren) && maxHistoricalChildren >= 0
    ? maxHistoricalChildren
    : DEFAULT_MAX_CODEX_CHILDREN_PER_SESSION;
  let historicalChildren = 0;
  let childLimitNoted = false;
  let childLimitNotePending = false;
  const retainedAnswerLimit = Number.isInteger(maxRetainedFinalAnswerBytes) &&
    maxRetainedFinalAnswerBytes >= 0
    ? maxRetainedFinalAnswerBytes
    : DEFAULT_MAX_RETAINED_FINAL_ANSWER_BYTES;
  const retainedAnswerTotalLimit = Number.isInteger(maxRetainedFinalAnswerTotalBytes) &&
    maxRetainedFinalAnswerTotalBytes >= 0
    ? maxRetainedFinalAnswerTotalBytes
    : DEFAULT_MAX_RETAINED_FINAL_ANSWER_TOTAL_BYTES;
  let retainedAnswerBytes = 0;

  function warn(message) {
    try { log.warn(message); } catch { /* logging must never throw */ }
  }

  function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function capNoteIdemKey(parentConvoId) {
    return `${sessionId ?? parentConvoId}:childcap`;
  }

  function markCapNoteDelivered() {
    childLimitNoted = true;
    childLimitNotePending = false;
  }

  function postChildLimitNote() {
    if (childLimitNoted || !childLimitNotePending) return true;
    const parentConvoId = getParentConvoId?.();
    if (!parentConvoId) return false;
    const payload = { body: CHILD_LIMIT_NOTE, from: 'assistant' };
    const idemKey = capNoteIdemKey(parentConvoId);
    // F7: publish through the best-effort (pendingRepairs-backed) path so an
    // overflow RETAINS the note instead of dropping it, and reconnect replays
    // it (journalReemitCodexOutcomes). Latch 'noted' ONLY on actual socket
    // delivery (onDelivered) — an evicted/queued note stays pending so it is
    // replayed. At-least-once + idempotent via the stable idem key; NOT
    // exactly-once (the socket-accepted-but-server-uncommitted window is the
    // deferred F4 residual, shared with the final-answer path).
    if (typeof publisher.publishTextBestEffort === 'function') {
      publisher.publishTextBestEffort(parentConvoId, payload, {
        idemKey,
        onDelivered: markCapNoteDelivered,
      });
      return true;
    }
    // Legacy publishers without a best-effort path keep the prior
    // latch-on-enqueue behaviour.
    const enqueued = publisher.publishText(parentConvoId, payload, { idemKey });
    if (enqueued !== true) return false;
    markCapNoteDelivered();
    return true;
  }

  function ensureChild(meta) {
    const runId = meta?.runId;
    if (!isValidCodexRunId(runId)) {
      warn('[codex-convos] invalid runId; skipping child');
      return false;
    }

    const existing = children.get(runId);
    if (existing) return existing;

    const parentConvoId = getParentConvoId?.();
    if (!parentConvoId) {
      warn(`[codex-convos] no parent convo id yet; skipping child for ${runId}`);
      return null;
    }

    if (children.size >= childLimit) {
      childLimitNotePending = !childLimitNoted;
      postChildLimitNote();
      return false;
    }

    let title;
    if (typeof meta?.label === 'string' && typeof redact === 'function') {
      try { title = redact(meta.label); }
      catch (error) {
        warn(`[codex-convos] title redaction failed (${error instanceof Error ? error.name : typeof error})`);
      }
    }
    const child = {
      runId,
      parentConvoId,
      convoId: childConvoId(parentConvoId, runId),
      state: CHILD_STATE_RUNNING,
      terminal: false,
    };
    if (typeof title === 'string') child.title = title;
    const opts = {
      agentKind: 'codex',
      sessionState: CHILD_STATE_RUNNING,
      parentConvoId,
    };
    if (typeof title === 'string') opts.title = title;
    if (publisher.upsertConvo(child.convoId, opts) !== true) return null;
    children.set(runId, child);
    return child;
  }

  function terminalize(runId, outcome) {
    if (!SESSION_OUTCOMES.has(outcome)) {
      warn(`[codex-convos] invalid terminal outcome; skipping child terminalization for ${runId}`);
      return false;
    }
    const child = children.get(runId);
    if (!child || child.terminal) return false;
    const terminalOutcome = child.pendingOutcome ?? outcome;
    child.pendingOutcome = terminalOutcome;
    child.state = CHILD_STATE_TERMINAL_PENDING;
    const enqueued = publisher.upsertConvo(child.convoId, {
      parentConvoId: child.parentConvoId,
      agentKind: 'codex',
      sessionState: CHILD_STATE_FINISHED,
      sessionOutcome: terminalOutcome,
    });
    // A rejected enqueue leaves this child pending for an in-session retry.
    // Once enqueue succeeds there is no
    // server ack, so the reconnect terminalChildren() re-emission repairs a
    // post-enqueue drop/rejection; the server's set-once COALESCE makes that retry idempotent.
    if (enqueued !== true) return false;
    child.terminal = true;
    child.state = CHILD_STATE_FINISHED;
    child.outcome = terminalOutcome;
    delete child.pendingOutcome;
    return true;
  }

  function terminalizeByRunId(runId, outcome) {
    if (!isValidCodexRunId(runId) || !SESSION_OUTCOMES.has(outcome)) return false;
    const existing = children.get(runId);
    if (existing) return existing.terminal || terminalize(runId, outcome);

    if (historicalChildren >= historicalChildLimit) {
      childLimitNotePending = !childLimitNoted;
      postChildLimitNote();
      // The historical row is intentionally dropped. Report it as handled so
      // restart reconciliation does not retry an over-budget run forever.
      return true;
    }

    const parentConvoId = getParentConvoId?.();
    if (!parentConvoId) return null;
    const enqueued = publisher.upsertConvo(childConvoId(parentConvoId, runId), {
      parentConvoId,
      agentKind: 'codex',
      sessionState: CHILD_STATE_FINISHED,
      sessionOutcome: outcome,
    });
    // Reconciliation deliberately does not retain this historical run in the
    // live-child Map. The journal's terminal-field COALESCE makes this upsert
    // idempotent and preserves an already-terminal outcome.
    if (enqueued !== true) return null;
    historicalChildren += 1;
    return true;
  }

  function retainFinalAnswer(runId, payload) {
    const child = children.get(runId);
    if (!child || typeof payload?.body !== 'string') return false;
    if (child.pendingFinalAnswer) {
      retainedAnswerBytes -= child.pendingFinalAnswerBytes ?? 0;
      delete child.pendingFinalAnswer;
      delete child.pendingFinalAnswerBytes;
    }
    const payloadBytes = Buffer.byteLength(payload.body, 'utf8');
    if (payloadBytes > retainedAnswerLimit ||
        retainedAnswerBytes + payloadBytes > retainedAnswerTotalLimit) {
      return false;
    }
    child.pendingFinalAnswer = {
      body: payload.body,
      ...(typeof payload.from === 'string' ? { from: payload.from } : {}),
      ...messageModel(payload.model, payload.effort),
    };
    child.pendingFinalAnswerBytes = payloadBytes;
    retainedAnswerBytes += payloadBytes;
    return true;
  }

  function markFinalAnswerDelivered(runId) {
    const child = children.get(runId);
    if (!child?.pendingFinalAnswer) return false;
    retainedAnswerBytes -= child.pendingFinalAnswerBytes ?? 0;
    delete child.pendingFinalAnswer;
    delete child.pendingFinalAnswerBytes;
    return true;
  }

  function interruptAll() {
    const terminalized = [];
    for (const [runId, child] of children) {
      const outcome = child.pendingOutcome ?? 'interrupted';
      try {
        if (terminalize(runId, 'interrupted')) terminalized.push({ runId, outcome });
      } catch (error) {
        warn(`[codex-convos] terminalize failed: ${errorMessage(error)}`);
      }
    }
    return terminalized;
  }

  return {
    // null means the handoff may succeed on a later poll (for example, the
    // parent id or publisher is temporarily unavailable); false is a
    // permanent rejection that the filesystem watcher must not retry.
    ensureChild(meta) {
      try { return ensureChild(meta); }
      catch (error) {
        warn(`[codex-convos] ensureChild failed: ${errorMessage(error)}`);
        return null;
      }
    },

    terminalize(runId, outcome) {
      try { return terminalize(runId, outcome); }
      catch (error) {
        warn(`[codex-convos] terminalize failed: ${errorMessage(error)}`);
        return false;
      }
    },

    terminalizeByRunId(runId, outcome) {
      try { return terminalizeByRunId(runId, outcome); }
      catch (error) {
        warn(`[codex-convos] direct terminalize failed: ${errorMessage(error)}`);
        return null;
      }
    },

    interruptAll() {
      return interruptAll();
    },

    hasPendingCapNote() {
      return childLimitNotePending && !childLimitNoted;
    },

    // F7: the pending cap-note payload for reconnect replay (null when none is
    // pending or no parent convo id is available yet).
    pendingCapNote() {
      if (!(childLimitNotePending && !childLimitNoted)) return null;
      const parentConvoId = getParentConvoId?.();
      if (!parentConvoId) return null;
      return {
        parentConvoId,
        payload: { body: CHILD_LIMIT_NOTE, from: 'assistant' },
        idemKey: capNoteIdemKey(parentConvoId),
      };
    },

    markCapNoteDelivered() {
      markCapNoteDelivered();
    },

    retryPendingCapNote() {
      try { return postChildLimitNote(); }
      catch (error) {
        warn(`[codex-convos] child-limit note failed: ${errorMessage(error)}`);
        return false;
      }
    },

    convoIdFor(runId) {
      return children.get(runId)?.convoId ?? null;
    },

    childFor(runId) {
      const child = children.get(runId);
      return child ? { ...child } : null;
    },

    retainFinalAnswer(runId, payload) {
      try { return retainFinalAnswer(runId, payload); }
      catch (error) {
        warn(`[codex-convos] final-answer retention failed: ${errorMessage(error)}`);
        return false;
      }
    },

    markFinalAnswerDelivered(runId) {
      return markFinalAnswerDelivered(runId);
    },

    pendingFinalAnswer(runId) {
      const payload = children.get(runId)?.pendingFinalAnswer;
      return payload ? { ...payload } : null;
    },

    pendingFinalAnswers() {
      const pending = new Map();
      for (const [runId, child] of children) {
        if (child.pendingFinalAnswer) pending.set(runId, { ...child.pendingFinalAnswer });
      }
      return pending;
    },

    retainedFinalAnswerBytes() {
      return retainedAnswerBytes;
    },

    terminalChildren() {
      const terminal = new Map();
      for (const [runId, child] of children) {
        if (child.terminal) terminal.set(runId, child.outcome);
      }
      return terminal;
    },

    hasChild(runId) {
      return children.has(runId);
    },
  };
}
