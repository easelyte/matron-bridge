import { expiryTime } from './user-time.js';
import { isValidSecretName } from './mcp-secrets.js';
import { SECRET_CONTEXT_MAX_LENGTH, formatSecretContextMarkdown, secretConversationUrl } from './secret-context.js';
import { plain } from './plain-copy.js';

// Resolve provenance from the bridge's session map, not from context, a URL,
// or a caller-supplied convoId. This identifies the requesting conversation;
// it does not establish that the agent's explanation is true or authorised.
//
// `storeAs` names a secret an MCP extra refers to (lib/mcp-secrets.js): the
// submitted value is kept for that extra instead of being handed to the agent.
// Only names some configured extra actually refers to are accepted
// (`knownStoreNames`), so an agent cannot use the form to write arbitrary files.
export async function requestSecretForSession(data, { getSession, convoIdFor, requests, knownStoreNames = () => [] }) {
  const { label, context, roomId, multiline, storeAs, linkFile } = data;
  if (!label || !roomId) return { status: 400, error: 'label and roomId are required' };
  if (storeAs !== undefined && storeAs !== null && (!isValidSecretName(storeAs) || !knownStoreNames().includes(storeAs))) {
    return { status: 400, error: `store_as must name a secret an MCP extra refers to; known: ${knownStoreNames().join(', ') || 'none'}` };
  }
  const session = getSession(roomId);
  if (!session) return { status: 404, error: 'No session for roomId' };
  return requests.create({ label, context, roomId, convoId: convoIdFor(session), multiline: multiline === true, ...(storeAs ? { storeAs } : {}), ...(linkFile === true ? { linkFile: true } : {}) });
}

// The secure-input request lifecycle.
//
// `request_secret` used to be a blocking tool: it POSTed /secret and then
// polled for five minutes, so the agent sat idle while the user found the
// key — and lost the request entirely if they took longer. Now the tool
// returns immediately, the request lives for 24 hours, it appears in the
// user's tracker as a question, and the submission comes back to the agent as
// a turn whenever it lands.
//
// Everything impure is injected (load/save, now, setTimer/clearTimer, the two
// filesystem calls, the items client, the chat notice and the turn delivery),
// the same discipline as lib/timer-command.js's store and lib/items-turn.js —
// so the whole lifecycle is unit-testable without a bridge, a journal, or a
// session.
//
// SECURITY INVARIANT: the submitted value passes through exactly two places —
// writeSecretFile, and the HTTP response's `path`. It is never logged, never
// persisted, never put in an item body or comment, and never in a turn. The
// persisted record deliberately carries no value and no path.

// Both the request lifetime AND the signed link's expiry. One number: a link
// that outlived its request would render a form whose submission 404s, and a
// link that died first would strand a request nobody can answer.
export const SECRET_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

// How long a submitted value stays on disk once the agent has been TOLD where
// it is. The clock starts at delivery, not at submission: the turn naming the
// path can sit on a busy session's queue behind a long-running turn, and a
// file that expired while it waited forced the user through a second request.
export const SECRET_FILE_TTL_MS = 60 * 60 * 1000;

// The hard ceiling on a submitted value's life, counted from submission. A
// turn that is never delivered (a session that stays busy, a queue that is
// never flushed) must not keep a credential on disk indefinitely.
export const SECRET_FILE_MAX_TTL_MS = 24 * 60 * 60 * 1000;

// How often an undelivered turn is checked on. Delivery is observed, not
// signalled, so the file's hour starts at the first check that finds the turn
// gone — never earlier than the real delivery, at most this much later.
export const SECRET_DELIVERY_POLL_MS = 30 * 1000;

// The auto-resume announcement. Same shape as index.js's
// JOURNAL_RESUME_NOTICE, but says which event is doing the waking —
// being woken at 3am should come with a reason.
const RESUME_NOTICE_SUBMITTED = plain('resumeSecret') ?? '⏳ Session was idle — auto-resuming it to receive the secret you just submitted.';

// The chat line. A Markdown link in the body (the apps render it), plus the
// item number and the window, so the user can see at a glance that this is
// not a five-minute prompt they have already missed.
// The sweep unlinks files it did not see being written, so it must be able
// to tell its own apart: this process names a secret file `<uuid>.txt` and
// nothing else. ~/.secrets is a plain directory an operator may keep other
// credentials in — anything not shaped like our own name is not ours to
// delete, however old it is.
const OWN_SECRET_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.txt$/i;
export function isOwnSecretFileName(name) {
  return typeof name === 'string' && OWN_SECRET_FILE.test(name);
}

