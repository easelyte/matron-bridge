// Busy-queue handling: the send/interrupt/!interrupt (flush the queue now)
// and cancel (pop the last queued message) magic words, the "📨 Queued"
// notification card for user-typed text only, and the queue-release taps on it.
//
// Injection style follows lib/command-dispatch.js: classification is a pure
// shared predicate (classifyBusyMagicWord there), and everything index.js-
// bound rides in as injected seams — formatQueueSummary and flushQueue are
// the shared queue primitives every caller must go through (one merged send
// + origin-aware mirroring, lib/queue-flush.js; never a second flush path).
// session.queuedMessages and session.queueNotifications move in lockstep on
// every path: a dangling notification entry makes later cancels (typed, or
// a positional cancel through the local API) splice against the WRONG
// message.

import { randomUUID } from 'node:crypto';
import { classifyBusyMagicWord } from './command-dispatch.js';
import { batchDeferralReason, compactBatchSize } from './compact-priority.js';
import { isBridgeOrigin, runQueuedCleanup } from './queue-flush.js';
import { queueFlushNotice } from './queue-flush-notice.js';
import { createClaudePublishGuard } from './claude-publish.js';
import { noticeMeta } from './system-notice.js';
import { DEFAULT_EDIT_HOLD_MS, holdEntry, releaseEntry } from './queue-edit-hold.js';

const { text: redactNoticeText } = createClaudePublishGuard();

// Bridge-made turns (reminders, carry-ons, secret notices) sit in the queue
// with no card, so every user-facing command and count works on the entries a
// person made and never touches the hidden ones.
export function countUserQueued(session) {
  return (session?.queuedMessages || []).filter(blocks => !isBridgeOrigin(blocks)).length;
}

function lastUserQueuedIndex(queue) {
  for (let i = queue.length - 1; i >= 0; i--) if (!isBridgeOrigin(queue[i])) return i;
  return -1;
}

// Split the pending queue into the batch this flush sends and the entries it
// holds back, with queueNotifications sliced identically so the two arrays
// stay index-aligned. Normally the batch IS the whole queue; a leading
// /compact is pulled out alone (see lib/compact-priority.js), which is the
// only case that produces a non-empty `deferred`.
function splitFlushBatch(session) {
  const queue = session.queuedMessages || [];
  const notifications = session.queueNotifications || [];
  // Empty queue, leftover notifications: those tiles are stale and the
  // caller's success path clears them. Counting them as "flushed" keeps that
  // cleanup working — treating them as deferred would strand them forever.
  if (queue.length === 0) {
    return { queued: [], deferred: [], flushedNotifications: notifications, deferredNotifications: [] };
  }
  const batchSize = compactBatchSize(queue);
  return {
    queued: queue.slice(0, batchSize),
    deferred: queue.slice(batchSize),
    flushedNotifications: notifications.slice(0, batchSize),
    deferredNotifications: notifications.slice(batchSize),
  };
}

function restoreQueueNotifications(session, flushedNotifications) {
  session.queueNotifications = [
    ...flushedNotifications,
    ...(session.queueNotifications || []),
  ];
}

// flushQueue returns a falsy result for two situations that must NOT be
// handled the same way, and its return value alone does not tell them apart:
//   retained — the session is alive but refused this flush, or Codex is busy
//              ('deferred'). restoreQueuedBatch re-prepends the batch, so its
//              notifications have to come back too or the two arrays
//              desynchronise (PR #104) and later positional reads land on the
//              wrong message.
//   dropped  — the session is dead / auto-stopped. flushQueue DROPS the batch
//              and tells the user it could not be delivered; restoring the
//              notification would leave a tile with no queue entry behind it.
// The observable difference is whether the blocks are sitting back at the front
// of the queue, which is exactly what restoreQueuedBatch does and nothing else
// does. Identity, not equality: these are the very arrays we handed over.
function queueBatchWasRestored(session, blocks) {
  const pending = session.queuedMessages;
  return Array.isArray(pending) && pending[0] === blocks;
}

// Remove one queued message and its notification at a known position, in
// lockstep (PR #104). Unlike cancelQueuedItem this commits no durable release:
// the callers that use it are dispatching the message, and a dispatch's `send`
// release is only true once flushQueue has accepted it.
function detachQueuedAt(session, index) {
  const queue = session.queuedMessages;
  const notifs = session.queueNotifications || [];
  const [blocks] = queue.splice(index, 1);
  const notification = index < notifs.length ? notifs.splice(index, 1)[0] : null;
  if (queue.length === 0) session.queuedMessages = null;
  return { blocks, notification };
}

