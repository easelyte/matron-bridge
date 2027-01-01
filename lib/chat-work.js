// Requests that reach a work session from its person's people chat
// (MATRON_PEOPLE_CHAT_WORK, docs/people-chats.md). The journal puts the
// person's own words into the work chat with a `people_chat_work` payload.
// The bridge says when the turn holding them begins; the session answers with
// chat_work_answer. The journal shows those answers to that person alone.
// A request of version 2 is for the session behind the chat itself
// (lib/people-chat-turns.js): the bridge reports how it ends, not the session.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteFileSync } from './atomic-write.js';
import { createOutboundRedactor, outboundRedaction } from './outbound-redaction.js';
import { limitsOf } from './people-chat-limit.js';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const STATES = new Set(['progress', 'question', 'done', 'failed']);
const FIELDS = new Set(['roomId', 'state', 'text', 'item', 'work_id']);
const TTL_MS = 7 * 24 * 3600_000;
const OPEN_MAX = 200;
const ANSWER_WAITS_MS = [500, 1500];
const STARTED_WAITS_MS = [1000, 5000, 30_000];
const KEY_BUCKET_MS = 600_000;
// How long a request that is still on its way after a restart may take.
const ARRIVAL_MS = 60_000;
// A stop or a restart waits this long at most for the journal.
const LOST_WAIT_MS = 2000;
const DONE = { progress: 'Sent.', question: 'Sent. The answer comes here as a message.', done: 'Sent. This request is closed.', failed: 'Sent. This request is closed.' };

// What this box tells the journal: whose sessions really have the tool.
export function chatWorkFeatures({ enabled, askUser, claude, codex, appServer }) {
  if (!enabled || !askUser) return [];
  return [...(claude ? ['chat_work_answer'] : []), ...(codex && appServer ? ['chat_work_answer_codex'] : [])];
}

const refused = (status, error) => ({ status, body: { error } });
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const lost = ({ status }) => status === 0 || status >= 500;

