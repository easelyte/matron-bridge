// Journal media input orchestration: fetch a client-sent file/image/voice-note
// blob back OUT of the journal blob store and feed it to the claude session:
// voice notes are transcribed and injected as if the user had typed them,
// images/files are saved to the same
// per-session location and attached to the next prompt. Pure orchestration
// with every I/O boundary injected (fetchMedia, transcribe, the save/build and
// inject sinks), so it's unit-testable without a real journal server, whisper,
// or claude session — in the same factory style as createJournalInputConsumer
// and createJournalPublisher.
//
// Contract: the returned routeMedia NEVER throws or rejects. The journal input
// consumer calls it fire-and-forget from inside its own try/catch, but that
// catch is synchronous and can't observe an async rejection, so everything is
// swallowed here. A failed / oversized / unresolvable fetch, or a failed
// transcription, logs and drops — it never injects an unresolvable placeholder
// into the prompt (the brief's explicit rule).

import { userMessageCause, mergeInputCauses } from './turn-cause.js';

// Image types claude can see (inline or with Read); the same set as
// lib/inline-image.js. Decides what a can't-see-it notice suggests.
const INLINE_READABLE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

// How a voice note's transcript is packaged for the agent: the label is
// transport packaging, not part of what the user said.
export const VOICE_NOTE_PREFIX = '[Voice note transcription]:';

// Whisper ran and heard no words: the recording itself was silent or empty.
export const EMPTY_VOICE_NOTICE = "🎤 That voice note had no words in it (silent or too short), so it wasn't delivered. Please record it again.";
// The journal's transcriber gave up twice (at upload, and again when this
// bridge asked it to retry) and this box has no whisper of its own.
export const JOURNAL_FAILED_NOTICE = "🎤 The journal couldn't transcribe that voice note, so it wasn't delivered. This usually means the recording was silent or too short. Please record it again.";
// No transcriber could be reached for this note: the journal has none (or is
// too old to be asked again) and this box has no whisper. The setup script is
// named without a path because only the operator knows where the checkout
// lives. `dependency` is what is missing, as lib/transcribe.js names it.
export function installHintNotice(dependency = 'whisper.cpp') {
  return `🎤 Voice-note transcription isn't set up on this box (${dependency} missing), so that note wasn't delivered. Run \`setup/install-whisper.sh\` in the matron-bridge checkout to enable it.`;
}

// The journal took the note but didn't finish in time (still pending after
// every wait — a long note on its whisper fallback), or was too busy to queue
// the retry. Nothing is missing on this box, so the install hint would be
// wrong; a later or shorter re-send is the fix.
export const JOURNAL_BUSY_NOTICE = "🎤 The journal was still transcribing that voice note when time ran out, so it wasn't delivered. It may still be working: please send it again in a couple of minutes, or split a long note into shorter ones.";

// How long each extra wait on the journal is, in seconds, while it is still
// working (see journalTranscript for how many: at most three for a voice note
// on a box without whisper, since the journal's whisper fallback can take a
// couple of minutes).
export const JOURNAL_RETRY_WAIT_S = 30;

// The narration a video's frames are delivered with: the journal's (from the
// router: [{start, text}] or null), else this box's whisper — only when it is
// installed and the recording has an audio stream (mic-off screen recordings,
// the common case, have none). Best-effort: a whisper failure loses the
// narration, never the frames. Never throws; null means no narration.
export async function chooseNarration({ journalNarration = null, hasAudio, hasLocalWhisper, transcribeSegments, log = console } = {}) {
  if (journalNarration !== null) return journalNarration;
  let installed;
  try { installed = hasLocalWhisper() === true; } catch { installed = false; }
  if (!hasAudio || !installed) return null;
  try {
    return await transcribeSegments();
  } catch (e) {
    try { log.warn(`[journal-media] video narration transcription failed: ${e && e.message} — delivering frames without it`); } catch { /* logging must never throw */ }
    return null;
  }
}

