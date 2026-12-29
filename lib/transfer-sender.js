// The send half of agent-to-agent file transfer: send_attachment into a
// room hands the file to start(), which returns at once while a background
// job does the work (journal protocol, "Agent-to-agent file transfers"):
//
//   sha256 + secret scan (one pass each, run side by side), then sha256
//   again: the scan read the file separately, so the second digest proves
//   it read the same bytes the card's sha256 names
//   -> POST /transfers (the user's card is filed then)
//   -> PUT every chunk the journal does not have yet
//   -> POST /transfers/:id/complete
//
// The job is persisted after every step, so a bridge restart (or a journal
// reconnect: index.js calls resumeAll on every hello) carries on from the
// first missing chunk the status route reports, never from zero. A job
// stays in the state file after it has uploaded, until the journal says how
// it ended (declined / failed / expired / delivered frame, or the same
// read from the status route on resume); only then is it dropped.
//
// If the file's size or mtime changes after start (or its bytes between the
// two hashes), the bytes no longer match the sha256 the card shows, so the
// transfer is cancelled and the session told, rather than uploading
// something else under that name.
//
// A transient failure (journal unreachable, 5xx, 429, after the chunk
// retries) or an unexpected throw stops the job for now and schedules a
// relaunch, backing off 1, 5, then every 15 minutes. After 24 h with no
// progress, or 20 stops in a row, it gives up: the transfer is cancelled on
// the journal and the session told. A refusal (any other 4xx), at any step
// including the status read after create, ends it at once and tells the
// session why. The session hears of the user's approval card only after the
// journal has created the transfer (and filed the card), never when the job
// is merely queued.
//
// At most MAX_CONCURRENT jobs upload at once (each holds a 32 MiB chunk
// buffer); the rest wait in state for a slot.

import crypto from 'crypto';
import nodeFs from 'fs';
import fsp from 'fs/promises';
import { atomicWriteFileSync } from './atomic-write.js';
import { scanFile } from './secret-scan.js';
import { lineSafeName } from './transfer-receiver.js';
import { createOutboundRedactor, outboundRedaction, redactionCheckpoint, OUTBOUND_MASKED, OUTBOUND_BLOCKED } from './outbound-redaction.js';

export const TRANSFER_CHUNK_BYTES = 33554432;
const CHUNK_BACKOFF_MS = [2000, 8000, 30000];
const RELAUNCH_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
const GIVE_UP_AFTER_STOPS = 20;
const MAX_CONCURRENT = 2;
// run()'s answer for "stopped on a transient failure; try again later".
const TRANSIENT = Symbol('transient');
// 409 hashing on complete: another complete is hashing the file. Wait,
// look at the status, and complete again; at most this many times.
const HASHING_WAIT_MS = 30_000;
const HASHING_MAX_WAITS = 40;
// What a refused create means, for the session (409 detail).
const NOT_STARTED = {
  too_many_awaiting: "too many files are already waiting for the user's approval; wait for those to be answered",
  no_recipients: 'no other session is in this room',
  multiple_recipients: 'this room has more than one other session; files go to one session at a time',
};
const TERMINAL = new Set(['declined', 'failed', 'expired', 'cancelled', 'delivered']);
const DEFAULT_REASONS = {
  declined: 'no reason given',
  failed: 'the uploaded bytes did not match',
  expired: 'not collected within 7 days',
  cancelled: 'cancelled',
};

const isHashing = (r) => r?.status === 409 && r.body?.detail === 'hashing';
const transient = (r) => !r || r.status === 0 || r.status === 429 || r.status >= 500;
const errorOf = (r) => (typeof r?.body?.error === 'string' && r.body.error) || `HTTP ${r?.status ?? 0}`;
const defaultSleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