// Undo a refused / deferred dispatch of ONE detached queue entry, putting both
// halves back exactly where they came from.
//
// flushQueue's restoreQueuedBatch PREPENDS the batch it was handed. For every
// other caller that is not a reorder at all: their batch is always a queue
// PREFIX, so the front IS where it belongs. A single entry lifted from an
// arbitrary index is the exception — prepending moves it, and the move is most
// damaging to the one entry whose position is load-bearing. A jumping /compact
// always sits at index 0 and compactBatchSize isolates it ONLY there
// (lib/compact-priority.js); displace it and the next flush merges the whole
// queue into one message with "/compact" mid-body, so compaction never runs and
// the text around it is read as compaction instructions. This is not a rare
// path: every send_one tap on a busy Codex session comes back 'deferred'.
//
// No-op when flushQueue DROPPED the batch (dead session) — there is nothing to
// put back, and re-inserting the tile would leave it with no queue entry.
function restoreDetachedQueueItem(session, { index, blocks, notification }) {
  if (!queueBatchWasRestored(session, blocks)) return;
  session.queuedMessages.splice(0, 1);
  session.queuedMessages.splice(index, 0, blocks);
  if (!notification) return;
  if (!Array.isArray(session.queueNotifications)) session.queueNotifications = [];
  session.queueNotifications.splice(index, 0, notification);
}

function stripFlushedQueueNotifications(session, flushedNotifications, stripLinks) {
  if (!stripLinks) {
    restoreQueueNotifications(session, flushedNotifications);
    return;
  }
  const laterNotifications = session.queueNotifications || [];
  session.queueNotifications = flushedNotifications;
  stripLinks(session);
  session.queueNotifications = [
    ...(session.queueNotifications || []),
    ...laterNotifications,
  ];
}

// The magic-word bodies:
//   'send'  : snapshot + detach the queue first (a concurrently-arriving
//             message must not land in the flushed batch), announce the
//             flush, THEN flushQueue(session, queued) — one merged send.
//             Notification links are stripped only after accepted dispatch,
//             so a failed/deferred batch stays actionable. Empty queue:
//             "⚡ No queued messages to send."
//   'cancel': splice the LAST user-made queued message (bridge-made entries
//             are skipped) AND its notification — the two
//             arrays must shrink in lockstep, or a later indexed cancel
//             removes the wrong message. Reply with the remaining count.
export async function handleBusyQueueMagicWord(session, action, {
  sendReply,
  formatQueueSummary,
  flushQueue,
  stripQueueNotificationLinks = null,
  queueRelease = null,
  convoId = null,
  emitRelease = null,
} = {}) {
  if (action === 'send') {
    // "Send now" still can't merge a /compact with other text — the merge is
    // what corrupts it, whatever triggered the flush — so the batch split
    // applies here exactly as it does at turn end.
    const { queued, deferred, flushedNotifications, deferredNotifications } = splitFlushBatch(session);
    const releaseSnapshot = typeof queueRelease?.listLive === 'function'
      ? {
          convoId,
          entries: queueRelease.listLive(convoId),
        }
      : null;
    session.queuedMessages = deferred.length ? deferred : null;
    session.queueNotifications = deferredNotifications;
    if (queued.length > 0) {
      const notice = queueFlushNotice('sendNow', {
        queued: queued.length,
        deferred: deferred.length,
        deferredBy: batchDeferralReason(queued),
        summary: formatQueueSummary(queued),
      });
      await sendReply(notice.plain, { queueEvent: 'sending', queueCount: queued.length + deferred.length });
      const sent = releaseSnapshot
        ? flushQueue(session, queued, releaseSnapshot)
        : flushQueue(session, queued);
      if (sent === true) {
        stripFlushedQueueNotifications(
          session,
          flushedNotifications,
          stripQueueNotificationLinks,
        );
      } else {
        restoreQueueNotifications(session, flushedNotifications);
      }
    } else if (deferred.length > 0) {
      // Nothing went because the next message is held for editing
      // (lib/queue-edit-hold.js): every notification is still live.
      restoreQueueNotifications(session, flushedNotifications);
      await sendReply(QUEUE_EDIT_HELD_REPLY);
    } else {
      stripFlushedQueueNotifications(
        session,
        flushedNotifications,
        stripQueueNotificationLinks,
      );
      await sendReply('⚡ No queued messages to send.');
    }
    return;
  }

  // action === 'cancel'
  const queue = session.queuedMessages || [];
  const notifs = session.queueNotifications || [];
  const index = lastUserQueuedIndex(queue);
  if (index < 0) {
    await sendReply('No queued messages to cancel.');
    return;
  }
  // Peek (don't splice yet) so a durable write-ahead can precede the destructive
  // splice for a tracked queued_release card (spec §3, fail-closed).
  const notification = index < notifs.length ? notifs[index] : null;
  const itemId = notification?.id;
  // Looked up across the whole queue, not through listLive: that seam lists
  // only the next flush batch (scopedQueueRelease), and the last message is
  // outside it whenever a /compact has jumped the queue or an earlier message
  // is held for editing. Its card would then never be retired.
  let liveCard = null;
  if (itemId && typeof queueRelease?.findLive === 'function') {
    liveCard = queueRelease.findLive(convoId, itemId);
  } else if (itemId && typeof queueRelease?.listLive === 'function') {
    const liveEntries = queueRelease.listLive(convoId);
    liveCard = Array.isArray(liveEntries)
      ? liveEntries.find(entry => entry.itemId === itemId)
      : null;
  }

  // Splice both arrays in lockstep (PR #104): queue[index] unconditionally,
  // notifs[index] when present.
  const doSplice = () => {
    const [removed] = queue.splice(index, 1);
    runQueuedCleanup(removed); // unlink a saved-media file this cancelled entry wrote to disk
    releaseEntry(removed); // a cancelled message is no longer being edited
    if (index < notifs.length) notifs.splice(index, 1);
  };

  const tracked = liveCard
    && typeof queueRelease?.dropItem === 'function'
    && typeof emitRelease === 'function';

  if (tracked) {
    // Write-ahead → splice → publish (durable). A disk-fault fail-closes: the
    // splice never runs, the message stays queued, and we tell the user it did
    // NOT cancel so they can retap.
    const released = emitRelease(convoId, {
      promptId: liveCard.promptId,
      action: 'cancel',
      releasedIds: [itemId],
    }, { mutate: doSplice });
    if (released === false) {
      await sendReply("Couldn't cancel the queued message right now — please try again.", { failed: true });
      return;
    }
    queueRelease.dropItem(convoId, itemId);
  } else {
    // Untracked / legacy path — no durable card to reconcile; splice as before.
    doSplice();
  }

  const remaining = countUserQueued(session);
  if (queue.length === 0) {
    session.queuedMessages = null;
  }
  await sendReply(remaining === 0
    ? 'Cancelled queued message (queue empty).'
    : `Cancelled queued message (${remaining} remaining).`);
}