export function createJournalMediaRouter({
  // async (blobRef) -> { buffer, contentType } | null. index.js wires
  // journalPublisher.fetchMedia, which already fails open (null on any error,
  // including an over-cap blob) and never throws.
  fetchMedia,
  // (session) -> release. Counts a media frame (and an open batch) as input in
  // flight until it settles, so a restart does not drop it. index.js wires
  // beginInflightInput.
  beginInput = () => () => {},
  // async (buffer, mime) -> transcript string. index.js wires transcribeAudio.
  transcribe,
  // async (blobRef, { waitS }?) -> {status, transcript?, segments?} | null.
  // The words the journal has for a voice note or video it transcribed at
  // upload. Asked first for a declared-audio voice note and for every video; the
  // first ask passes no options (the publisher's default wait), the follow-up
  // waits pass { waitS: JOURNAL_RETRY_WAIT_S }. A video is GET only (never
  // retried through requestTranscript). null means no journal answer at all
  // (older journal, network error). Optional: unwired means the journal is
  // never asked. index.js wires journalPublisher.fetchTranscript.
  fetchTranscript = null,
  // async (blobRef) -> same shape as fetchTranscript | null. Asks the journal
  // to transcribe a voice note again (a 'none' or 'failed' one is queued and
  // answers 'pending'; at its caps it answers {status:'none', reason:'busy'}).
  // null is an older journal without the route (404) or a network failure:
  // the journal can't be asked again. Never used for a video. Optional.
  // index.js wires journalPublisher.requestTranscript.
  requestTranscript = null,
  // () -> boolean. Whether this box has whisper installed (model file + CLI).
  // Local transcription — `transcribe` above, and the video narration pass in
  // index.js (chooseNarration) — runs only when this is true; a bridge never
  // installs whisper itself. Defaults to false: local whisper is an opt-in
  // fallback.
  hasLocalWhisper = () => false,
  // (session, { buffer, mime, isImage, name, dims }) -> content blocks[] or a
  // promise of them (the inline-image downscale step is async). Also accepts
  // { blocks, cleanup }: cleanup removes the saved file and is called when the
  // blocks are never delivered, or handed to the queue entry when they are queued. The
  // save-to-disk + inline-block builder that index.js supplies.
  buildSavedBlocks,
  // async (session, { buffer, mime, name, caption, narration }) -> content
  // blocks[] | { blocks, cleanup } | null. Extracts key frames from a video and builds the
  // frames-on-disk user turn (claude Reads frames lazily). narration is the
  // journal's timestamped transcript of the video's audio as
  // [{ start (seconds), text }], or null when the journal had none — then the
  // builder may run local whisper itself, but only when hasLocalWhisper().
  // Optional: unwired, or a null / thrown result, routes the video through
  // the plain file path instead — the raw bytes still reach claude, just
  // without stills. index.js wires the lib/video-frames.js extraction.
  buildVideoBlocks = null,
  // (session, text, { causes }?) -> boolean. Inject a plain user turn
  // (voice-note transcript). index.js wires sendTextToSession (mirrors into
  // the journal). `causes` (lib/turn-cause.js) names the user's message(s)
  // that started the turn; the third argument is omitted when there are none.
  injectText,
  // (session, blocks, { causes }?) -> boolean. Inject media content blocks WITHOUT
  // re-mirroring into the journal (the client's own file/image event is
  // already there). index.js wires sendToSession(..., {skipJournalMirror:true}).
  injectBlocks,
  // (session, text) -> void. Publish a voice note's transcript into the
  // journal as the user's words, WITHOUT injecting anything. Used when the
  // transcript rides in a combined injection (with the typed caption and/or a
  // batch's attachments) that goes through injectBlocks, which never mirrors:
  // only the transcript is mirrored, because the caption is already on the
  // client's own event. index.js wires journalPublishUserItem(publishText).
  // Optional: unwired, the combined path simply doesn't mirror.
  mirrorText = null,
  // async (session, {blocks, mirrorToJournal, preview, fullText, cause?}) -> void. Queue a
  // PREPARED media injection while the session is busy, instead of injecting
  // it immediately — the same contract journal TEXT honors
  // (a mid-turn send must land in session.queuedMessages and flush at turn
  // end, never race the running turn). Only consulted when session.busy;
  // without this seam wired, media always injects immediately (the pre-queue
  // behavior). index.js wires journalQueueMedia, which pushes onto
  // session.queuedMessages and posts the shared "📨 Queued" tile. fullText
  // defines the structured card item: the voice-note injected string for
  // audio, and the filename/preview for file and image media (which have no
  // separate full text). blocks is
  // fetched/transcribed/built eagerly here, before queueing, so flush is a
  // plain re-send with no deferred I/O. mirrorToJournal distinguishes the two
  // entry shapes: a voice-note transcript IS journal-mirrored on flush
  // (matching the immediate sendTextToSession), a saved file/image is NOT (the
  // client's own event is already in the journal).
  queueMedia = null,
  // Required: true only for the current live session, checked after async work.
  isCanonicalSession,
  // Replacement may proceed after this window without a newly arriving frame.
  inflightGateMs = 30_000,
  now = () => Date.now(),
  // (convoId, body) -> void. A journal-side assistant notice for the
  // undeliverable cases. index.js wires journalPublishNotice.
  publishNotice,
  // How long an incomplete multi-attachment batch may sit quiet (no new
  // frame deposited) before what HAS arrived is delivered anyway. The app
  // uploads a batch's files sequentially and stops at the first failure, so
  // a batch can genuinely never complete — this is the ceiling on how long
  // the delivered part waits for the part that isn't coming. Generous
  // because the gap between frames is a whole file upload (cellular, big
  // originals); an expired window degrades to the pre-batching behavior
  // (each fragment delivered separately), never to loss.
  batchQuietMs = 90_000,
  // (session) -> void. Called when a conversation's last frame or open batch
  // in flight has settled, whichever way it ended: a single frame, a
  // completed batch, or an incomplete one delivered by its quiet timer.
  // index.js uses it to flush a queue that was waiting for attachments.
  onIdle = null,
  log = console,
} = {}) {
  if (typeof isCanonicalSession !== 'function') {
    throw new TypeError('isCanonicalSession must be a function');
  }
  function warn(msg) {
    try { log.warn(msg); } catch { /* logging must never throw */ }
  }

  function localWhisper() {
    try { return hasLocalWhisper() === true; } catch { return false; }
  }

  // Each journal call resolves an answer or null and never throws: a throw
  // is treated as no answer.
  async function askJournal(fn, blobRef, opts) {
    if (typeof fn !== 'function') return null;
    try {
      const answer = await (opts ? fn(blobRef, opts) : fn(blobRef));
      return answer && typeof answer.status === 'string' ? answer : null;
    } catch {
      return null;
    }
  }

  // The journal's last word on a blob: GET (the publisher's default wait); a
  // 'pending' answer (the upload-time job is still running) waits up to
  // max(1, waits) more times — the same patience a retry gets. With `retry`,
  // 'failed' / 'none' POSTs a retry and, when the journal queued it, waits up
  // to `waits` more times while it answers 'pending'. Both phases share one
  // budget of waits + 1 extra waits, so the worst case stays
  // 20 + (waits + 1) * 30 s (no whisper: ~110 s). Without `retry` (a video)
  // it is GET only. Returns
  //   { state: 'done', answer }  — the journal transcribed it (words may be empty)
  //   { state: 'failed' }        — it failed (for a voice note: again, after the retry)
  //   { state: 'busy' }          — it took the job but is still working after
  //                                every wait, or was too busy to queue the retry
  //   { state: 'none' }          — it has nothing (no transcriber)
  //   { state: 'absent' }        — no answer to the first GET, or to the
  //                                retry POST (older journal: 404); a wait
  //                                that drops after a 'pending' is 'busy'
  // 'failed' means the journal really did try twice; a failure it was never
  // asked to retry is 'absent', so a box without whisper is told how to
  // install it rather than to re-record.
  async function journalTranscript(blobRef, { waits, retry }) {
    let budget = waits + 1;
    let answer = await askJournal(fetchTranscript, blobRef);
    if (!answer) return { state: 'absent' };
    for (let i = 0; i < Math.max(1, waits) && answer.status === 'pending'; i++) {
      answer = await askJournal(fetchTranscript, blobRef, { waitS: JOURNAL_RETRY_WAIT_S });
      budget -= 1;
      // The journal answered 'pending' a moment ago, so a wait that comes
      // back empty (it restarted, a proxy dropped the hold) means it was
      // working on the note: busy, not "no journal".
      if (!answer) return { state: 'busy' };
    }
    if (retry && (answer.status === 'failed' || answer.status === 'none')) {
      answer = await askJournal(requestTranscript, blobRef);
      if (!answer) return { state: 'absent' };
      // Only a queued retry ('pending') is worth waiting on: one the journal
      // could not queue ('none', its caps are full) won't turn into words.
      if (answer.status === 'none' && answer.reason === 'busy') return { state: 'busy' };
      for (let i = 0; i < Math.min(waits, budget) && answer.status === 'pending'; i++) {
        answer = await askJournal(fetchTranscript, blobRef, { waitS: JOURNAL_RETRY_WAIT_S });
        if (!answer) return { state: 'busy' }; // as above: it had queued the retry
      }
    }
    if (answer.status === 'done') return { state: 'done', answer };
    if (answer.status === 'failed') return { state: 'failed' };
    if (answer.status === 'pending') return { state: 'busy' };
    return { state: 'none' };
  }

  // A voice note's words via the journal: { words, state } with words the
  // trimmed transcript ('' when there are none). A box with whisper gives the
  // journal one wait, not two (pending at upload, or after a retry): a second
  // wait would only hold the note (and the convo's later attachments) for
  // something whisper here can do itself. A box without whisper has nothing
  // else, so it waits twice.
  async function journalWords(blobRef) {
    const waits = localWhisper() ? 1 : 2;
    const { state, answer } = await journalTranscript(blobRef, { waits, retry: true });
    const words = state === 'done' && typeof answer.transcript === 'string' ? answer.transcript.trim() : '';
    return { words, state };
  }

  // A video's narration via the journal: [{start, text}] (seconds) or null.
  // GET only, never a retry: the journal's own transcriber chain already fell
  // back once, and a failed video is almost always one with no audio, so a
  // retry would only hold the frames back. null leaves the narration to
  // chooseNarration (local whisper, only where installed).
  async function journalNarration(blobRef) {
    const { state, answer } = await journalTranscript(blobRef, { waits: 0, retry: false });
    if (state !== 'done' || !Array.isArray(answer.segments)) return null;
    const narration = answer.segments
      .filter((seg) => seg && Number.isFinite(seg.start_ms) && typeof seg.text === 'string' && seg.text.trim())
      .map((seg) => ({ start: seg.start_ms / 1000, text: seg.text.trim() }));
    // An empty list is the journal saying it heard nothing; a non-empty one
    // with nothing readable in it is an unknown, so leave it to
    // chooseNarration (null) rather than suppress a local narration.
    if (answer.segments.length && !narration.length) return null;
    return narration;
  }

  // The notice for a voice note no transcriber turned into words, on a box
  // without local whisper, from what the journal said.
  function noWordsNotice(journalState) {
    if (journalState === 'failed') return JOURNAL_FAILED_NOTICE;
    if (journalState === 'done') return EMPTY_VOICE_NOTICE;
    if (journalState === 'busy') return JOURNAL_BUSY_NOTICE;
    return installHintNotice();
  }

  // A prepared injection queues (rather than injects now) only when the
  // session is mid-turn AND a queueMedia sink is wired. Read at DELIVERY time —
  // after the (async) fetch/transcribe/build — so a turn that ended while we
  // were fetching correctly injects immediately instead of queueing forever.
  function shouldQueue(session) {
    // A Codex steer still waiting for its answer holds input like a turn.
    return typeof queueMedia === 'function' && !!(session && (session.busy || session._codexSteerPending))
      && session.alive !== false && !session._autoStopped;
  }

  // The whole batch is one message. Keep private timing beside its causes,
  // outside the content used for previews and transcript mirroring.
  function delivery(causes, note) {
    if (!causes && !note) return undefined;
    return { causes, ...(note && { note }) };
  }

  const sendBlocks = (session, blocks, meta) => meta ? injectBlocks(session, blocks, meta) : injectBlocks(session, blocks);
  const sendWords = (session, text, meta) => meta ? injectText(session, text, meta) : injectText(session, text);

  function queueEntry(session, entry, meta) {
    return queueMedia(session, meta ? { ...entry, cause: meta.causes, ...(meta.note && { note: meta.note }) } : entry);
  }

  // Per-conversation promise chains: each frame's fetch/inject runs only
  // after the previous one for that convo settled, so attachments sent in
  // quick succession reach claude (or the busy queue) in journal order
  // rather than fetch-completion order. Entries never reject (routeOne
  // catches everything), and a settled chain removes itself so the map
  // doesn't grow with dead convos.
  const chains = new Map();
  const preparing = new Map();
  const conversation = (session) => session?.journalConvoId || session?.claudeSessionId;

  // Count queued frames and incomplete batches, with a bounded replacement gate.
  function beginPreparation(session) {
    const key = conversation(session);
    const state = preparing.get(key) || { count: 0, since: 0 };
    state.count += 1;
    state.since = now();
    preparing.set(key, state);
    let finishInput;
    try { finishInput = beginInput(session); } catch { finishInput = null; }
    return () => {
      state.count -= 1;
      if (!state.count) preparing.delete(key);
      finishInput?.();
      if (!state.count && typeof onIdle === 'function') {
        try { onIdle(session); } catch (e) { warn(`[journal-media] onIdle failed: ${e && e.message}`); }
      }
    };
  }

  function canDeliver(session) {
    if (isCanonicalSession(session)) return true;
    publishNotice(conversation(session), "Couldn't deliver that attachment — the session ended before it was ready.");
    return false;
  }


  function cleanupParts(parts) {
    for (const part of parts) {
      try { part?.cleanup?.(); } catch { /* best-effort disk cleanup */ }
    }
  }

  // --- multi-attachment batches ------------------------------------------
  // The composer stamps every attachment of a >1 send with the same
  // batch_id (payload batch_id/batch_index/batch_total, folded into
  // media.batch by the input router). Without gathering, the first image
  // injects and STARTS a turn, so the rest arrive to a busy session and
  // sit in the queue until turn end — the user sent one message, claude
  // got a photo and a delayed context-free follow-up. Frames sharing a
  // batch_id are collected here and delivered as ONE injection (caption
  // first — it rides on index 1) once all batch_total frames have settled,
  // or after batchQuietMs of silence for a batch that will never complete.
  //
  // Keyed convo|id so batches never mix across conversations. An entry
  // holds one slot per settled frame: {blocks, name} for a built
  // file/image, {blocks, name, mirror} for a voice note (its typed caption
  // and transcript as text blocks; mirror is the transcript the journal
  // gets once the batch is delivered), null for a frame that failed with
  // nothing to say (its own notice already published) — every terminal
  // outcome deposits exactly once, so completion is simply deposits ===
  // total.
  const batches = new Map();
  const BATCH_TOTAL_MAX = 25;
  // Batches already delivered (complete, or partial via the quiet window),
  // remembered briefly so a straggler — a frame whose siblings were already
  // flushed, or a cursor-replayed frame after completion — takes the
  // IMMEDIATE per-frame path instead of opening a fresh gather that can
  // never reach its total and would sit out another whole quiet window.
  // Pruned by age (10 quiet windows) on every touch and hard-capped, so a
  // long-lived bridge can't grow it without bound.
  const finalized = new Map(); // key -> finalized-at ms (insertion-ordered)
  const FINALIZED_KEEP_MAX = 500;

  function pruneFinalized(now) {
    const ttl = batchQuietMs * 10;
    for (const [k, ts] of finalized) {
      if (now - ts > ttl) finalized.delete(k);
    }
    while (finalized.size > FINALIZED_KEEP_MAX) {
      finalized.delete(finalized.keys().next().value);
    }
  }

  // The frame's batch tag, or null for anything malformed — an untagged or
  // unparseable frame simply takes the immediate per-frame path, which is
  // always safe (it's the pre-batching behavior).
  function batchTagOf(media) {
    const b = media && media.batch;
    if (!b || typeof b.id !== 'string' || !b.id) return null;
    if (!Number.isInteger(b.total) || b.total < 2 || b.total > BATCH_TOTAL_MAX) return null;
    if (!Number.isInteger(b.index) || b.index < 1 || b.index > b.total) return null;
    return b;
  }

  // A structural key, not string concatenation: neither a convo id nor a
  // batch id can collide two batches by containing the would-be delimiter.
  function batchKey(session, tag) {
    return JSON.stringify([(session && session.claudeSessionId) || 'unknown', tag.id]);
  }

  // (Re)arms the quiet timer toward entry.quietDeadline — but only when the
  // batch is truly quiet: no frame in flight (holds), something gathered,
  // and completion still pending. The deadline outlives timer park/re-arm
  // cycles so a held frame's processing time never EXTENDS the window a
  // replayed duplicate would otherwise reset.
  function armQuietTimer(key, entry) {
    if (entry.holds > 0 || entry.timer) return;
    if (!entry.items.size || entry.items.size >= entry.expected) return;
    const delay = Math.max(0, entry.quietDeadline - Date.now());
    entry.timer = setTimeout(() => {
      batches.delete(key);
      finalized.set(key, Date.now());
      finalizeBatch(entry.session, entry, { partial: true });
    }, delay);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  // Marks a batch-tagged frame as IN FLIGHT for the whole of its routeOne
  // processing (fetch, transcode, frame extraction, narration). The quiet
  // window exists to bound how long gathered frames wait for an upload that
  // may never come — but a frame being processed HAS arrived, so its
  // processing time must not count as silence. Without this, a sibling's
  // 90s timer races a video's ffmpeg+whisper pass (up to 120s+): the timer
  // finalizes a partial batch and the video then lands as the separate turn
  // batching was built to prevent. Parks any running timer; the paired
  // releaseBatchSlot re-arms it toward the surviving deadline. Every step of
  // the processing pipeline carries its own timeout (fetch, ffmpeg's 120s
  // exec ceiling, whisper), so a hold is always released in bounded time.
  //
  // No-ops for a finalized batch or a conflicting total — those frames route
  // per-frame and must not disturb the open gather's window.
  function holdBatchSlot(session, tag) {
    const key = batchKey(session, tag);
    if (finalized.has(key)) return;
    let entry = batches.get(key);
    if (entry && entry.expected !== tag.total) return;
    if (!entry) {
      entry = { expected: tag.total, items: new Map(), timer: null, holds: 0, quietDeadline: 0, session, finishPreparation: beginPreparation(session) };
      batches.set(key, entry);
    }
    entry.session = session;
    entry.holds += 1;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  // The paired release: the frame settled (deposited, or bailed to the
  // per-frame path). Once nothing is in flight the quiet window resumes —
  // the hold is a pause, never a hole that could stall an incomplete batch
  // forever. An entry that gathered nothing is dropped so a frame that never
  // deposited (its batch finalized mid-flight) can't leak an empty gather.
  function releaseBatchSlot(session, tag) {
    const key = batchKey(session, tag);
    const entry = batches.get(key);
    if (!entry || entry.holds <= 0) return;
    entry.holds -= 1;
    if (entry.holds > 0) return;
    if (!entry.items.size) {
      batches.delete(key);
      entry.finishPreparation();
      return;
    }
    armQuietTimer(key, entry);
  }

  // Records one settled frame. Runs inside the per-convo chain (routeOne),
  // so deposits for one convo never race each other; the frame that
  // completes the batch finalizes it in its own chain slot, keeping the
  // combined injection ordered against surrounding journal input.
  //
  // Resolves true when the frame joined a gather (delivery is now the
  // batch's job), false when it must NOT gather — its batch already
  // delivered, or its metadata conflicts with the open entry — and the
  // caller should fall back to the immediate per-frame path.
  function depositBatchItem(session, tag, item) {
    const key = batchKey(session, tag);
    const now = Date.now();
    pruneFinalized(now);
    if (finalized.has(key)) return Promise.resolve(false);
    let entry = batches.get(key);
    if (entry && entry.expected !== tag.total) {
      // Conflicting totals for one batch id is a malformed client — don't
      // let it redefine completion for frames already gathered. This frame
      // goes per-frame; the open entry keeps its own contract (and the
      // quiet window if the rest never comes).
      warn(`[journal-media] batch total conflict (${tag.total} vs ${entry.expected}) — routing frame per-frame`);
      return Promise.resolve(false);
    }
    if (!entry) {
      entry = { expected: tag.total, items: new Map(), timer: null, holds: 0, quietDeadline: 0, session, finishPreparation: beginPreparation(session) };
      batches.set(key, entry);
    }
    // Keep the first deposit for an index — a redelivered frame (cursor
    // replay) must not double its blocks into the prompt. And a duplicate
    // must not touch the quiet deadline either: the window measures silence
    // in NEW frames, so replayed duplicates restarting it could postpone a
    // partial delivery indefinitely. The first copy already joined the
    // gather, so the duplicate is simply consumed.
    if (entry.items.has(tag.index)) {
      cleanupParts([item]);
      return Promise.resolve(true);
    }
    entry.session = session;
    entry.items.set(tag.index, item);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.items.size >= entry.expected) {
      batches.delete(key);
      finalized.set(key, now);
      return finalizeBatch(session, entry, { partial: false }).then(() => true);
    }
    // A NEW frame restarts the quiet window from now. The depositing frame
    // usually still holds its in-flight slot, so armQuietTimer is a no-op
    // here and the paired releaseBatchSlot starts the timer moments later.
    entry.quietDeadline = now + batchQuietMs;
    armQuietTimer(key, entry);
    return Promise.resolve(true);
  }

  // Delivers everything a batch gathered as one injection. Never throws
  // (it's also a timer callback): failures warn + notice, matching
  // routeOne's contract.
  async function finalizeBatch(session, entry, { partial }) {
    let retained = false;
    const parts = [...entry.items.keys()].sort((a, b) => a - b)
      .map((i) => entry.items.get(i))
      .filter(Boolean);
    try {
      const convoId = conversation(session);
      if (!canDeliver(session)) return;
      if (partial) {
        warn(`[journal-media] batch incomplete after quiet window for convo=${convoId} `
          + `(${entry.items.size}/${entry.expected} frames) — delivering what arrived`);
      }
      const blocks = parts.flatMap((p) => p.blocks);
      // Nothing deliverable (every frame failed): the per-frame paths
      // already published their notices — done.
      if (!blocks.length) return;
      const names = parts.map((p) => p.name);
      const preview = names.length === 1 ? names[0] : `${names.length} attachments`;
      const fullText = names.join(', ');
      // A voice note's transcript rides in the combined blocks; the journal
      // gets just the transcript as the user's words once it is delivered.
      const mirrors = parts.map((p) => p.mirror).filter(Boolean);
      // One cause per delivered frame, including frames without a journal ref.
      const meta = delivery(mergeInputCauses(parts.map(p => p.meta?.causes)), parts.find(p => p.meta?.note)?.meta.note);
      if (shouldQueue(session)) {
        // One queued entry for the whole batch — a single "📨 Queued" tile,
        // and the combined blocks stay together through the turn-end flush.
        await queueEntry(session, {
          blocks,
          mirrorToJournal: false,
          preview,
          fullText,
          cleanup: () => cleanupParts(parts),
        }, meta);
        retained = true;
        mirrorAll(session, mirrors);
        return;
      }
      if (!sendBlocks(session, blocks, meta)) {
        publishNotice(convoId, "Couldn't deliver those attachments — the session isn't available.");
        return;
      }
      retained = true;
      mirrorAll(session, mirrors);
    } catch (e) {
      warn(`[journal-media] finalizeBatch threw: ${e && e.message}`);
      try {
        const convoId = conversation(session);
        if (convoId) publishNotice(convoId, "Couldn't deliver those attachments to claude.");
      } catch { /* notices must never mask the original failure */ }
    } finally {
      if (!retained) cleanupParts(parts);
      entry.finishPreparation();
    }
  }

  function routeMedia(session, media, ctx = {}) {
    const key = conversation(session);
    const finish = beginPreparation(session);
    const prev = chains.get(key) || Promise.resolve();
    const run = prev.then(() => routeOne(session, media, ctx)).finally(finish);
    chains.set(key, run);
    run.then(() => { if (chains.get(key) === run) chains.delete(key); });
    return run;
  }

  routeMedia.hasInflightMedia = (session) => {
    const state = preparing.get(conversation(session));
    return !!state && now() - state.since < inflightGateMs;
  };

  // The words of one voice note, for a caller that makes its own turn of
  // them: the journal's, or this box's whisper. '' when there are none.
  routeMedia.voiceWords = async (blobRef, mime) => {
    const { words } = typeof fetchTranscript === 'function' ? await journalWords(blobRef) : { words: '' };
    if (words || !localWhisper()) return words;
    try {
      const fetched = await fetchMedia(blobRef);
      return fetched?.buffer ? String(await transcribe(fetched.buffer, mime) ?? '').trim() : '';
    } catch (e) {
      warn(`[journal-media] voice-note transcription failed: ${e && e.message}`);
      return '';
    }
  };

  function mirrorAll(session, texts) {
    if (typeof mirrorText !== 'function') return;
    for (const text of texts) {
      try { mirrorText(session, text); } catch (e) { warn(`[journal-media] transcript mirror failed: ${e && e.message}`); }
    }
  }

  // Every terminal outcome of a voice note — its words, or null when the
  // fetch/transcription failed (that path already published its notice).
  //
  // A plain voice note (no caption, no batch) is delivered exactly as it
  // always was. A voice note sent with the composer's draft carries the typed
  // text as its caption and/or rides in a batch with the staged attachments:
  // then the typed text and the transcript become text blocks, in that order,
  // delivered as one injection — or deposited in the batch slot so the whole
  // message is one turn. The typed text survives a failed transcription.
  async function settleVoice(session, transcript, { convoId, caption, batch, meta }) {
    if (!canDeliver(session)) {
      if (batch) await depositBatchItem(session, batch, null);
      return;
    }
    const injected = transcript ? `${VOICE_NOTE_PREFIX} ${transcript}` : null;
    if (!caption && !batch) {
      if (transcript) await deliverTranscript(session, transcript, { convoId, meta });
      return;
    }
    const blocks = [];
    if (caption) blocks.push({ type: 'text', text: caption });
    if (injected) blocks.push({ type: 'text', text: injected });
    if (batch) {
      const gathered = await depositBatchItem(session, batch,
        blocks.length ? { blocks, name: 'voice note', mirror: injected, meta } : null);
      if (gathered) return;
    }
    if (!blocks.length) return;
    if (shouldQueue(session)) {
      const said = transcript || caption;
      const preview = `🎤 ${said.length > 40 ? `${said.slice(0, 37)}…` : said}`;
      await queueEntry(session, {
        blocks,
        mirrorToJournal: false,
        preview,
        fullText: blocks.map((b) => b.text).join('\n\n'),
      }, meta);
      mirrorAll(session, injected ? [injected] : []);
      return;
    }
    if (!sendBlocks(session, blocks, meta)) {
      publishNotice(convoId, "Couldn't deliver that voice note — the session isn't available.");
      return;
    }
    mirrorAll(session, injected ? [injected] : []);
  }

  // A voice note's words reach claude as if the user had typed them — the
  // same wording whether they were transcribed here or by the journal at
  // upload.
  async function deliverTranscript(session, transcript, { convoId, meta }) {
    if (!canDeliver(session)) return;
    const injected = `${VOICE_NOTE_PREFIX} ${transcript}`;
    if (shouldQueue(session)) {
      // Queue exactly like a busy-time text send: a plain text block that
      // DOES mirror into the journal on flush (mirrorToJournal), matching
      // the immediate injectText/sendTextToSession below.
      const preview = transcript.length > 40 ? `${transcript.slice(0, 37)}…` : transcript;
      const blocks = [{ type: 'text', text: injected }];
      await queueEntry(session, {
        blocks,
        mirrorToJournal: true,
        preview: `🎤 ${preview}`,
        fullText: blocks[0].text,
      }, meta);
      return;
    }
    if (!sendWords(session, injected, meta)) {
      publishNotice(convoId, "Couldn't deliver that voice note — the session isn't available.");
    }
  }

  async function routeOne(session, media, ctx = {}) {
    // Resolved before the try so the catch can still mark the frame settled
    // for its batch — a throw that skipped the deposit would stall the
    // batch's remaining frames until the quiet window.
    const batch = batchTagOf(media);
    // Hold the batch open for the whole of this frame's processing: an
    // arrived frame is never "quiet", however long its fetch / transcription
    // / video frame extraction takes (see holdBatchSlot).
    if (batch) holdBatchSlot(session, batch);
    let saved = null;
    let retained = false;
    try {
      if (!canDeliver(session)) {
        if (batch) await depositBatchItem(session, batch, null);
        return;
      }
      const { type, blobRef, contentType, name, dims, caption, as_file } = media || {};
      const convoId = conversation(session);
      // What starts the turn this frame lands in: the user's message, named
      // by the JOURNAL convo id and frame seq the input router passes (not
      // the session id above). Unknown seq -> no cause, never a guessed one.
      const causes = ctx.seq != null && ctx.convoId ? [userMessageCause(ctx.convoId, ctx.seq)] : null;
      // Picked audio files must reach the agent as attachments. Only an
      // explicit as_file:true changes the legacy voice-note routing; neither
      // the filename nor an empty transcript tells us how a client sent it.
      // Check the fetched type again below for audio not declared up front.
      const declaredAudio = as_file !== true && typeof contentType === 'string' && contentType.startsWith('audio/');

      const meta = delivery(causes, ctx.note);
      const voiceCtx = { convoId, caption, batch, meta };

      // The journal is the transcriber: it usually has the words already
      // (transcribed at upload), and is asked to try again when it has none
      // (journalWords). Then there is no audio to fetch and no whisper to run
      // here. journalState remembers what it said, so the notice below can
      // tell "the journal tried twice" from "no transcriber anywhere".
      let journalState = 'absent';
      if (declaredAudio && typeof fetchTranscript === 'function') {
        const fromJournal = await journalWords(blobRef);
        if (fromJournal.words) {
          await settleVoice(session, fromJournal.words, voiceCtx);
          return;
        }
        journalState = fromJournal.state;
      }
      // No words from the journal and no whisper here: nothing would use the
      // audio, so don't fetch it. (The typed caption still goes through.)
      if (declaredAudio && !localWhisper()) {
        warn(`[journal-media] no transcript for convo=${convoId} blob_ref=${blobRef} (journal: ${journalState}, no local whisper) — dropping`);
        publishNotice(convoId, noWordsNotice(journalState));
        await settleVoice(session, null, voiceCtx);
        return;
      }

      const fetched = await fetchMedia(blobRef);
      if (!fetched || !fetched.buffer) {
        // fetchMedia already warned with the specifics (HTTP status, over-cap,
        // network error). Drop — never inject an unresolvable placeholder into
        // the prompt (brief's rule). But DO tell the user, mirroring the
        // transcription-failure path's publishNotice: the room already shows a
        // success-style "sent a file" echo, so without this the attachment
        // silently never reaches claude with no hint why.
        warn(`[journal-media] fetch returned nothing for convo=${convoId} blob_ref=${blobRef} — dropping`);
        const failLabel = declaredAudio ? 'voice note' : (type === 'image' ? 'image' : 'attachment');
        publishNotice(convoId, `Couldn't fetch that ${failLabel} — it wasn't delivered to claude.`);
        // Settle the slot so the rest of the batch doesn't wait out the
        // quiet window for a frame that already failed. A voice note's typed
        // caption still goes through.
        if (declaredAudio) await settleVoice(session, null, voiceCtx);
        else if (batch) await depositBatchItem(session, batch, null);
        return;
      }
      if (!canDeliver(session)) {
        if (batch) await depositBatchItem(session, batch, null);
        return;
      }
      const { buffer } = fetched;
      // Identify audio when EITHER the frame's declared type or the store's
      // fetched type says audio — a client that uploads with a generic
      // application/octet-stream must not shadow an audio/* blob (and vice
      // versa), or the voice note gets saved as a file instead of
      // transcribed. Keep the audio mime even for an explicitly picked file.
      const audioMime = [contentType, fetched.contentType]
        .find((t) => typeof t === 'string' && t.startsWith('audio/'));
      const mime = audioMime || contentType || fetched.contentType || 'application/octet-stream';

      if (audioMime && as_file !== true) {
        // Voice note: transcribe and inject the transcript as if the user had
        // typed it.
        //
        // An audio frame inside a batch (the composer's draft sent with a
        // voice note, or a memo staged alongside images) deposits its words
        // in its slot, so the whole message reaches claude as one turn;
        // settleVoice settles the slot at every exit below.
        //
        // Local whisper only where it is installed: an audio blob only the
        // store called audio (the journal was never asked) on a box without
        // it gets the same notice as a declared one.
        if (!localWhisper()) {
          warn(`[journal-media] no local whisper for convo=${convoId} blob_ref=${blobRef} (journal: ${journalState}) — dropping`);
          publishNotice(convoId, noWordsNotice(journalState));
          await settleVoice(session, null, voiceCtx);
          return;
        }
        let transcript;
        try {
          transcript = await transcribe(buffer, mime);
        } catch (e) {
          warn(`[journal-media] voice-note transcription failed for convo=${convoId}: ${e.message}`);
          // "Something is missing" and "this audio didn't transcribe" both
          // arrive here, and only the first is something the operator can act
          // on. transcribe.js tags the gap with TRANSCRIBE_UNAVAILABLE (whisper
          // is present by now, so it is usually ffmpeg).
          //
          // When the journal already failed on this note twice, the missing
          // local piece is beside the point: the journal reports only
          // 'failed', and its usual cause is a recording that is silent or a
          // fraction of a second long, so ask for it again instead. whisper
          // hearing no words (TRANSCRIBE_EMPTY) is the recording's fault too,
          // and gets the same ask as an empty result below.
          const unavailable = e?.code === 'TRANSCRIBE_UNAVAILABLE';
          // The journal having heard no words ('done', empty) makes the note
          // empty whatever is missing here.
          publishNotice(convoId, e?.code === 'TRANSCRIBE_EMPTY' || (unavailable && journalState === 'done')
            ? EMPTY_VOICE_NOTICE
            : unavailable && journalState === 'failed'
              ? JOURNAL_FAILED_NOTICE
              : unavailable
                ? installHintNotice(e.dependency)
                : '🎤 Could not transcribe that voice note.');
          await settleVoice(session, null, voiceCtx);
          return;
        }
        if (!transcript || !String(transcript).trim()) {
          warn(`[journal-media] empty transcription for convo=${convoId} — dropping`);
          publishNotice(convoId, EMPTY_VOICE_NOTICE);
          await settleVoice(session, null, voiceCtx);
          return;
        }
        await settleVoice(session, String(transcript).trim(), voiceCtx);
        return;
      }

      // Video: extract key frames into a text turn claude reads lazily. Same
      // dual-source detection as audio — the declared OR fetched type may
      // carry the video/* mime. Any failure (no seam, extraction threw,
      // empty result) falls through to the plain file path below, so the raw
      // video always reaches claude one way or the other.
      const videoMime = [contentType, fetched.contentType]
        .find((t) => typeof t === 'string' && t.startsWith('video/'));
      if (!audioMime && videoMime && typeof buildVideoBlocks === 'function') {
        // The narration (the video's audio track, timestamped) comes from the
        // journal too, GET only; null leaves the builder to run local whisper
        // if this box has it (chooseNarration), or to deliver the frames
        // without narration.
        const narration = typeof fetchTranscript === 'function' ? await journalNarration(blobRef) : null;
        let videoBlocks = null;
        try {
          const builtVideo = await buildVideoBlocks(session, { buffer, mime: videoMime, name, caption, narration });
          saved = Array.isArray(builtVideo) ? null : builtVideo;
          videoBlocks = Array.isArray(builtVideo) ? builtVideo : builtVideo?.blocks;
        } catch (e) {
          warn(`[journal-media] video frame extraction failed for convo=${convoId} name=${name || '?'}: ${e && e.message} — delivering the raw file instead`);
        }
        if (!canDeliver(session)) {
          if (batch) await depositBatchItem(session, batch, null);
          return;
        }
        if (Array.isArray(videoBlocks) && videoBlocks.length) {
          if (batch) {
            const gathered = await depositBatchItem(session, batch, {
              blocks: videoBlocks,
              name: name || '[video]',
              cleanup: saved?.cleanup,
              meta,
            });
            if (gathered) { retained = true; return; }
          }
          if (shouldQueue(session)) {
            const preview = `🎬 ${name || '[video]'}`;
            await queueEntry(session, {
              blocks: videoBlocks,
              mirrorToJournal: false,
              preview,
              fullText: preview,
              cleanup: saved?.cleanup,
            }, meta);
            retained = true;
            return;
          }
          retained = sendBlocks(session, videoBlocks, meta);
          if (!retained) {
            publishNotice(convoId, "Couldn't deliver that video — the session isn't available.");
          }
          return;
        }
        // Extraction was attempted and produced nothing (it threw — no ffmpeg
        // on this box is the common one — or returned an empty result). The
        // raw video still goes to claude below, but that's a binary it most
        // likely can't read, and the room already carries a success-style
        // "sent a video" echo: without this the degradation is invisible and
        // the user just sees claude ignore the video. Notice only for an
        // attempted-and-failed extraction — an unwired seam (above) never
        // promised frames.
        publishNotice(convoId, "Couldn't extract frames from that video — sending the raw file, "
          + 'which claude may not be able to read.');
      }

      // image / other file: save to the session's upload dir and attach.
      // `caption` is what the user typed in the composer alongside the
      // attachment; buildSavedBlocks folds it into the prompt so claude
      // reads the sentence and the file as one turn.
      // onInlineSkip: the image is saved but claude can't see it inline (a
      // HEIC that would not convert, say). The room shows a normal "sent an
      // image" echo, so say so rather than let claude seem to ignore it.
      const built = await buildSavedBlocks(session, {
        buffer, mime, isImage: type === 'image', name, dims, caption,
        onInlineSkip: (reason) => publishNotice(convoId,
          `Claude can't see that image${name ? ` (${name})` : ''} directly: ${reason}. `
          + 'The file is saved for it to open another way. If that fails, send it again '
          + (INLINE_READABLE_IMAGE_TYPES.has(mime) ? 'as a smaller image.' : 'as a JPEG or PNG.')),
      });
      saved = Array.isArray(built) ? null : built;
      const blocks = Array.isArray(built) ? built : built?.blocks;
      if (!canDeliver(session)) {
        if (batch) await depositBatchItem(session, batch, null);
        return;
      }
      if (!Array.isArray(blocks) || blocks.length === 0) {
        warn(`[journal-media] media produced no blocks for convo=${convoId} name=${name || '?'} mime=${mime} — dropping`);
        // The room already carries a success-style "sent a file" echo, so a
        // silent drop leaves the user believing claude has the file — notify
        // unconditionally, matching the fetch/transcribe failure notices
        // above. Name the file when we can: attachments route through a
        // per-convo chain, so several can fail in quick succession.
        const failLabel = type === 'image' ? 'image' : 'attachment';
        publishNotice(convoId, `Couldn't deliver that ${failLabel}${name ? ` (${name})` : ''} to claude.`);
        if (batch) await depositBatchItem(session, batch, null);
        return;
      }
      if (batch) {
        // Built successfully as part of a batch: deposit instead of
        // delivering — the frame that completes the batch (or the quiet
        // timer) delivers everything as one injection. A false return means
        // this frame must not gather (its batch already delivered, or its
        // metadata conflicts) — fall through to the immediate path below,
        // which is exactly the pre-batching behavior.
        const gathered = await depositBatchItem(session, batch, {
          blocks,
          name: name || (type === 'image' ? '[image]' : '[file]'),
          cleanup: saved?.cleanup,
          meta,
        });
        if (gathered) { retained = true; return; }
      }
      if (shouldQueue(session)) {
        // Queue the prepared saved-media blocks. mirrorToJournal:false — the
        // client's own file/image event is already in the journal, so the
        // flush must NOT re-mirror it (the immediate path skips the mirror for
        // the same reason).
        const preview = name || (type === 'image' ? '[image]' : '[file]');
        await queueEntry(session, {
          blocks,
          mirrorToJournal: false,
          preview,
          fullText: preview,
          cleanup: saved?.cleanup,
        }, meta);
        retained = true;
        return;
      }
      retained = sendBlocks(session, blocks, meta);
      if (!retained) {
        publishNotice(convoId, "Couldn't deliver that file — the session isn't available.");
      }
    } catch (e) {
      warn(`[journal-media] routeMedia threw: ${e && e.message}`);
      // The room already carries a success-style "sent a file" echo — an
      // unexpected throw (save/queue/inject) must leave the same journal
      // notice the fetch/transcription failure paths do, not silence.
      try {
        const convoId = conversation(session);
        if (convoId) publishNotice(convoId, "Couldn't deliver that attachment to claude.");
      } catch { /* notices must never mask the original failure */ }
      // A thrown frame still settles its batch slot, or the surviving
      // frames wait out the quiet window for nothing.
      if (batch) {
        try { await depositBatchItem(session, batch, null); }
        catch (depositErr) { warn(`[journal-media] batch deposit failed after throw: ${depositErr && depositErr.message}`); }
      }
    } finally {
      if (!retained) cleanupParts([saved]);
      if (batch) releaseBatchSlot(session, batch);
    }
  }

  return routeMedia;
}