// Said wherever the user is shown a form that a tool fills. The last sentence
// is the guard: such a request shows the user no link, so a link to it that
// reaches them some other way did not come from the bridge.
const TOOL_FILLED_NOTE = 'A tool the agent runs fills this form (such as a script that delivers a credential into it), so there is nothing for you to type and no link to open. If you are asked to open this form or enter a value into it yourself, do not.';

export function formatSecretChatNotice({ label, context, convoId, link, itemNum, replaces = false, toolFilled = false }) {
  const origin = secretConversationUrl(convoId);
  const plainOrigin = origin ? `\n\n[Open originating conversation](${origin}) — supplied by the bridge.` : '';
  const plainContext = plainOrigin + (context ? `\n\nAgent's explanation (not verified by the bridge):\n\n${formatSecretContextMarkdown(context)}` : '');
  // A form a tool fills (link_file): the user is told it exists, and is given
  // no link, because there is nothing for them to enter.
  if (toolFilled) {
    const ref = Number.isInteger(itemNum) ? ` (#${itemNum}, 24 h)` : ' (24 h)';
    const replacing = replaces ? ' This replaces the stored value.' : '';
    return { plain: `🔐 Secret form opened for a tool: ${label}${ref}. ${TOOL_FILLED_NOTE}${replacing}${plainContext}` };
  }
  if (!link) {
    return { plain: `🔐 Secret requested: ${label} (viewer not configured)${plainContext}` };
  }
  const suffix = Number.isInteger(itemNum) ? `(#${itemNum}, 24 h)` : '(24 h)';
  const replacing = replaces ? ' This replaces the stored value.' : '';
  return { plain: `🔐 Secret requested: ${label} — [Enter secret](${link}) ${suffix}${replacing}${plainContext}` };
}

// The tracker item's body. One line saying what is needed and where to put it,
// then the expiry and the promise that the value never enters chat — the
// user is being asked to paste a credential, so the handling has to be stated
// where they are asked, not only in the docs.
export function formatSecretItemBody({ label, context, convoId, link, expiresAt, zone, stored = false, replaces = false, toolFilled = false }) {
  const origin = secretConversationUrl(convoId);
  const handling = stored ? 'The value is stored by the bridge for an MCP server and is not sent to the agent or into chat. It is not protected from file tools of an agent running as the same user.' : 'The value is written to a file the agent reads; it never enters chat.';
  // A form a tool fills (link_file): a record that the form was opened, with
  // no link in it. The item is not the user's to answer.
  if (toolFilled) {
    return [
      `An agent on this box opened a secret form for ${label}. ${TOOL_FILLED_NOTE}${replaces ? ' This replaces the value already stored for it.' : ''}`,
      ...(origin ? [`[Open originating conversation](${origin}) — supplied by the bridge.`] : []),
      ...(context ? [`Agent's explanation (not verified by the bridge):\n\n${formatSecretContextMarkdown(context)}`] : []),
      'Do not type the value into this thread; anything posted here is stored in the journal in plain text.',
      `This closes when the tool submits the value, or expires ${expiryTime(expiresAt, zone)}. ${handling}`,
    ].join('\n\n');
  }
  const where = link
    ? `[Enter secret](${link})`
    : 'the viewer is not configured on this box, so there is no link — the request cannot be answered until it is';
  return [
    `An agent on this box needs ${label}. ${where}${replaces ? ' This replaces the value already stored for it.' : ''}`,
    ...(origin ? [`[Open originating conversation](${origin}) — supplied by the bridge.`] : []),
    ...(context ? [`Agent's explanation (not verified by the bridge):\n\n${formatSecretContextMarkdown(context)}`] : []),
    // The thread is the obvious place to answer a question, and answering
    // THIS one there would put a live credential into the journal in plain
    // text, where nothing later can take it back out. Say so on the item.
    'Answer with the link above — do not type the value into this thread; anything posted here is stored in the journal in plain text.',
    `Expires ${expiryTime(expiresAt, zone)}. ${handling}`,
  ].join('\n\n');
}