// The release seam the flush paths are handed: the registry narrowed to the
// cards of one flush batch (`itemIds`). listLive must stay narrowed, because a
// flush retires every card it lists and the messages behind the batch are
// still queued. findLive looks one card up in the whole registry, for a
// caller that removes a single message wherever it sits in the queue.
export function scopedQueueRelease(registry, itemIds) {
  return {
    listLive: (convoId) => registry.listLive(convoId)
      .filter(entry => itemIds.has(entry.itemId)),
    findLive: (convoId, itemId) => registry.listLive(convoId)
      .find(entry => entry.itemId === itemId) ?? null,
    dropItem: (convoId, itemId) => {
      registry.dropItem(convoId, itemId);
    },
  };
}

// Classify-and-handle gate, dispatchJournalRescueKeystroke-style: returns
// true if `text` was a busy-queue magic word and has been fully handled,
// false otherwise (not busy, or not magic) — in which case NOTHING was
// touched and the caller queues/routes the text as it always did. The
// not-busy check lives HERE (not just at the call sites) so "these words are
// only magic while busy" is a tested property of the shared module rather
// than a convention each transport re-implements.
export async function dispatchBusyQueueMagicWord(text, session, deps) {
  if (!session || !session.busy) return false;
  const action = classifyBusyMagicWord(text);
  if (!action) return false;
  await handleBusyQueueMagicWord(session, action, deps);
  return true;
}

// `{ item: { item_id, comment_id? } }` for a well-formed tracker source,
// otherwise nothing — a malformed source must not put half an id on the card.
function itemSourceField(source) {
  if (!source || typeof source.item_id !== 'string' || !source.item_id) return {};
  const item = { item_id: source.item_id };
  if (typeof source.comment_id === 'string' && source.comment_id) item.comment_id = source.comment_id;
  return { item };
}

// The "📨 Queued (N): preview" notification for a message just pushed onto
// session.queuedMessages.
//
// With the queueRelease registry and a convoId, the notification is a
// queued_release card published through session.sendButtonMessage (index.js
// sendButtonMessage). Otherwise it is plain sendReply text, pushed onto
// session.queueNotifications only when a message id came back, so the two
// arrays stay aligned.
export const QUEUE_EDIT_HELD_REPLY = '✎ The next queued message is being edited. It goes once the edit is saved or cancelled.';