function sha256File(absPath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = nodeFs.createReadStream(absPath);
    s.on('data', (b) => h.update(b));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

async function readSlice(absPath, offset, length) {
  const fh = await fsp.open(absPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return got === length ? buf : null;
  } finally {
    await fh.close();
  }
}

// notify({sessionKey, roomId, fromConvoId, name, text}): tell the sending
// session how its transfer ended (index.js: room delivery).
export function createTransferSender({
  client,
  scan = scanFile,
  stateFile,
  log = console,
  now = Date.now,
  notify = () => {},
  // onCreated({...same fields as notify}): the journal created the transfer
  // and filed the user's card. The one place the session may be told so.
  onCreated = () => {},
  sleep = defaultSleep,
  chunkBytes = TRANSFER_CHUNK_BYTES,
  hashFile = sha256File,
  redact = createOutboundRedactor(),
} = {}) {
  const jobs = load();
  const redactionGuards = new WeakMap();
  const guardFor = (job) => {
    if (!redactionGuards.has(job)) redactionGuards.set(job, outboundRedaction(redact));
    return redactionGuards.get(job);
  };
  const running = new Map(); // jobId -> promise (queued for a slot or running)
  const retryTimers = new Map(); // jobId -> relaunch timer
  const slotWaiters = [];
  let slotsInUse = 0;

  function load() {
    try {
      const raw = JSON.parse(nodeFs.readFileSync(stateFile, 'utf-8'));
      return raw && typeof raw.jobs === 'object' && raw.jobs ? raw.jobs : {};
    } catch {
      return {};
    }
  }
  function save() {
    try {
      atomicWriteFileSync(stateFile, JSON.stringify({ jobs }), { mode: 0o600 });
    } catch (e) {
      try { log.warn(`[transfer] saving state failed: ${e.message}`); } catch { /* best effort */ }
    }
  }
  const live = (jobId, job) => jobs[jobId] === job;

  // The shared redactor can mask its own markers on a later pass. Remember
  // both the checked metadata and what a fresh pass produces for it, so a
  // restart can verify that exact saved output without treating re-masking
  // as a new secret. Every resume still runs the current policy; a changed
  // input or changed result invalidates this check. Marker-shaped text alone
  // is never trusted.
  function metadataCheck(name, caption) {
    const guard = outboundRedaction(redact);
    const checkedName = guard.text(name);
    const checkedCaption = guard.value(caption);
    return redactionCheckpoint([name, caption], [checkedName, checkedCaption]);
  }

  // A saved job may predate the current policy. Check it before any network
  // operation or replayed notice, not just when send_attachment queues it.
  function prepare(jobId, job, terminalEvent = null) {
    if (job.redactionBlocked) return false;
    try {
      const checked = metadataCheck(job.name, job.caption);
      if (job.redactionCheck === checked) {
        if (!redactionGuards.has(job)) {
          // The checkpoint verifies these exact strings under the current
          // policy. Keep their names stable in replayed notices; reasons and
          // all other text still pass through the redactor.
          const verified = new Set([job.name, job.caption]);
          redactionGuards.set(job, outboundRedaction((text) => verified.has(text) ? text : redact(text)));
        }
        return true;
      }
      const guard = outboundRedaction(redact);
      redactionGuards.set(job, guard);
      const name = guard.text(job.name);
      const caption = guard.value(job.caption);
      const changed = name !== job.name || JSON.stringify(caption) !== JSON.stringify(job.caption);
      const nextCheck = changed ? metadataCheck(name, caption) : checked;
      job.name = name;
      job.caption = caption;
      // The journal still holds the original metadata. It cannot be edited
      // in place, so stop that transfer instead of resuming its old card.
      if (changed && job.transferId && !terminalEvent) {
        blockSavedTransfer(job, 'saved transfer metadata needs redaction');
        return false;
      }
      job.redactionCheck = nextCheck;
      save();
      if (changed) {
        tell(job, OUTBOUND_MASKED);
      }
      return true;
    } catch {
      // Do not interpolate even the old filename into this diagnostic. The
      // sender's notifier goes to its own session, never to the room peers.
      if (job.transferId && !terminalEvent) blockSavedTransfer(job, 'secret redaction is unavailable');
      else {
        drop(jobId);
        tell({ ...job, name: 'file' }, terminalEvent ? `Transfer ${terminalEvent}; its metadata was withheld because secret redaction is unavailable.` : OUTBOUND_BLOCKED, notify, true);
      }
      return false;
    }
  }

  function blockSavedTransfer(job, reason) {
    job.redactionBlocked = true;
    job.name = 'file';
    job.caption = null;
    save();
    tell(job, `Transfer stopped: ${reason}. Cancellation is pending; the file may already have been delivered.`, notify, true);
  }
  async function cancelBlocked(jobId, job) {
    const status = await client.status(job.transferId).catch(() => null);
    if (!live(jobId, job)) return;
    if (status?.ok && TERMINAL.has(status.body?.phase)) {
      drop(jobId);
      tell(job, `Transfer ${status.body.phase}; its saved metadata was withheld.`, notify, true);
      return;
    }
    const result = await client.cancel(job.transferId).catch(() => null);
    if (!live(jobId, job)) return;
    if (result?.ok || result?.status === 404) {
      drop(jobId);
      tell(job, 'The old transfer is closed. Fix the redaction policy if needed, then send the file again with safe metadata.', notify, true);
      return;
    }
    if (!transient(result)) {
      // Keep the stopped job for a reconnect/status check, but do not retry
      // a permanent refusal on a timer or resume the file upload.
      clearRetry(jobId);
      if (!job.cancelRefusedNoticed) {
        job.cancelRefusedNoticed = true;
        save();
        tell(job, 'The journal refused cancellation. The transfer remains stopped here; check its approval card before sending the file again.', notify, true);
      }
      return;
    }
    // Keep this cancellation durable, even past the ordinary upload retry
    // limit. A failed cancellation must never turn back into an upload.
    clearRetry(jobId);
    const timer = setTimeout(() => { retryTimers.delete(jobId); launch(jobId); }, 60_000);
    timer.unref?.();
    retryTimers.set(jobId, timer);
  }

  // True when the notifier took the line: a throw, or an explicit false (no
  // room binding to deliver through), means it was not delivered.
  function tell(job, text, to = notify, fixed = false) {
    try {
      const guard = guardFor(job);
      let name = 'file';
      if (!fixed) {
        try {
          name = guard.text(job.name);
        } catch { text = OUTBOUND_BLOCKED; }
      }
      return to({ sessionKey: job.sessionKey, roomId: job.roomId, fromConvoId: job.fromConvoId, name, text }) !== false;
    } catch (e) {
      try { log.warn(`[transfer] notify failed: ${e.message}`); } catch { /* best effort */ }
      return false;
    }
  }
  // What the create's answer lets the session be told. The journal's item_id
  // is the approval card itself: a string means it exists. A null alone does
  // not prove the card failed: the journal also answers null while it holds
  // the card for the Coordinator (MATRON_CONSENT_CARD_HOLD_MS) and files it
  // later. A journal that says which (card: 'held' | 'failed') is believed;
  // a bare null is reported as unconfirmed, never as "not filed". No item_id
  // field at all is a journal from before it (so only "an approval request"
  // was filed, not provably a card).
  function createdNoticeKind(body) {
    if (!body || !('item_id' in body)) return 'request';
    if (typeof body.item_id === 'string' && body.item_id) return 'card';
    if (body.card === 'held') return 'held';
    if (body.card === 'failed') return 'failed';
    return 'unconfirmed';
  }
  const CREATED_TAIL = 'it uploads in the background and reaches the other session once approved';
  function createdText(job) {
    const name = lineSafeName(job.name);
    if (job.noticeKind === 'card') return `[transfer of "${name}" waiting for approval: the user has an approval card for it; ${CREATED_TAIL}]`;
    if (job.noticeKind === 'held') return `[transfer of "${name}" waiting for approval: the journal held its approval card for a few minutes so the Coordinator could answer it first; if it is still waiting then, the card goes to the user; ${CREATED_TAIL}]`;
    // 'nocard' is what a bridge before this one saved for any bare null, a
    // held card included: a notice still owed for it is told as unconfirmed.
    if (job.noticeKind === 'unconfirmed' || job.noticeKind === 'nocard') return `[transfer of "${name}" waiting for approval: the journal created the transfer but did not confirm its approval card (it may be held for the Coordinator for a few minutes, or filing it may have failed); ${CREATED_TAIL}; if nobody answers, ask the user to look for the card before sending it again; it expires after 7 days]`;
    if (job.noticeKind === 'failed') return `[transfer of "${name}" waiting: the transfer was created but the journal says its approval card could not be filed, so the user may not be able to approve it; it expires after 7 days]`;
    return `[transfer of "${name}" waiting for approval: the journal filed an approval request for it; ${CREATED_TAIL}]`;
  }
  // Told once per job and remembered: createdNoticed is saved only after the
  // notifier took the line, so a crash (or a failed delivery) between the
  // create and here leaves it owed, and the next run or resume replays it.
  // Jobs saved before the notice existed carry no noticeKind and get none.
  function noticeCreated(job) {
    if (!job.noticeKind || job.createdNoticed) return;
    if (tell(job, createdText(job), onCreated)) {
      job.createdNoticed = true;
      save();
    }
  }
  function drop(jobId) {
    clearRetry(jobId);
    if (!(jobId in jobs)) return;
    delete jobs[jobId];
    save();
  }
  function end(jobId, job, word, reason, reasonLimit = Infinity) {
    drop(jobId);
    const guard = guardFor(job);
    try {
      const name = guard.text(job.name);
      const safeReason = guard.text(reason);
      const why = safeReason.slice(0, reasonLimit);
      // Scrub fields before formatting: re-scrubbing an interpolated filename
      // could treat the rest of the operational notice as its secret value.
      tell(job, `[transfer of "${lineSafeName(name)}" ${word}: ${why}]${safeReason !== reason || name !== job.name ? ` ${OUTBOUND_MASKED}` : ''}`);
    } catch { tell({ ...job, name: 'file' }, `Transfer ${word}; its metadata was withheld because secret redaction is unavailable.`, notify, true); }
  }
  // The status route refused the read for good (not a transient failure):
  // the sender is told why instead of the job vanishing. A 404 means the
  // journal no longer knows the transfer (deleted, or an outcome frame was
  // missed while offline), so the outcome is genuinely unknown.
  function endUnreadable(jobId, job, st) {
    const why = st.status === 404
      ? `${errorOf(st)}; the journal no longer has this transfer, so its outcome is unknown: look in the room before sending it again`
      : errorOf(st);
    end(jobId, job, 'stopped', why);
  }
  function progressed(job) {
    job.stalls = 0;
    job.lastProgressAt = now();
  }
  async function cancelChanged(jobId, job) {
    if (job.transferId) await client.cancel(job.transferId).catch(() => null);
    if (live(jobId, job)) end(jobId, job, 'cancelled', 'the file changed while it was being sent; send it again once it is final');
  }
  async function unchanged(job) {
    try {
      const st = await fsp.stat(job.absPath);
      return st.isFile() && st.size === job.size && st.mtimeMs === job.mtimeMs;
    } catch {
      return false;
    }
  }

  async function putWithRetry(job, n, bytes, digest) {
    let r = await client.putChunk(job.transferId, n, bytes, digest);
    for (const wait of CHUNK_BACKOFF_MS) {
      if (r.ok || !transient(r)) break;
      await sleep(wait);
      r = await client.putChunk(job.transferId, n, bytes, digest);
    }
    return r;
  }

  async function run(jobId) {
    const job = jobs[jobId];
    if (!job) return;
    if (!prepare(jobId, job)) return job.redactionBlocked ? cancelBlocked(jobId, job) : undefined;
    if (!(await unchanged(job))) return cancelChanged(jobId, job);

    if (!job.sha256) {
      const [digest, verdict] = await Promise.all([
        hashFile(job.absPath),
        Promise.resolve().then(() => scan(job.absPath)).catch((e) => {
          // The code only: an error message could quote the file.
          try { log.warn(`[transfer] scanning ${job.name} failed (${e?.code || e?.name || 'error'}); sending it as not scanned`); } catch { /* best effort */ }
          return { verdict: 'not_scanned', findings: [] };
        }),
      ]);
      if (!live(jobId, job)) return;
      if (!(await unchanged(job))) return cancelChanged(jobId, job);
      // The scan's read and the first hash's read were separate: a rewrite
      // in between (even one keeping size and mtime) shows as a new digest.
      const again = await hashFile(job.absPath);
      if (!live(jobId, job)) return;
      if (again !== digest || !(await unchanged(job))) return cancelChanged(jobId, job);
      job.sha256 = digest;
      job.scan = {
        verdict: verdict?.verdict || 'not_scanned',
        findings: Array.isArray(verdict?.findings) ? verdict.findings.map((f) => ({ kind: f.kind, line: f.line })) : [],
      };
      save();
    }

    if (!job.transferId) {
      const r = await client.create({
        room_id: job.roomId, from_convo_id: job.fromConvoId, name: job.name, size: job.size, sha256: job.sha256,
        ...(job.contentType ? { content_type: job.contentType } : {}),
        ...(job.caption ? { reason: job.caption } : {}),
        // What started the asking turn (lib/turn-cause.js), stamped at
        // start() and kept in state, so a create after a restart still names
        // the turn that asked rather than whatever runs now.
        ...(Array.isArray(job.causes) && job.causes.length ? { causes: job.causes } : {}),
        scan: job.scan || { verdict: 'not_scanned', findings: [] },
      });
      if (!live(jobId, job)) return;
      if (!r.ok || typeof r.body?.transfer_id !== 'string') {
        if (transient(r)) { log.warn(`[transfer] create for ${job.name} failed (${errorOf(r)}); will retry`); return TRANSIENT; }
        const why = r.status === 409 && NOT_STARTED[r.body?.detail];
        if (why) return end(jobId, job, 'not started', why);
        return end(jobId, job, 'failed', errorOf(r));
      }
      job.transferId = r.body.transfer_id;
      job.chunkBytes = chunkBytes;
      job.createdAt = now();
      job.noticeKind = createdNoticeKind(r.body);
      progressed(job);
      save();
      // Every chunk but the last must be exactly the journal's size; a
      // journal on another size cannot take these chunks at all.
      const cb = r.body.chunk_bytes;
      if (cb !== undefined && cb !== chunkBytes) {
        await client.cancel(job.transferId).catch(() => null);
        if (live(jobId, job)) end(jobId, job, 'failed', `the journal expects ${cb}-byte chunks, this bridge sends ${chunkBytes}`);
        return;
      }
    }

    // The journal has answered 201: the transfer exists, and what it said of
    // the card is in noticeKind. Only now can the session be told.
    noticeCreated(job);

    const st = await client.status(job.transferId);
    if (!live(jobId, job)) return;
    if (!st.ok) {
      if (transient(st)) return TRANSIENT;
      return endUnreadable(jobId, job, st);
    }
    if (TERMINAL.has(st.body.phase)) return settle(jobId, job, st.body.phase, null);
    const size = job.chunkBytes || chunkBytes;
    const count = Math.max(1, Math.ceil(job.size / size));
    if (st.body.upload !== 'uploaded') {
      const have = new Set(Array.isArray(st.body.received) ? st.body.received : []);
      for (let n = 0; n < count; n++) {
        if (have.has(n)) continue;
        if (!(await unchanged(job))) return cancelChanged(jobId, job);
        if (!live(jobId, job)) return;
        const offset = n * size;
        const bytes = await readSlice(job.absPath, offset, Math.min(size, job.size - offset));
        if (!bytes) return cancelChanged(jobId, job);
        const r = await putWithRetry(job, n, bytes, crypto.createHash('sha256').update(bytes).digest('hex'));
        if (!live(jobId, job)) return;
        if (!r.ok) {
          if (transient(r)) { log.warn(`[transfer] chunk ${n} of ${job.name} failed (${errorOf(r)}); will retry`); return TRANSIENT; }
          // 409 closed: declined or cancelled meanwhile; its frame says so.
          if (r.status === 409) return;
          await client.cancel(job.transferId).catch(() => null);
          return end(jobId, job, 'failed', errorOf(r));
        }
        progressed(job);
        save();
      }
    }

    if (!(await unchanged(job))) return cancelChanged(jobId, job);
    let done = await client.complete(job.transferId, { size: job.size });
    if (!live(jobId, job)) return;
    // Another complete is still hashing (a relaunch overlapping a slow
    // one): not a failure. Wait, see whether it has finished, and ask again.
    for (let waits = 0; isHashing(done) && waits < HASHING_MAX_WAITS; waits++) {
      await sleep(HASHING_WAIT_MS);
      if (!live(jobId, job)) return;
      const st2 = await client.status(job.transferId);
      if (!live(jobId, job)) return;
      if (st2.ok && TERMINAL.has(st2.body?.phase)) return settle(jobId, job, st2.body.phase, null);
      if (st2.ok && st2.body?.upload === 'uploaded') { done = st2; break; }
      if (!st2.ok && !transient(st2)) return endUnreadable(jobId, job, st2);
      done = await client.complete(job.transferId, { size: job.size });
      if (!live(jobId, job)) return;
    }
    if (done.ok) { job.uploaded = true; progressed(job); save(); return; }
    if (transient(done) || isHashing(done)) return TRANSIENT;
    // 422 sha256_mismatch: the journal sends a failed frame too; whichever
    // arrives first ends the job, the other finds nothing.
    if (done.status === 422) return end(jobId, job, 'failed', errorOf(done));
    // 409 missing_chunks: a relaunch uploads them; 409 closed: a frame follows.
    if (done.status === 409) return [done.body?.error, done.body?.detail].includes('missing_chunks') ? TRANSIENT : undefined;
    end(jobId, job, 'failed', errorOf(done));
  }

  function settle(jobId, job, event, reason) {
    if (event === 'delivered' || event === 'cancelled') { drop(jobId); return; }
    end(jobId, job, event, reason || DEFAULT_REASONS[event] || event, 200);
  }

  function acquire() {
    if (slotsInUse < MAX_CONCURRENT) { slotsInUse++; return Promise.resolve(); }
    return new Promise((resolve) => slotWaiters.push(resolve));
  }
  function release() {
    const next = slotWaiters.shift();
    if (next) next(); // the slot passes straight on
    else slotsInUse--;
  }
  function clearRetry(jobId) {
    const t = retryTimers.get(jobId);
    if (t) { clearTimeout(t); retryTimers.delete(jobId); }
  }

  // One go at a job: TRANSIENT when it should be tried again later. A throw
  // (a read failing, say) is a file that changed or went away when the file
  // says so, and a transient stop otherwise.
  async function attempt(jobId) {
    try {
      return await run(jobId);
    } catch (e) {
      try { log.warn(`[transfer] job ${jobId} stopped: ${e.message}`); } catch { /* best effort */ }
      const job = jobs[jobId];
      if (!job) return undefined;
      if (!(await unchanged(job))) { await cancelChanged(jobId, job); return undefined; }
      return TRANSIENT;
    }
  }

  async function stalled(jobId) {
    const job = jobs[jobId];
    if (!job) return;
    job.stalls = (job.stalls || 0) + 1;
    const since = now() - (job.lastProgressAt ?? job.startedAt ?? now());
    if (job.stalls >= GIVE_UP_AFTER_STOPS || since >= GIVE_UP_AFTER_MS) {
      if (job.transferId) await client.cancel(job.transferId).catch(() => null);
      if (live(jobId, job)) end(jobId, job, 'stopped', 'the journal could not be reached');
      return;
    }
    save();
    clearRetry(jobId);
    const wait = RELAUNCH_BACKOFF_MS[Math.min(job.stalls, RELAUNCH_BACKOFF_MS.length) - 1];
    const t = setTimeout(() => {
      retryTimers.delete(jobId);
      if (jobs[jobId]) launch(jobId);
    }, wait);
    t.unref?.();
    retryTimers.set(jobId, t);
  }

  function launch(jobId) {
    if (running.has(jobId)) return running.get(jobId);
    clearRetry(jobId);
    const p = (async () => {
      await acquire();
      let outcome;
      try { outcome = await attempt(jobId); } finally { release(); }
      return outcome;
    })()
      .catch((e) => {
        try { log.warn(`[transfer] job ${jobId} stopped: ${e.message}`); } catch { /* best effort */ }
        return TRANSIENT;
      })
      .then(async (outcome) => {
        running.delete(jobId);
        if (outcome === TRANSIENT) await stalled(jobId);
      });
    running.set(jobId, p);
    return p;
  }

  // Already uploaded: only asks the journal whether it has ended meanwhile
  // (a frame missed while offline).
  async function check(jobId) {
    const job = jobs[jobId];
    if (!job) return;
    if (!prepare(jobId, job)) return job.redactionBlocked ? cancelBlocked(jobId, job) : undefined;
    noticeCreated(job);
    const st = await client.status(job.transferId);
    if (!live(jobId, job)) return;
    if (!st.ok) { if (!transient(st)) endUnreadable(jobId, job, st); return; }
    if (TERMINAL.has(st.body.phase)) settle(jobId, job, st.body.phase, null);
  }

  return {
    start({ sessionKey = null, roomId, fromConvoId, absPath, name, size, mtimeMs, contentType = null, caption = null, causes = null }) {
      // Finalize metadata synchronously so the tool returns the exact name
      // used on the approval card. No file or network work starts here.
      const guard = outboundRedaction(redact);
      name = guard.text(name);
      caption = guard.value(caption || null);
      const redactionCheck = metadataCheck(name, caption);
      const jobId = crypto.randomUUID();
      const at = now();
      const job = { transferId: null, absPath, size, mtimeMs, sha256: null, roomId, fromConvoId, sessionKey, name, contentType, caption, redactionCheck, causes: Array.isArray(causes) && causes.length ? causes : null, startedAt: at, lastProgressAt: at, stalls: 0 };
      jobs[jobId] = job;
      redactionGuards.set(job, guard);
      save();
      if (guard.masked) tell(job, OUTBOUND_MASKED);
      // Next tick: the tool call answers before the first byte is read.
      setImmediate(() => { launch(jobId); });
      return { jobId, name };
    },
    resumeAll() {
      const work = [];
      for (const [jobId, job] of Object.entries(jobs)) {
        if (running.has(jobId)) { work.push(running.get(jobId)); continue; }
        if (job.uploaded && job.transferId) work.push(check(jobId).catch(() => null));
        else work.push(launch(jobId));
      }
      return Promise.all(work).then(() => undefined);
    },
    // Jobs whose bytes are still going up (an uploaded job awaiting its
    // outcome is not counted).
    active() {
      return Object.values(jobs).filter((j) => !j.uploaded).length;
    },
    // Resolves once every running job has stopped (tests, shutdown).
    async idle() {
      await new Promise((resolve) => setImmediate(resolve));
      while (running.size) await Promise.all([...running.values()]);
    },
    onFrame(frame) {
      if (!frame || frame.kind !== 'transfer' || typeof frame.transfer_id !== 'string') return false;
      if (!['declined', 'failed', 'expired', 'delivered'].includes(frame.event)) return false;
      const entry = Object.entries(jobs).find(([, j]) => j.transferId === frame.transfer_id);
      if (!entry) return false;
      const [jobId, job] = entry;
      if (job.redactionBlocked) {
        drop(jobId);
        tell(job, `Transfer ${frame.event}; its metadata was withheld because secret redaction could not be confirmed.`, notify, true);
        return true;
      }
      if (!prepare(jobId, job, frame.event)) return true;
      const reason = typeof frame.reason === 'string' && frame.reason ? frame.reason : null;
      settle(jobId, job, frame.event, reason);
      return true;
    },
  };
}