// `carriesOn(convo)`: whether the bridge took this chat up again by itself
// after its last restart. May be a promise: it is known once that is decided.
// `versions`: the kinds of request this bridge takes.
// `onSessions(list)`: the journal's sessions behind people chats on this box.
export function createChatWork({ enabled, versions = [1], onSessions = () => {}, file, request, convoIdFor, redact = createOutboundRedactor(), carriesOn = () => false, log = console, now = Date.now, wait = ms => delay(ms, undefined, { ref: false }) }) {
  // work id -> { convo, seq, begun, at }: `seq` is its latest message here.
  // Version 2 has `v`, `by` (whose words it is) and `limits`, `offered` while a card
  // offers to carry on after a restart, `command` for a bridge
  // command, and `finished` once it ended and until the journal knows. `unread`:
  // it went into a running turn, and the agent hasn't read it.
  let open = new Map();
  // The messages this process got, and those it had to drop, with the reason.
  const got = new Set();
  const dropped = new Map();
  if (enabled) {
    try {
      open = new Map(JSON.parse(fs.readFileSync(file, 'utf8')).filter(([id, entry]) => ID.test(id) && typeof entry?.convo === 'string'));
    } catch (error) { if (error.code !== 'ENOENT') log.warn('Could not read the open people chat requests.'); }
  }

  function save() {
    for (const [id, { at }] of open) if (!(at > now() - TTL_MS)) open.delete(id);
    while (open.size > OPEN_MAX) open.delete(open.keys().next().value);
    try { atomicWriteFileSync(file, JSON.stringify([...open])); } catch { log.warn('Could not save the open people chat requests.'); }
  }

  const close = id => { if (open.delete(id)) save(); };

  // `going` false stops the retries.
  async function send(id, body, idemKey, waits, going = () => true) {
    for (let attempt = 0; ; attempt++) {
      const reply = await request('POST', `/chat-work/${encodeURIComponent(id)}/answer`, { body, idemKey });
      if (!lost(reply) || attempt >= waits.length) return reply;
      await wait(waits[attempt]);
      if (!going()) return reply;
    }
  }

  // A message arrived in a work chat. Remembers its request by the payload,
  // never by its text. False when it is not one.
  function note(convo, seq, payload, { command = false } = {}) {
    if (!enabled || !versions.includes(payload?.v) || typeof payload.work_id !== 'string' || !ID.test(payload.work_id)
      || typeof convo !== 'string' || !Number.isSafeInteger(seq)) return false;
    got.add(`${payload.work_id}:${seq}`);
    open.set(payload.work_id, { convo, seq, begun: false, at: now(),
      ...(payload.v === 2 ? { v: 2, by: payload.by, limits: limitsOf(payload), ...(command ? { command } : {}) } : {}) });
    save();
    return true;
  }

  const refsOf = causes => new Set(causes.flat(Infinity).filter(cause => cause?.kind === 'user_message' || (cause?.kind === 'other' && cause.ref)).map(cause => cause.ref));

  // A turn began, or took more messages in. `queued`: the queue entries it
  // holds, as a long list of causes is cut short.
  function begun(session, causes, queued, { unread = false } = {}) {
    if (!enabled || !open.size) return;
    const here = convoIdFor(session);
    for (const entry of open.values()) if (entry.convo === here) delete entry.offered;
    const refs = refsOf([causes, ...(queued ?? []).map(entry => entry?.cause)]);
    for (const [id, entry] of open) {
      if (entry.begun || !refs.has(`${entry.convo}:${entry.seq}`)) continue;
      entry.begun = true;
      if (unread) entry.unread = true;
      else delete entry.unread;
      save();
      const { convo, seq } = entry;
      void send(id, { convo_id: convo, state: 'started' }, key('started', id, seq), STARTED_WAITS_MS, () => open.get(id) === entry && !entry.answered)
        .then(({ status }) => { if (status === 409 && open.get(id) === entry) close(id); })
        .catch(() => log.warn('Could not report a started people chat request.'));
    }
  }

  function read(ids) {
    for (const id of ids) delete open.get(id)?.unread;
    if (ids.length) save();
  }
  // The turn ended without reading them: they wait again. Still `unread`, as a
  // turn that is carried on later doesn't hold them.
  function waitAgain(ids) {
    for (const id of ids) open.get(id).begun = false;
    if (ids.length) save();
  }

  async function reportLost(id, convo, seq, reason) {
    dropped.set(`${id}:${seq}`, reason);
    try {
      const reply = await send(id, { convo_id: convo, state: 'failed', reason }, `lost:${id}:${seq}`, ANSWER_WAITS_MS);
      if (lost(reply)) log.warn('Could not report a lost people chat request yet.');
    } catch { log.warn('Could not report a lost people chat request.'); }
  }

  // The person must not wait for a request that nobody will work on.
  function lose(matches, reason) {
    const gone = [...open].filter(([, entry]) => !entry.finished && matches(entry));
    for (const [id] of gone) open.delete(id);
    if (gone.length) save();
    return Promise.all(gone.map(([id, { convo, seq }]) => reportLost(id, convo, seq, reason)));
  }
  // Tells the journal how requests of a session behind a chat ended. Kept
  // until it knows, so that it is said again after a lost connection.
  function finish(ids, state, reason = null) {
    const ended = ids.filter(id => open.has(id));
    for (const id of ended) open.get(id).finished = { state, ...(reason ? { reason } : {}) };
    if (ended.length) save();
    return Promise.all(ended.map(reportFinished));
  }
  async function reportFinished(id) {
    const entry = open.get(id);
    try {
      const reply = await send(id, { convo_id: entry.convo, ...entry.finished }, key('finished', id, entry.seq), ANSWER_WAITS_MS);
      if (lost(reply)) log.warn('Could not report a finished people chat request yet.');
      else if (open.get(id) === entry) close(id);
    } catch { log.warn('Could not report a finished people chat request.'); }
  }
  // The open requests a session behind a chat works on, or has waiting.
  const requests = (convo, matches = entry => entry.begun) =>
    [...open].filter(([, entry]) => entry.v === 2 && entry.convo === convo && !entry.finished && matches(entry)).map(([id, entry]) => ({ id, ...entry }));

  const inTurn = causes => {
    const refs = refsOf([causes]);
    return entry => entry.begun && !entry.asked && refs.has(`${entry.convo}:${entry.seq}`);
  };
  const briefly = work => Promise.race([work, delay(LOST_WAIT_MS, undefined, { ref: false })]);

  // A card in the chat offers to carry on with what a restart cut off: its
  // requests stay open, also over the next restart, until a turn runs again.
  function offered(convo) {
    for (const entry of open.values()) if (entry.begun && !entry.unread && entry.convo === convo) entry.offered = true;
    save();
  }
  const offers = convo => [...open.values()].some(entry => entry.offered && entry.convo === convo);

  // One request left the queue without being sent.
  const droppedFromQueue = (convo, seq) => lose(entry => !entry.begun && entry.convo === convo && entry.seq === seq, 'stopped');
  // A session is stopped: what waits for it, and what its running turn holds.
  function ended(convo, causes) {
    const running = inTurn(causes);
    return briefly(lose(entry => entry.convo === convo && ((!entry.begun && !entry.command) || running(entry)), 'stopped'));
  }
  // The bridge stops. `turns`: the causes of every running turn. A turn that
  // `resumes(convo)` after the restart is not lost: its request stays open.
  function restarting(turns, resumes = () => false) {
    const running = inTurn(turns);
    return briefly(lose(entry => !entry.begun || entry.unread || (running(entry) && !resumes(entry.convo)), 'restarted'));
  }

  // Once connected: requests the journal still waits for and this process does
  // not hold were lost with the one before it. One that is newer than the
  // place this process started from (`startSeq`) may still arrive: it is lost
  // only when it was `awaited` for a while.
  async function reconcile(startSeq, awaited = new Set()) {
    if (!enabled) return;
    let reply;
    for (let attempt = 0; ; attempt++) {
      reply = await request('GET', '/chat-work');
      if (!lost(reply) || attempt >= STARTED_WAITS_MS.length) break;
      await wait(STARTED_WAITS_MS[attempt]);
    }
    if (reply.status !== 200) return;
    if (Array.isArray(reply.data?.sessions)) onSessions(reply.data.sessions);
    if (!Array.isArray(reply.data?.work)) return;
    const later = new Set();
    for (const { work_id: id, convo_id: convo, request_seq: seq, begun: started } of reply.data.work) {
      if (typeof id !== 'string' || !ID.test(id) || typeof convo !== 'string' || !Number.isSafeInteger(seq)) continue;
      const name = `${id}:${seq}`;
      if (open.get(id)?.finished) { await reportFinished(id); continue; }
      if (dropped.has(name)) { await reportLost(id, convo, seq, dropped.get(name)); continue; }
      if (got.has(name)) continue;
      if (!(seq <= startSeq) && !awaited.has(name)) { later.add(name); continue; }
      if (open.get(id)?.offered || (!open.get(id)?.unread && (started || open.get(id)?.begun) && await carriesOn(convo))) continue;
      close(id);
      await reportLost(id, convo, seq, 'restarted');
    }
    if (!later.size) return;
    void wait(ARRIVAL_MS).then(() => reconcile(startSeq, later)).catch(() => log.warn('Could not look for lost people chat requests.'));
  }

  // The session did not take the message: the person must not wait for it.
  async function refusedBySession(convo, seq) {
    for (const [id, entry] of open) {
      if (entry.convo !== convo || entry.seq !== seq || entry.begun) continue;
      close(id);
      try { await send(id, { convo_id: convo, state: 'failed' }, key('refused', id, seq), ANSWER_WAITS_MS); } catch { log.warn('Could not report a refused people chat request.'); }
    }
  }

  // The request an answer is about, when the session named none.
  function only(convo) {
    const here = [...open].filter(([, entry]) => entry.convo === convo && entry.v !== 2 && entry.at > now() - TTL_MS);
    const running = here.filter(([, entry]) => entry.begun);
    return (running.length ? running : here).map(([id]) => id);
  }

  async function answer(session, data) {
    const convo = enabled ? convoIdFor(session) : null;
    if (!convo) return refused(404, 'No request from a people chat is open in this session.');
    if (session.foreignTurn) return refused(403, 'Not allowed in a turn another person started.');
    const { state, text, item } = data;
    const unknown = Object.keys(data).filter(name => !FIELDS.has(name));
    if (unknown.length) return refused(400, 'chat_work_answer takes state, text, item and work_id. Only your own user gets the answer.');
    if (!STATES.has(state)) return refused(400, 'state is progress, question, done or failed.');
    if (text != null && typeof text !== 'string') return refused(400, 'text must be text.');
    if (!text?.trim() && ['question', 'done'].includes(state)) return refused(400, `Write the ${state === 'done' ? 'answer' : 'question'} in text.`);
    if (item != null && !(Number.isSafeInteger(item) && item > 0) && !(typeof item === 'string' && ID.test(item))) return refused(400, 'item is the number or ID of one item.');
    if (data.work_id != null && !(typeof data.work_id === 'string' && ID.test(data.work_id))) return refused(400, 'work_id is the ID in the request.');
    const ids = data.work_id != null ? [data.work_id] : only(convo);
    if (!ids.length) return refused(404, 'No request from a people chat is open in this session. If you are answering one, name its work_id.');
    if (ids.length > 1) return refused(400, `More than one request is open here: ${ids.join(', ')}. Name the one you answer in work_id.`);
    const [id] = ids;
    const entry = open.get(id);
    if (entry?.v === 2) return refused(404, 'No request from a people chat is open in this session.');
    const guard = outboundRedaction(redact);
    let checked;
    try { checked = guard.text(text ?? null); } catch (error) { return refused(error.status ?? 503, error.message); }
    if (entry) Object.assign(entry, { answered: true, asked: state === 'question' });
    const reply = await send(id, { convo_id: convo, state, ...(checked?.trim() ? { text: checked } : {}), ...(item != null ? { item } : {}) },
      key('answer', id, entry?.seq ?? null, state, checked, item ?? null, Math.floor(now() / KEY_BUCKET_MS)), ANSWER_WAITS_MS);
    if (reply.status === 200) {
      if (state === 'done' || state === 'failed') close(id);
      return { status: 200, body: { message: DONE[state], ...(guard.masked ? { redacted: true } : {}) } };
    }
    if (reply.status === 409) {
      close(id);
      return refused(409, reply.data?.detail === 'closed' ? 'This request is already closed. Nothing more to report.'
        : 'This request has ended: the chat or its link to the mission is gone. Stop reporting on it.');
    }
    if (reply.status === 404) return refused(404, 'The journal knows no such request for this session.');
    if (reply.status === 429) return refused(429, 'Too many answers for one request. Finish the work and send nothing more until it is done.');
    if (reply.status === 400) return refused(400, `The journal did not take the answer${typeof reply.data?.detail === 'string' ? `: ${reply.data.detail}` : ''}.`);
    return refused(503, 'The journal did not confirm the answer. Send the same answer again.');
  }

  return { enabled, note, begun, read, waitAgain, finish, requests, refused: refusedBySession, answer, dropped: droppedFromQueue, ended, offered, offers, restarting, reconcile };
}