export async function notifyQueuedMessage(session, preview, {
  sendReply,
  queueRelease = null,
  convoId = null,
  fullText = preview,
  compactJump = false,
  bridgeOrigin = false,
  // Can this session dispatch ONE queued message on its own? Codex cannot: a
  // live `codex exec` won't take a forced follow-up, so flushQueue interrupts
  // the turn and returns 'deferred', and the turn-end flush that follows sends
  // the WHOLE queue — the button would silently mean "send all". Better not to
  // offer it than to offer it and quietly do something else. Injected by the
  // call site, which has session.agent in hand, so this module stays ignorant
  // of which agents exist.
  //
  // Defaults to FALSE — opt in, not opt out. The two failure directions are not
  // symmetric: a call site that forgets the flag under a `true` default offers
  // a button that lies to Codex users (taps it, whole queue goes out) and
  // nothing anywhere says so, whereas under a `false` default it merely
  // withholds the button — a visible, benign regression somebody reports. The
  // source-inspection pin below is a second line of defence, not the first: it
  // has to match the call's SHAPE, so a new call site written with differently
  // named arguments slips past it silently.
  allowSendOne = false,
  // The tracker reply this queued turn carries, `{ item_id, comment_id? }`, or
  // null (spec 2026-10-01, item thread queued replies). Rides on the card's
  // payload as `item`, so an app showing that item's thread can mark the
  // reply as queued — not sent — and offer this card's own Send now there.
  source = null,
  // How this card's message can be edited before it is delivered, or null
  // for not at all. 'replace': the bridge takes the edited text in place
  // (edit_save) — a plain text message the user typed in the conversation.
  // 'resend': the message is a tracker reply whose journal comment is the
  // record, so the app holds it (edit), then cancels it and posts the edited
  // reply as a new comment. Either way the card offers the hold.
  editMode = null,
  editHoldMs = DEFAULT_EDIT_HOLD_MS,
  // The replacement card for a message whose edit was just saved: it takes
  // the old card's slot (index `insertAt`) instead of joining the end, so the
  // two arrays stay aligned and the message keeps its place in the queue.
  insertAt = null,
  // Whether the card reads "Queued (edited)". Defaults to "an insertAt that
  // takes an existing slot"; a steer that Codex refused puts its message back
  // at its own slot and passes false, since nothing was edited.
  edited = null,
} = {}) {
  if (!session.queueNotifications) session.queueNotifications = [];
  if (bridgeOrigin) {
    const notification = { id: null, eventId: null, plain: preview };
    if (compactJump) session.queueNotifications.unshift(notification);
    else session.queueNotifications.push(notification);
    return;
  }
  // Cards and their wording count what the user can see; insertAt stays
  // positional over the whole queue.
  const total = (session.queuedMessages || []).length;
  const count = countUserQueued(session);
  const replacing = Number.isInteger(insertAt) && insertAt >= 0 && insertAt < total;
  // How many messages this compact jumped ahead of. Zero when it's the only
  // thing queued, in which case there's nothing to announce and the tile stays
  // exactly as it always was.
  const jumped = compactJump ? count - 1 : 0;
  const plainNotif = jumped > 0
    ? `📨 Queued: ${preview} — jumping ahead of ${jumped} queued message${jumped > 1 ? 's' : ''}; they'll be sent once compaction finishes.`
    : (edited ?? replacing)
      ? `📨 Queued (edited): ${preview}`
      : `📨 Queued (${count}): ${preview}`;
  const promptId = `pr_${randomUUID()}`;
  const itemId = `${promptId}::0`;
  // Wording note: the `send` action flushes the ENTIRE queue (flushQueue sends
  // every queued message as one merged turn), while `cancel` drops only THIS
  // item. The card text must not imply "send" is per-item — with three queued
  // messages, tapping "Send all now" on any card sends all three. The labels
  // and question are worded to be honest about that asymmetry — but only when
  // the asymmetry exists: with one queued message "all" is misleading in the
  // other direction, so the single-item card speaks about "this message".
  //
  // A jumping /compact is the third case: it flushes ALONE, so "send all" is
  // wrong even with a full queue behind it. It gets the single-item labels and
  // a question that says where the rest went. Only the label/question STRINGS
  // differ — action ids and values are untouched, so every shipped client
  // renders and routes this card exactly as it does the others.
  const single = count <= 1;
  // The only card where "send everything" and "send this one" are different
  // requests AND the session can actually honour the difference. Until send_one
  // existed a queued card was all-or-nothing: `send` flushed the whole batch
  // and `cancel` was the sole per-item action, so "run this one now and keep
  // the rest waiting" was simply unreachable.
  const multi = !single && jumped === 0 && allowSendOne;
  const sendLabel = single || jumped > 0 ? '⚡ Send now' : '⚡ Send all now';
  const cancelLabel = single || jumped > 0 ? '✕ Cancel' : '✕ Cancel this';
  // Without send_one this is the pre-existing two-action wording, unchanged —
  // a card must never advertise an action it is not offering.
  const multiQuestion = multi
    ? `Send all ${count} queued messages now, send just this one, or cancel it?`
    : `Send all ${count} queued messages now, or cancel this one?`;
  const sendCancelQuestion = jumped > 0
    ? `Run ${preview} now, or cancel it? The other ${jumped} queued message${jumped > 1 ? 's' : ''} will be sent once compaction finishes.`
    : single
      ? 'Send this queued message now, or cancel it?'
      : multiQuestion;
  const actions = [
    { id: 'send', label: sendLabel, intent: 'primary' },
    ...(multi ? [{ id: 'send_one', label: '⚡ Send just this one', intent: 'neutral' }] : []),
    { id: 'cancel', label: cancelLabel, intent: 'neutral' },
  ];
  // `silent: true` (journal protocol "Silent events"): the card shows in the
  // chat like any other, but the journal never pushes it, counts it as unread
  // or lists it as unseen. A queued message goes out on its own when the turn
  // ends, so the card is an offer to send early or cancel, not a question the
  // user has to answer, and it must not ring their phone.
  const queuedReleasePayload = {
    kind: 'queued_release',
    prompt_id: promptId,
    question: sendCancelQuestion,
    items: [{ id: itemId, text: fullText }],
    actions,
    // Mirror of `actions` in the classic {question, options, mode} prompt
    // shape. A client that predates `kind: 'queued_release'` ignores
    // `actions` and falls back to a free-text answer box — whose reply the
    // router then refuses as an invalid queue action, leaving the card
    // functionally dead. The option values are the wire action ids the
    // router accepts (QUEUED_RELEASE_ACTIONS), so an option tap from an
    // older client routes exactly like a structured action tap. Derived from
    // `actions` rather than written out again: the two lists were hand-kept
    // in step, which is exactly how a newly added action ends up tappable on
    // new clients and dead on old ones.
    options: actions.map(({ id, label }) => ({ id, label, value: id })),
    mode: 'pick_one',
    body: plainNotif,
    notice: noticeMeta('queue', redactNoticeText(plainNotif), { queueEvent: 'queued', queueCount: total }),
    silent: true,
    ...itemSourceField(source),
    // Deliberately NOT one of `actions` (and so not in `options` either): an
    // app that predates editing would draw it as a plain button, and its tap
    // would hold the message with no editor open until the hold expired.
    // Apps that know the field draw Edit themselves and answer with `edit`,
    // then `edit_save` (with the new text) or `edit_cancel`.
    ...(editMode === 'replace' || editMode === 'resend'
      ? { edit: { mode: editMode, hold_seconds: Math.round(editHoldMs / 1000) } }
      : {}),
  };
  let notification = null;
  if (queueRelease && typeof queueRelease.noteQueued === 'function' && convoId) {
    // Reserve the lockstep display slot and live identity synchronously. A
    // concurrent notification can now finish publishing first without
    // changing which queuedMessages index this record describes.
    notification = { eventId: null, plain: plainNotif, id: itemId, ...(editMode ? { editMode } : {}) };
    if (replacing) session.queueNotifications.splice(insertAt, 0, notification);
    else if (compactJump) session.queueNotifications.unshift(notification);
    else session.queueNotifications.push(notification);
    queueRelease.noteQueued(convoId, { promptId, itemId });
  }

  function recordEventId(eventId) {
    if (notification) {
      notification.eventId = eventId || null;
    } else if (eventId) {
      // Backward-compatible path for callers that have not supplied the
      // router registry seam.
      const record = { eventId, plain: plainNotif };
      if (compactJump) session.queueNotifications.unshift(record);
      else session.queueNotifications.push(record);
    }
  }

  // The card needs the registry: its taps are proven by the identity reserved
  // above, so without one the notification is plain text.
  if (notification && session.sendButtonMessage) {
    const notifEventId = await session.sendButtonMessage(
      plainNotif, queuedReleasePayload.options, 'pick_one', queuedReleasePayload);
    recordEventId(notifEventId);
    return;
  }
  const notifEventId = await sendReply(plainNotif, { queueEvent: 'queued', queueCount: total });
  recordEventId(notifEventId);
}