// The ONE transformation applied to a submitted value, and only for a
// multiline request.
//
// The HTML standard's textarea wrapping transformation makes every textarea
// submission CRLF, whatever the user pasted — so by the time the value reaches
// us the original endings are unrecoverable, and "write it verbatim" would
// mean writing CRLF into a PEM, a .env or a JSON key file on a Unix host,
// silently altering it. Normalising to LF is the lesser evil, and it lives
// here rather than in the viewer so that every client of the submit API — the
// form, curl, anything later — puts the same bytes on disk.
//
// A lone \r (not part of \r\n) is left alone: it is not a line ending anyone
// produced by pressing return, so touching it would be a guess. Single-line
// requests are never touched — nothing in one should contain a newline at
// all, and if one does it was put there deliberately.
function normalizeLineEndings(value, multiline) {
  return multiline ? value.replace(/\r\n/g, '\n') : value;
}

// A persisted record is only useful if it can still be expired and answered:
// an id, a label to name it with, and a deadline to arm.
function validRecord(r) {
  return !!r
    && typeof r === 'object'
    && typeof r.secretId === 'string' && r.secretId !== ''
    && typeof r.label === 'string'
    && Number.isFinite(r.expiresAt);
}

// The persisted shape, explicitly. Written as a whitelist rather than a
// blacklist so a field added to the in-memory record later (a path, a convo
// id, anything) cannot reach the file by accident.
const persistable = (r) => ({
  secretId: r.secretId,
  label: r.label,
  context: r.context ?? null,
  roomId: r.roomId ?? null,
  // An id, not a value — and the only destination an expiry or an
  // undeliverable submission has once the live session is gone. Without it,
  // a request that outlives a bridge restart fails silently.
  convoId: r.convoId ?? null,
  itemId: r.itemId ?? null,
  itemNum: r.itemNum ?? null,
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  multiline: !!r.multiline,
  // A name, never a value.
  ...(r.storeAs ? { storeAs: r.storeAs } : {}),
  // A flag, never the link or its path.
  ...(r.linkFile ? { linkFile: true } : {}),
});

