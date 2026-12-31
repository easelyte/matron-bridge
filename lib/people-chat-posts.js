// What a session behind a people chat writes there (chat_post), and how its
// turn ends: a turn without a post leaves its last words for its own person,
// and the journal hears that the request is done (docs/people-chats.md).
// Nothing here knows which agent it is.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createOutboundRedactor, outboundRedaction, withOutboundNotice } from './outbound-redaction.js';
import { isUsersOwn } from './turn-cause.js';

const TO = new Set(['chat', 'only_you', 'other_person']);
const SEND_WAITS_MS = [500, 1500];
const LAST_WORDS_WAITS_MS = [1000, 5000, 30_000];
// How often to look whether what a turn left running is over.
const BACKGROUND_WAITS_MS = [2000, 5000, 15_000];
// The journal's limits for one message, with room for the mark of the cut.
const LINES_MAX = 290;
const LENGTH_MAX = 15_900;

const refused = (status, error) => ({ status, body: { error } });
const lost = ({ status }) => status === 0 || status >= 500;

function cut(text) {
  const short = text.split('\n').slice(0, LINES_MAX).join('\n').slice(0, LENGTH_MAX).replace(/[\uD800-\uDBFF]$/, '');
  return short === text ? text : `${short}\n…`;
}

// `hasBackground(session)`: whether something a turn started still runs.
export function createChatPosts({ work, request, convoIdFor, names, hasBackground = async () => false, redact = createOutboundRedactor(), wait = ms => delay(ms, undefined, { ref: false }), log = console }) {
  // By conversation, as a crash gives it another session object. A job is
  // what the running turn did so far; a held one ended while something it
  // started still runs.
  const jobs = new Map();
  const held = new Map();
  const newJob = () => ({ posted: false, text: '', stopped: false });

  function current(session) {
    const convo = convoIdFor(session);
    if (!session.busy && !session.currentTurn) return held.get(convo) ?? newJob();
    if (!jobs.has(convo)) jobs.set(convo, newJob());
    return jobs.get(convo);
  }

  const path = session => `/conversations/${encodeURIComponent(convoIdFor(session))}/chat-posts`;
  async function send(session, { key, body }, waits) {
    for (let attempt = 0; ; attempt++) {
      const reply = await request('POST', path(session), { body, idemKey: key });
      if (!lost(reply) || attempt >= waits.length) return reply;
      await wait(waits[attempt]);
    }
  }

  const newest = session => work.requests(convoIdFor(session)).at(-1)?.id ?? null;
  const postBody = (session, more) => ({ work_id: newest(session), to: 'chat', private: false, auto: false, why: null, used: [], docs: [], files: [], ...more });

  // ---- chat_post --------------------------------------------------------------

  function answerWords(session, reply) {
    const { me } = names(session);
    return reply.shown_to === 'both' ? 'Posted. Both can see it.' : `Posted. Only ${me} sees it.`;
  }

  function refusal(reply) {
    if (lost(reply)) return refused(503, 'The journal did not confirm the post. Call chat_post again with exactly the same arguments: it won\'t appear twice.');
    if (reply.status === 400) return refused(400, `Nothing was posted${typeof reply.data?.detail === 'string' ? `: ${reply.data.detail}` : '.'}`);
    if (reply.status === 409 && reply.data?.error === 'not_open') return refused(409, 'Nothing was posted: this chat isn\'t open any more.');
    return refused(reply.status, 'Nothing was posted: the journal did not take it.');
  }

  async function post(session, input) {
    const { text, to = 'chat' } = input;
    if (typeof text !== 'string' || !text.trim()) return refused(400, 'Write the message in text.');
    if (!TO.has(to)) return refused(400, 'to is chat, only_you or other_person.');
    const job = current(session);
    // The same call after a lost answer is the same post.
    const call = JSON.stringify([text, to]);
    let sending = session._chatPostLost?.call === call ? session._chatPostLost : null;
    if (!sending) {
      const guard = outboundRedaction(redact);
      let safe;
      try { safe = guard.text(text); } catch (error) { return refused(error.status ?? 503, error.message); }
      sending = { call, key: randomUUID(), masked: guard.masked, body: postBody(session, { text: safe, to }) };
    }
    const reply = await send(session, sending, SEND_WAITS_MS);
    session._chatPostLost = lost(reply) ? sending : null;
    if (reply.status !== 200) return refusal(reply);
    job.posted = true;
    return { status: 200, body: { message: withOutboundNotice(answerWords(session, reply.data), { redacted: sending.masked }) } };
  }

  // ---- the end of a turn --------------------------------------------------------

  // Its last words, for its own person alone. False when there are none, or
  // they could not be posted.
  async function lastWords(session, job, workId) {
    if (!job.text) return false;
    try {
      const text = cut(outboundRedaction(redact).text(job.text));
      const reply = await send(session, { key: randomUUID(), body: postBody(session, { work_id: workId, text, to: 'only_you', auto: true, why: 'not_posted' }) }, LAST_WORDS_WAITS_MS);
      if (reply.status === 200) return true;
      log.warn('Could not post the last words of a people chat turn.');
    } catch { log.warn('The last words of a people chat turn were withheld.'); }
    return false;
  }

  async function finish(session, job, requests) {
    const ids = requests.map(({ id }) => id);
    if (job.posted || job.stopped) return work.finish(ids, 'done');
    const said = await lastWords(session, job, ids.at(-1) ?? null);
    const quiet = requests.filter(({ command }) => !said && !command).map(({ id }) => id);
    return Promise.all([work.finish(quiet, 'no_answer'), work.finish(ids.filter(id => !quiet.includes(id)), 'done')]);
  }

  // Waits for what the turn left running. The next turn takes the job over.
  async function hold(session, job, requests) {
    const convo = convoIdFor(session);
    held.set(convo, job);
    for (let attempt = 0; await hasBackground(session); attempt++) {
      await wait(BACKGROUND_WAITS_MS[Math.min(attempt, BACKGROUND_WAITS_MS.length - 1)]);
      if (held.get(convo) !== job) return undefined;
      if (job.posted) break;
    }
    if (held.get(convo) !== job) return undefined;
    held.delete(convo);
    return finish(session, job, requests);
  }

  return {
    post,
    // The words of a reply, as its own person sees them in the session.
    said(session, text) { if (text) current(session).text = text; },
    // The person stopped the turn.
    stopped(session) { current(session).stopped = true; },
    // A turn ended, before the next one can begin. `failed`: with an error;
    // `goesOn`: it is taken up again later by itself.
    turnEnded(session, { causes = null, failed = false, goesOn = false } = {}) {
      // A question of the agent is open: the answer goes on with this turn.
      if (session.waitingForAnswer) return undefined;
      const convo = convoIdFor(session);
      const before = held.get(convo);
      const now = jobs.get(convo) ?? newJob();
      const job = { posted: now.posted || !!before?.posted, text: now.text || before?.text || '', stopped: now.stopped };
      jobs.delete(convo);
      held.delete(convo);
      const requests = work.requests(convo);
      if (goesOn) { held.set(convo, job); return undefined; }
      if (failed && !job.posted && !job.stopped) return work.finish(requests.map(({ id }) => id), 'failed');
      // Something the person typed into the session itself has its answer there.
      if (!requests.length && (isUsersOwn(causes) || job.posted || !job.text)) return undefined;
      return job.posted || job.stopped ? finish(session, job, requests) : hold(session, job, requests);
    },
    // The process is gone, and the turn with it.
    over(session) {
      const convo = convoIdFor(session);
      const posted = jobs.get(convo)?.posted || held.get(convo)?.posted;
      jobs.delete(convo);
      held.delete(convo);
      return work.finish(work.requests(convo).map(({ id }) => id), posted ? 'done' : 'failed');
    },
  };
}