// Remove one queued item by its bridge-owned stable id and commit the
// corresponding durable cancellation in the same synchronous operation.
// Card taps and the local /cancel-queued endpoint (once it has resolved the
// position to an item id) go through this primitive, so a later queue flush
// can never finalize the removed item as sent.
export function cancelQueuedItem(session, {
  itemId,
  promptId,
  convoId,
  queueRelease,
  emitRelease,
} = {}) {
  const queue = session?.queuedMessages;
  const notifs = session?.queueNotifications;
  if (!itemId
    || !promptId
    || typeof queueRelease?.dropItem !== 'function'
    || typeof emitRelease !== 'function'
    || !Array.isArray(queue)
    || !Array.isArray(notifs)) return false;

  const index = notifs.findIndex(notification => notification?.id === itemId);
  if (index < 0 || index >= queue.length) return false;
  const blocks = queue[index];

  // Write-ahead precedes the destructive splice (queued-release durability,
  // spec §3): emitRelease persists the durable release record BEFORE running the
  // mutate thunk, and fail-closes (returns false, splice never runs) if the
  // durability write fails — so a disk fault leaves the message queued and the
  // card actionable rather than silently losing it. Both arrays splice inside
  // one thunk so the lockstep invariant (PR #104) holds.
  const released = emitRelease(convoId, {
    promptId,
    action: 'cancel',
    releasedIds: [itemId],
  }, {
    mutate: () => {
      const [removed] = queue.splice(index, 1);
      runQueuedCleanup(removed); // unlink a saved-media file this cancelled card wrote to disk
      notifs.splice(index, 1);
      if (queue.length === 0) session.queuedMessages = null;
    },
  });
  if (released === false) return false;
  queueRelease.dropItem(convoId, itemId);
  releaseEntry(blocks);
  return true;
}