export function createSecretRequests({
  zoneFor = () => null,
  // () -> persisted blob | null, and (blob) -> void. index.js wires the same
  // read/atomic-write pair TIMERS_FILE and INFLIGHT_FILE use.
  load,
  save,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  newId,
  // (secretId, value) -> absolute path. Owns the 0600 write; throws on
  // failure, which leaves the request pending so the user can retry.
  writeSecretFile,
  // (path) -> void. The cleanup, an hour after delivery.
  removeSecretFile,
  // (name, value) -> void. Keeps a value for an MCP extra (store_as) in the
  // bridge's own 0600 store; throws on failure, which leaves the request
  // pending so the user can retry.
  storeSecret = () => { throw new Error('no secret store configured'); },
  // (name) -> boolean. Whether a value is already stored under that name, so
  // the request can say it replaces it.
  hasStoredSecret = () => false,
  // (path, mtimeMs) -> void. Restamps the file's mtime when the turn is seen
  // delivered, so the startup sweep (which only has mtime to go on) also
  // counts the hour from delivery after a bridge restart. The stamp is
  // clamped so that hour still ends by the ceiling. Best-effort.
  touchSecretFile = () => {},
  // () -> [{ path, mtimeMs }]. Everything currently sitting in the secrets
  // directory, so a submitted file whose cleanup timer died with the bridge
  // is not left on disk forever.
  listSecretFiles = () => [],
  // The form link for link_file requests, as a private file named by the
  // request id: { write(secretId, link) -> path, remove(secretId),
  // list() -> [secretId] }. Agent reads hide viewer links (they are bearer
  // capabilities), so an agent that hands its OWN form to a tool that fills
  // it (a script that delivers a credential into it) gets the link only through this file,
  // by path. The file lives exactly as long as the request. Such a request
  // is filed awaiting the agent, not the user, and shows the user no link.
  linkFiles = { write: () => { throw new Error('link files are not configured'); }, remove: () => {}, list: () => [] },
  // The lib/items-client.js subset this needs: create + close.
  items,
  // (secretId, { label, context, convoId, roomId, multiline, ttlMs }) -> url | null (null when
  // the viewer is not configured).
  generateLink,
  // (record, { link, itemNum, plain }) -> void. Posts the chat line.
  notifyChat,

  // --- delivery seams, all four the ones lib/items-turn.js uses ---
  // (roomId) -> session | null. Live sessions only.
  getSession,
  // (roomId, noticeText) -> session | null. The idle reaper kills a session
  // after an hour and a request lives for a day, so by submit time the
  // session is usually GONE — exactly the case an item reply wakes, through
  // index.js's journalResumeRoom. Delivery into a freshly resumed session is
  // safe: sendToSession parks input in _resumeOutbox until the TUI is ready.
  resumeSession,
  // (session, text) -> boolean. Inject WITHOUT mirroring to the journal.
  inject,
  // async (session, { text, preview }) -> void. Park on the SHARED
  // session.queuedMessages while a turn is running. Never a second queue.
  queue,
  // (convoId, text) -> void. Journal-side assistant notice, used only for the
  // undeliverable case — and phrased so it can never read as the agent's turn.
  publishNotice,
  // (roomId, needle) -> boolean. True while a turn whose text contains
  // `needle` (the file path) is still held undelivered for that room — on the
  // busy queue, or in a just-resumed session's outbox. The default (nothing
  // is ever held) keeps the old clock-from-now behaviour.
  awaitingDelivery = () => false,

  ttlMs = SECRET_REQUEST_TTL_MS,
  fileTtlMs = SECRET_FILE_TTL_MS,
  fileMaxTtlMs = SECRET_FILE_MAX_TTL_MS,
  deliveryPollMs = SECRET_DELIVERY_POLL_MS,
  // How many requests one room may have open at once. Five is generous for
  // real use and low enough that a looping agent cannot paper the tracker
  // with questions or mint an unbounded number of live 24 h links.
  maxPendingPerRoom = 5,
  log = console,
} = {}) {
  function warn(msg) {
    try { log.warn(msg); } catch { /* logging must never throw */ }
  }

  const loaded = (() => {
    try {
      const raw = load ? load() : null;
      if (raw && Array.isArray(raw.requests)) return raw.requests.filter(validRecord);
    } catch (e) {
      warn(`[secrets] request store load failed: ${e?.message ?? e}`);
    }
    return [];
  })();

  // secretId -> record. Pending only: a submitted request leaves the persisted
  // store entirely.
  const pending = new Map(loaded.map((r) => [r.secretId, { ...r, multiline: !!r.multiline }]));
  const handles = new Map(); // secretId -> expiry timer handle

  // Background work started by create/submit/expire. Tracked so tests (and a
  // shutdown) can await it; nothing here ever rejects.
  const inFlight = new Set();
  function track(promise) {
    const p = promise.catch((e) => warn(`[secrets] background step failed: ${e?.message ?? e}`));
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
    return p;
  }

  function persist() {
    try {
      save({ requests: [...pending.values()].map(persistable) });
    } catch (e) {
      warn(`[secrets] request store save failed: ${e?.message ?? e}`);
    }
  }

  // Best-effort: a request that asked for no file has none to remove, and a
  // file that is already gone is the goal anyway.
  function dropLinkFile(record) {
    if (!record.linkFile) return;
    try { linkFiles.remove(record.secretId); } catch (e) { warn(`[secrets] could not remove a link file: ${e?.message ?? e}`); }
  }

  function disarm(secretId) {
    const handle = handles.get(secretId);
    if (handle !== undefined) clearTimer(handle);
    handles.delete(secretId);
  }

  function arm(record, delay) {
    handles.set(record.secretId, setTimer(() => { track(expire(record)); }, Math.max(0, delay)));
  }

  // Best-effort item close. A journal that is down must not stop the agent
  // being told what happened — the turn is the part that matters.
  async function closeItem(record, resolution, comment) {
    if (!record.itemId) return;
    try {
      const res = await items.close(record.itemId, { resolution, comment });
      if (res?.status !== 200 && res?.status !== 201 && res?.status !== 204) {
        warn(`[secrets] could not close item ${record.itemId} as ${resolution}: ${res?.data?.error ?? `HTTP ${res?.status}`}`);
      }
    } catch (e) {
      warn(`[secrets] closing item ${record.itemId} threw: ${e?.message ?? e}`);
    }
  }

  // One synthetic agent turn, through the four seams lib/items-turn.js uses.
  //
  // The order matters and is the whole point of this function: a request lives
  // 24 h and the idle reaper kills a session after 1 h, so "no live session"
  // is the NORMAL case at submit time, not the exception. Publishing the turn
  // text as a journal notice there would show the user a sentence the agent
  // never reads while its tracker question closes as answered. So an absent
  // session is woken first, exactly as an item reply wakes one, and only a
  // wake that fails degrades to a notice — in the voice that says the delivery
  // failed, never one that reads as if the agent has the value.
  //
  // Resolves to true when the turn was handed to a session (injected, held in
  // a resume outbox, or queued) and false when it degraded to the notice.
  async function tell(record, { text, preview, resumeNotice, undeliverable }) {
    try {
      let session = getSession(record.roomId);
      // Only a submission is worth waking a reaped session for: the agent
      // needs the value. An expiry carries nothing to act on, so a session
      // that is already gone stays gone and the notice records the outcome.
      if (!session && resumeNotice) session = resumeSession(record.roomId, resumeNotice);
      if (!session) {
        publishNotice(record.convoId ?? null, undeliverable);
        return false;
      }
      // Read busy AFTER the resume, like lib/items-turn.js reads it after the
      // transcribe: a turn that ended while we were waking should inject.
      if (session.busy) {
        await queue(session, { text, preview });
        return true;
      }
      if (inject(session, text)) return true;
      publishNotice(record.convoId ?? null, undeliverable);
      return false;
    } catch (e) {
      warn(`[secrets] could not deliver the turn for ${record.secretId}: ${e?.message ?? e}`);
      try { publishNotice(record.convoId ?? null, undeliverable); }
      catch { /* a notice must never mask the original failure */ }
      return false;
    }
  }

  // A submitted file's life. One timer at a time per file: first the hard
  // ceiling (armed at submission, so a delivery step that never settles still
  // cannot leave the value behind), then — once the turn has been handed over
  // — delivery polls, then the hour that starts when delivery is observed.
  // Every deadline is clamped to the ceiling. Paths are logged nowhere; the
  // value is never in reach.
  function fileLifecycle(secretId, path, submittedAt) {
    const ceiling = submittedAt + fileMaxTtlMs;
    let handle = null;
    let removed = false;

    function schedule(fn, at) {
      if (handle !== null) clearTimer(handle);
      handle = setTimer(fn, Math.max(0, Math.min(at, ceiling) - now()));
      if (typeof handle?.unref === 'function') handle.unref();
    }

    function remove() {
      if (removed) return;
      removed = true;
      if (handle !== null) clearTimer(handle);
      handle = null;
      try { removeSecretFile(path); } catch (e) { warn(`[secrets] cleanup failed: ${e?.message ?? e}`); }
    }

    function held(roomId) {
      try {
        return !!awaitingDelivery(roomId, path);
      } catch (e) {
        // Fail toward deletion: a broken probe must not stretch every file to
        // the ceiling. Counting from now is the old behaviour.
        warn(`[secrets] delivery check failed for ${secretId}: ${e?.message ?? e}`);
        return false;
      }
    }

    function delivered(roomId) {
      const stamp = Math.min(now(), ceiling - fileTtlMs);
      try { touchSecretFile(path, stamp); } catch (e) { warn(`[secrets] could not restamp a delivered file: ${e?.message ?? e}`); }
      // Looked at once more when the hour is up: a send that failed after it
      // left the queue (a rejected steer, a flush that could not write) puts
      // the turn back, and the agent has then still not been told.
      schedule(() => { if (held(roomId) && now() < ceiling) check(roomId); else remove(); }, now() + fileTtlMs);
    }

    function check(roomId) {
      if (removed) return;
      if (now() >= ceiling) { remove(); return; }
      if (held(roomId)) schedule(() => check(roomId), now() + deliveryPollMs);
      else delivered(roomId);
    }

    schedule(remove, ceiling);
    return {
      // The turn was handed to a session: start watching for its delivery.
      watch: (roomId) => check(roomId),
      // Nobody will read the turn: keep the old hour from submission, which
      // is also what the undeliverable notice promises the user.
      undelivered: () => { if (!removed) schedule(remove, submittedAt + fileTtlMs); },
    };
  }

  // 24 h with no submission. The request is gone, the question is closed as
  // cancelled, and the agent is told — a silent expiry would leave it waiting
  // for a turn that is never coming.
  async function expire(record) {
    handles.delete(record.secretId);
    // Identity, not presence: anything but this exact record under this id
    // means it was already submitted (or replaced), and this timer is stale.
    if (pending.get(record.secretId) !== record) return;
    pending.delete(record.secretId);
    persist();
    dropLinkFile(record);
    await closeItem(record, 'cancelled', 'Expired without a submission.');
    await tell(record, {
      text: `🔐 Secret "${record.label}" request expired (24 h) — ask again if still needed.`,
      preview: `🔐 ${record.label} (expired)`,
      resumeNotice: null,
      undeliverable: `🔐 The "${record.label}" secret request expired (24 h) without a submission. The agent's session was idle, so it was not woken to hear this — ask again in a new turn if the secret is still needed.`,
    });
  }

  // Sweep the secrets directory. A submitted value is unlinked an hour after
  // its turn is delivered by a timer — which dies with the bridge, so a
  // restart in that hour used to strand the file on disk forever. mtime is
  // the submission, or the delivery once one was observed (touchSecretFile).
  // Anything already past its hour goes now; anything younger gets a timer
  // for its REMAINING life, not a fresh hour. A turn still undelivered when
  // the bridge went down is not tracked across the restart, so its hour
  // counts from submission.
  function sweepOrphanedFiles() {
    let entries;
    try {
      entries = listSecretFiles() || [];
    } catch (e) {
      warn(`[secrets] could not list the secrets directory: ${e?.message ?? e}`);
      return;
    }
    for (const entry of entries) {
      if (!entry || typeof entry.path !== 'string' || !Number.isFinite(entry.mtimeMs)) continue;
      // Second guard on top of the lister's: never touch a file this process
      // could not have written, whatever the lister handed back.
      // The file name is what follows the last separator, `/` or Windows' `\`.
      if (!isOwnSecretFileName(entry.path.split(/[\\/]/).pop())) continue;
      const remaining = fileTtlMs - (now() - entry.mtimeMs);
      if (remaining <= 0) {
        try { removeSecretFile(entry.path); } catch (e) { warn(`[secrets] sweep failed: ${e?.message ?? e}`); }
        continue;
      }
      const handle = setTimer(() => {
        try { removeSecretFile(entry.path); } catch (e) { warn(`[secrets] cleanup failed: ${e?.message ?? e}`); }
      }, remaining);
      if (typeof handle?.unref === 'function') handle.unref();
    }
  }

  async function fileItem({ label, context, convoId, link, appLink, expiresAt, zone, stored, replaces, toolFilled = false }) {
    if (!convoId) {
      return { itemId: null, itemNum: null, itemError: 'no journal conversation for this session yet' };
    }
    try {
      const res = await items.create({
        kind: 'question',
        // A form a tool fills (link_file) is still filed, so the user can see
        // every form an agent opened, but as the agent's to finish: it is
        // kept out of the user's For you list, and carries no link, in the
        // body or as an item link, so there is nothing there to type into.
        title: toolFilled ? `Secret form for a tool: ${label}` : `Secret needed: ${label}`,
        ...(toolFilled ? { awaiting: 'agent' } : {}),
        body: formatSecretItemBody({ label, context, convoId, link, expiresAt, zone, stored, replaces, toolFilled }),
        labels: ['secret'],
        // The form's own address, structured: the Matron apps read it from
        // here to offer a native input instead of the browser form. It is
        // the long /secret link, not the short one in the body, so a proxy
        // in front of the viewer can let the apps reach the secret form
        // alone while every other page stays behind its login. The `secret`
        // label is reserved for this call (lib/items-tools.js), so an agent
        // cannot dress up an item of its own to collect a value.
        ...(appLink && !toolFilled ? { links: [{ title: 'Enter secret', url: appLink }] } : {}),
        convo_id: convoId,
        // Owner-only: the body carries the live form link, so the item must
        // never reach anyone the conversation's mission is shared with.
        private: true,
      });
      const item = res?.data?.item;
      if ((res?.status === 200 || res?.status === 201) && item) {
        return { itemId: item.id ?? null, itemNum: Number.isInteger(item.num) ? item.num : null, itemError: null };
      }
      return {
        itemId: null,
        itemNum: null,
        itemError: res?.data?.error || `HTTP ${res?.status ?? '?'}`,
      };
    } catch (e) {
      return { itemId: null, itemNum: null, itemError: e?.message ?? String(e) };
    }
  }

  return {
    // Re-arm everything persisted from a previous bridge run. Anything that
    // came due while the bridge was down expires now (closing its item), so a
    // restart can never resurrect a dead link. Returns how many are live.
    init() {
      sweepOrphanedFiles();
      // A link file outlives its request only when the bridge was down at
      // the end. Anything not pending now is a dead form: remove it.
      try {
        for (const id of linkFiles.list() || []) {
          if (!pending.has(id)) {
            try { linkFiles.remove(id); } catch (e) { warn(`[secrets] could not remove a link file: ${e?.message ?? e}`); }
          }
        }
      } catch (e) {
        warn(`[secrets] could not list link files: ${e?.message ?? e}`);
      }
      const t = now();
      let live = 0;
      for (const record of [...pending.values()]) {
        if (record.expiresAt <= t) {
          track(expire(record));
          continue;
        }
        arm(record, record.expiresAt - t);
        live++;
      }
      return live;
    },

    async create({ label, context, roomId, convoId = null, multiline = false, storeAs = null, linkFile = false }) {
      if (typeof context !== 'string' || !context.trim() || context.trim().length > SECRET_CONTEXT_MAX_LENGTH) {
        return { status: 400, error: `context is required (1–${SECRET_CONTEXT_MAX_LENGTH} characters): explain the related task, why the secret is needed, and its permissions/resource scope; do not include the secret value` };
      }
      context = context.trim();
      if (!secretConversationUrl(convoId)) {
        return { status: 409, error: 'This session needs a journal conversation before requesting a secret, so the request can link back to its origin' };
      }
      // Checked BEFORE anything is minted, filed or announced: past the cap
      // nothing at all happens, so a looping agent cannot leave a trail of
      // half-made requests behind its error message.
      let open = 0;
      for (const r of pending.values()) if (r.roomId === roomId) open++;
      if (open >= maxPendingPerRoom) {
        return { error: `${maxPendingPerRoom} secret requests already pending for this session — wait for one to be answered or expire` };
      }

      const secretId = newId();
      const createdAt = now();
      const expiresAt = createdAt + ttlMs;
      // generateLink returns the link people open (often a short one) and,
      // when it differs, the form's own address for the apps.
      // The form shows the label, so an overwrite is said there too.
      const replaces = !!storeAs && !!hasStoredSecret(storeAs);
      const made = generateLink(secretId, { label: replaces ? `${label} (replaces the stored value)` : label, context, convoId, roomId, multiline: !!multiline, ttlMs });
      const link = (typeof made === 'string' ? made : made?.link) || null;
      // An object without appLink means the apps get no link (it would not
      // fit an item link); the item then offers only the browser form.
      const appLink = (typeof made === 'string' ? made : made?.appLink) || null;

      // Written before anything is filed or announced, so a request that
      // cannot hand over its file leaves nothing behind.
      let linkPath;
      if (linkFile) {
        if (!link) return { status: 409, error: 'link_file needs a form link, and the viewer is not configured on this box' };
        try {
          linkPath = linkFiles.write(secretId, link);
        } catch (e) {
          return { status: 500, error: `Could not write the link file: ${e?.message ?? e}` };
        }
      }

      const record = {
        secretId,
        label,
        context,
        roomId: roomId ?? null,
        convoId,
        itemId: null,
        itemNum: null,
        createdAt,
        expiresAt,
        multiline: !!multiline,
        ...(storeAs ? { storeAs } : {}),
        // Whether there is a link file to remove. Persisted so a request that
        // survives a restart still removes its file when it ends.
        ...(linkPath ? { linkFile: true } : {}),
      };
      // The slot is taken NOW, before filing the item awaits the network:
      // two creates for one room racing through the count above would both
      // pass it otherwise, and the cap would bound nothing. Nobody can submit
      // against this record yet — the link is announced only below.
      pending.set(secretId, record);

      let filed;
      try {
        const zone = zoneFor(getSession?.(roomId));
        filed = await fileItem({ label, context, convoId, link, appLink, expiresAt, zone, stored: !!storeAs, replaces, toolFilled: !!linkPath });
      } catch (e) {
        pending.delete(secretId);
        dropLinkFile(record);
        throw e;
      }
      const { itemId, itemNum, itemError } = filed;
      record.itemId = itemId;
      record.itemNum = itemNum;

      // The tracker item is the link's first home, so a submission can land
      // while the item was still being filed: submit() then found this
      // record, took the value, and skipped closeItem because itemId was
      // still null. If the record is no longer pending, that is what
      // happened — close the question it never knew about, and mint nothing
      // else (no timer, no chat notice) for a request that is already over.
      if (pending.get(secretId) !== record) {
        await closeItem(record, 'answered', `Submitted at ${new Date(now()).toISOString()}.`);
        // No linkFile: submit() removed it, and the form needs nothing more.
        return { secretId, itemId, itemNum, itemError, expiresAt, link, alreadySubmitted: true };
      }
      persist();
      arm(record, ttlMs);

      const { plain } = formatSecretChatNotice({ label, context, convoId, link, itemNum, replaces, toolFilled: !!linkPath });
      try {
        // A form a tool fills hands the user no link, structured or in text.
        notifyChat(record, { link: linkPath ? null : link, itemNum, plain });
      } catch (e) {
        warn(`[secrets] chat notice failed for ${secretId}: ${e?.message ?? e}`);
      }

      return { secretId, itemId, itemNum, itemError, expiresAt, link, ...(linkPath ? { linkFile: linkPath } : {}) };
    },

    // The value's only stop on its way to disk. Returns fast — the item close
    // and the agent turn run on `done`, so a slow journal never holds the
    // user's browser open on the submit POST.
    async submit(secretId, value) {
      const record = pending.get(secretId);
      if (!record) return { ok: false, status: 404, error: 'Secret request not found or already submitted' };
      if (typeof value !== 'string' || value === '') return { ok: false, status: 400, error: 'value is required' };
      // A stored secret that is only whitespace would start its server with a
      // blank credential. The request stays pending so the form can be retried.
      if (record.storeAs && value.trim() === '') return { ok: false, status: 400, error: 'value is required' };
      // A NUL byte cannot be put in a process environment: the server would
      // never start. Fixed message, so the value is never echoed.
      if (record.storeAs && value.includes('\0')) return { ok: false, status: 400, error: 'value cannot contain a NUL byte' };

      let path;
      try {
        if (record.storeAs) storeSecret(record.storeAs, normalizeLineEndings(value, record.multiline));
        else path = writeSecretFile(secretId, normalizeLineEndings(value, record.multiline));
      } catch (e) {
        // Deliberately leaves the request pending: the link still works, so a
        // transient write failure is retryable rather than terminal.
        return { ok: false, status: 500, error: `Failed to write secret: ${e?.message ?? e}` };
      }

      disarm(secretId);
      pending.delete(secretId);
      persist();
      dropLinkFile(record);

      // A stored secret is the bridge's to keep: no file for the agent, no
      // hour-long cleanup, and nothing about where it lives in the turn.
      if (record.storeAs) {
        const done = track((async () => {
          await closeItem(record, 'answered', `Submitted at ${new Date(now()).toISOString()}.`);
          await tell(record, {
            text: `🔐 Secret "${record.label}" saved as "${record.storeAs}" for the MCP extra that uses it. Restart the session (/restart) to start the extra with it.`,
            preview: `🔐 ${record.label} saved`,
            resumeNotice: RESUME_NOTICE_SUBMITTED,
            undeliverable: `The secret "${record.storeAs}" is saved. The agent's session isn't available to hear it; restart the session (/restart) to start the extra with it.`,
          });
        })());
        return { ok: true, status: 200, path: null, done };
      }

      const file = fileLifecycle(secretId, path, now());

      const done = track((async () => {
        await closeItem(record, 'answered', `Submitted at ${new Date(now()).toISOString()}.`);
        const handedOver = await tell(record, {
          text: `🔐 Secret "${record.label}" submitted — read it from ${path}`,
          preview: `🔐 ${record.label} submitted`,
          resumeNotice: RESUME_NOTICE_SUBMITTED,
          // Deliberately names neither the path nor anything that could read
          // as the agent's own turn: this is the journal telling the USER the
          // handoff failed, and the path would be a durable, mirrored record
          // of where a live credential is sitting.
          undeliverable: `Couldn't deliver the secret to the agent — the session isn't available. The value you submitted is saved and will be deleted in an hour; ask the agent to request it again.`,
        });
        if (handedOver) file.watch(record.roomId);
        else file.undelivered();
      })());

      return { ok: true, status: 200, path, done };
    },

    // Whether a request can still be answered. Says nothing else: no label,
    // no room, no path.
    isPending(secretId) {
      return pending.has(secretId);
    },

    // TEST-ONLY. Nothing in index.js calls this, and it deliberately returns
    // only what is already on disk, so it cannot become a leak even if
    // something later does.
    peekForTest(secretId) {
      const r = pending.get(secretId);
      return r ? persistable(r) : null;
    },

    // Await whatever background item/turn work is outstanding.
    settled() {
      return Promise.all([...inFlight]);
    },
  };
}