// A tap on a queued-message card. It arrives as a journal prompt_reply whose
// `choice` carries the action id, and the router has already matched its
// target_seq to the live registry `entry` for that card. Returns true if
// `value` was a queue action and has been handled, false otherwise (nothing
// touched) — including when there is no entry to resolve it against.
//
// Taps differ from the typed magic words ON PURPOSE: a tap on a card whose
// message already left the queue is a SILENT no-op, and cancel removes
// exactly the tapped message rather than popping the last. The durable
// queued_release prompt_reply replaces the old post-action text.
export function resolveQueueReleaseTap(value, session, {
  flushQueue,
  stripQueueNotificationLinks = null,
  entry = null,
  convoId = null,
  queueRelease = null,
  emitRelease = null,
  notify = null,
  formatQueueSummary = null,
  // Edit seams (resolveQueueEditTap): the reply's text, the hold length, and
  // index.js callbacks for a released hold and for the replacement card.
  text = null,
  editHoldMs = DEFAULT_EDIT_HOLD_MS,
  onHoldExpired = null,
  onHoldReleased = null,
  postEditedCard = null,
} = {}) {
  // Structured journal cards are resolved by stable item id. The router has
  // already proven provenance from target_seq membership and supplied the
  // corresponding live registry entry; never derive identity from a queue
  // position carried by the client.
  if (!entry) return false;
  if (QUEUE_EDIT_ACTIONS.has(value)) {
    resolveQueueEditTap(value, session, {
      entry, text, convoId, queueRelease, emitRelease, notify,
      editHoldMs, onHoldExpired, onHoldReleased, postEditedCard,
    });
    return true;
  }
  if (value === 'send') {
    const itemIds = Array.isArray(entry.itemIds) ? entry.itemIds : [];
    const notifs = session.queueNotifications;
    if (itemIds.length === 0
      || !Array.isArray(notifs)
      || !itemIds.every(itemId => notifs.some(notification => notification?.id === itemId))) {
      return true;
    }

    // Same batch split as every other flush path: a leading /compact goes
    // out alone even though the tap asked for the whole queue, because
    // merging it with other text is what corrupts it.
    const { queued, deferred, flushedNotifications, deferredNotifications } = splitFlushBatch(session);
    const releaseSnapshot = typeof queueRelease?.listLive === 'function'
      ? {
          convoId,
          entries: queueRelease.listLive(convoId),
        }
      : null;
    session.queuedMessages = deferred.length ? deferred : null;
    session.queueNotifications = deferredNotifications;
    if (queued.length > 0) {
      const sent = releaseSnapshot
        ? flushQueue(session, queued, releaseSnapshot)
        : flushQueue(session, queued);
      // Codex cannot accept the batch until its interrupted turn exits.
      // Preserve notification identities for a deferred or failed send;
      // the eventual accepted flush clears them after finalization.
      if (sent === true) {
        stripFlushedQueueNotifications(
          session,
          flushedNotifications,
          stripQueueNotificationLinks,
        );
        // The queued_release reply retires the tapped card — and with it the
        // only preview of what was queued — so the tap echoes the batch at
        // the point of sending (#218), the same contract as the turn-end
        // flush and the magic word. A compact split says the OTHER cards are
        // still pending instead; queueFlushNotice encodes that precedence.
        // A legacy caller with no formatQueueSummary seam still flushes,
        // just without the echo.
        if (typeof notify === 'function') {
          const options = { queueEvent: 'sending', queueCount: queued.length + deferred.length };
          if (deferred.length && batchDeferralReason(queued) === 'compact') {
            notify(queueFlushNotice('sendNow', { deferred: deferred.length }).plain, options);
          } else if (deferred.length && typeof formatQueueSummary === 'function') {
            notify(queueFlushNotice('sendNow', {
              queued: queued.length,
              deferred: deferred.length,
              deferredBy: 'edit',
              summary: formatQueueSummary(queued),
            }).plain, options);
          } else if (typeof formatQueueSummary === 'function') {
            notify(queueFlushNotice('sendNow', {
              queued: queued.length,
              summary: formatQueueSummary(queued),
            }).plain, options);
          }
        }
      } else {
        restoreQueueNotifications(session, flushedNotifications);
      }
    } else {
      restoreQueueNotifications(session, flushedNotifications);
    }
    return true;
  }
  // "Send just this one" — cancel's mirror image. `send` flushes the whole
  // pending batch as one merged turn, which left no way to run one queued
  // message and keep the others waiting; this resolves the tapped card to
  // exactly one queue position and dispatches only that.
  if (value === 'send_one') {
    const tappedId = Array.isArray(entry.itemIds) ? entry.itemIds[0] : null;
    const queue = session.queuedMessages;
    const notifs = session.queueNotifications;
    if (!tappedId || !Array.isArray(queue) || !Array.isArray(notifs)) return true;
    const index = notifs.findIndex(notification => notification?.id === tappedId);
    // The tile's message already left the queue (flushed, or cancelled from
    // another client). Same stale-tap silence as every other queue action:
    // handled, but nothing happens.
    if (index < 0 || index >= queue.length) return true;

    // Scoped to the tapped item alone: finalizeSentQueue emits one durable
    // `send` release per snapshot entry and retires that card, so a broader
    // snapshot would retire cards whose messages are still queued.
    //
    // Built from `entry` rather than by filtering deps.queueRelease.listLive,
    // which the `send` path uses. That seam is deliberately scoped to
    // pendingFlushBatch(session) — a prefix of the queue, computed before this
    // tap — so once a /compact jumps to index 0 it lists ONLY the compact, and
    // filtering it for any other card yields nothing: the message would be
    // dispatched with no release emitted, leaving its card live forever.
    // `entry` is the live registry record for the tapped card, whose
    // provenance the router already proved, and finalizeSentQueue re-resolves
    // liveness against the real (unscoped) registry before emitting — so this
    // cannot over-emit for an item that has since been resolved.
    const releaseSnapshot = {
      convoId,
      entries: [{ promptId: entry.prompt_id, itemId: tappedId }],
    };

    const queueCount = session.queuedMessages.length;
    const { blocks, notification } = detachQueuedAt(session, index);
    // An explicit Send now on a message being edited sends it as it stands.
    releaseEntry(blocks);
    const batch = [blocks];
    // No write-ahead, deliberately — the asymmetry with `cancel` right below
    // is the point. A cancel is destructive, so its release must be durable
    // BEFORE the splice or a crash loses the message silently. A send_one is
    // a dispatch: its release says "this went out", which is only true once
    // the dispatch was accepted, and that is precisely what flushQueue's
    // finalizeSentQueue does with the snapshot above.
    const sent = flushQueue(session, batch, releaseSnapshot);
    if (sent === true) {
      // The surviving notifications are deliberately NOT stripped: the
      // messages behind them are still queued, so their cards remain
      // actionable. The tapped card retires via its `send` release — and with
      // it the only preview of what was queued — so echo what went out, plus
      // what is still waiting, or the rest read as swallowed.
      if (typeof notify === 'function' && typeof formatQueueSummary === 'function') {
        notify(queueFlushNotice('sendNow', {
          queued: 1,
          summary: formatQueueSummary(batch),
          remaining: countUserQueued(session),
        }).plain, { queueEvent: 'sending', queueCount });
      }
    } else {
      restoreDetachedQueueItem(session, { index, blocks, notification });
    }
    return true;
  }
  if (value !== 'cancel') return false;

  const itemId = Array.isArray(entry.itemIds) ? entry.itemIds[0] : null;
  const cancelled = cancelQueuedItem(session, {
    itemId,
    promptId: entry.prompt_id,
    convoId,
    queueRelease,
    emitRelease,
  });
  // A cancelled message may have been the held one blocking the queue
  // while the agent sat idle (the item-thread edit cancels its held
  // original): whatever waited behind it can go now.
  if (cancelled && typeof onHoldReleased === 'function') onHoldReleased(session);
  return true;
}

// The three wire actions an edit sends on a queued card.
export const QUEUE_EDIT_ACTIONS = new Set(['edit', 'edit_save', 'edit_cancel']);

// An edit on a queued card (lib/queue-edit-hold.js):
//   edit        — hold the message while the user edits it. A second edit
//                 renews the hold.
//   edit_cancel — release the hold; the message keeps its original text.
//   edit_save   — (replace-mode cards only) put `text` in place of the
//                 message's text, keep its place in the queue, and retire the
//                 card for a replacement showing the new text. The old card's
//                 release is action 'edited', which withdraws nothing.
// A released hold calls onHoldReleased(session), which delivers the queue if
// the agent went idle while the message was held.
//
// Taps on a card whose message already left the queue are stale: an edit or
// a cancelled edit is silent, but a saved edit says the text was not used, so
// the user does not think their edit reached the agent.
export function resolveQueueEditTap(value, session, {
  entry,
  text = null,
  convoId = null,
  queueRelease = null,
  emitRelease = null,
  notify = null,
  editHoldMs = DEFAULT_EDIT_HOLD_MS,
  onHoldExpired = null,
  onHoldReleased = null,
  postEditedCard = null,
} = {}) {
  const sayFailure = (message) => { if (typeof notify === 'function') notify(message, { failed: true }); };
  const tappedId = Array.isArray(entry?.itemIds) ? entry.itemIds[0] : null;
  const queue = session?.queuedMessages;
  const notifs = session?.queueNotifications;
  const index = tappedId && Array.isArray(queue) && Array.isArray(notifs)
    ? notifs.findIndex(notification => notification?.id === tappedId)
    : -1;
  if (index < 0 || index >= queue.length) {
    if (value === 'edit_save') sayFailure('✎ That queued message had already gone, so the edit was not used.');
    return;
  }
  const blocks = queue[index];
  const notification = notifs[index];
  const editMode = notification?.editMode;
  if (editMode !== 'replace' && editMode !== 'resend') {
    if (value !== 'edit_cancel') sayFailure("✎ This queued message can't be edited.");
    return;
  }

  if (value === 'edit') {
    holdEntry(blocks, {
      holdMs: editHoldMs,
      onExpire: typeof onHoldExpired === 'function' ? onHoldExpired : null,
    });
    return;
  }

  if (value === 'edit_cancel') {
    if (releaseEntry(blocks) && typeof onHoldReleased === 'function') onHoldReleased(session);
    return;
  }

  // edit_save
  const edited = typeof text === 'string' ? text.trim() : '';
  if (editMode !== 'replace') {
    sayFailure("✎ This queued message can't be edited in place.");
    return;
  }
  if (!edited) {
    // An empty save is not a cancel: say so, and keep the hold so the user
    // can finish the edit (it still expires on its own).
    sayFailure('✎ The edited message was empty, so the original is still queued.');
    return;
  }
  if (typeof emitRelease !== 'function' || typeof queueRelease?.dropItem !== 'function'
    || typeof postEditedCard !== 'function') {
    sayFailure("✎ Couldn't save the edit right now. The original is still queued.");
    return;
  }
  // Write-ahead first, as for a cancel: if the durable release can't be
  // recorded, nothing changes and the old card stays live.
  const released = emitRelease(convoId, {
    promptId: entry.prompt_id,
    action: 'edited',
    releasedIds: [tappedId],
  }, {
    mutate: () => {
      blocks.splice(0, blocks.length, { type: 'text', text: edited });
      notifs.splice(index, 1);
    },
  });
  if (released === false) {
    sayFailure("✎ Couldn't save the edit right now. The original is still queued.");
    return;
  }
  queueRelease.dropItem(convoId, tappedId);
  releaseEntry(blocks);
  // Reserves the replacement card's slot synchronously (notifyQueuedMessage
  // does so before its first await), so the arrays are aligned again before
  // any flush below can read them.
  //
  // The flush an idle agent gets waits for the card to be published: a flush
  // retires the card it sends with a `send` release, which must not overtake
  // the card it retires.
  const released_ = () => { if (typeof onHoldReleased === 'function') onHoldReleased(session); };
  let posted;
  try { posted = postEditedCard(session, { index, text: edited }); } catch { posted = null; }
  if (posted && typeof posted.then === 'function') posted.then(released_, released_);
  else released_();
}
