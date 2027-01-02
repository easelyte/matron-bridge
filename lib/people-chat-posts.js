// What a session behind a people chat writes there (chat_post), and how its
// turn ends: a turn without a post leaves its last words for its own person,
// and the journal hears that the request is done (docs/people-chats.md). What
// the guard marked private stays with that person, wherever it was meant for.
// Nothing here knows which agent it is.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createOutboundRedactor, outboundRedaction, withOutboundNotice } from './outbound-redaction.js';
import { usedWords } from './people-chat-guard.js';
import { OPEN, sameLimits, STRICT } from './people-chat-limit.js';
import { quotedTitle } from './people-chat-text.js';
import { isPeerRequest, isUsersOwn } from './turn-cause.js';

const TO = new Set(['chat', 'only_you', 'other_person']);
const SEND_WAITS_MS = [500, 1500];
// How long a turn without a post waits with its last words for that, and how
// long what ran may take to begin a turn of its own once it is over.
const LAST_WORDS_AFTER_MS = 60_000;
const SETTLE_MS = 5000;
const LAST_WORDS_WAITS_MS = [1000, 5000, 30_000];
// How often to look whether what a turn left running is over.
const BACKGROUND_WAITS_MS = [2000, 5000, 15_000];
// How long the next turn waits for the first look at the end of one. Without an
// answer something runs.
const LOOK_MS = 2000;
// The journal's limits for one message, with room for the mark of the cut.
const LINES_MAX = 290;
const LENGTH_MAX = 15_900;

const DOCS_MAX = 10;
const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;

const refused = (status, error) => ({ status, body: { error } });
// The journal's answers about the documents of a post, in words. A
// name in one was chosen by someone else.
const DOC_ERRORS = {
  shared_elsewhere: ({ with: other }) => `is shared with ${quotedTitle(other)} already, and a document is shared with one person at a time. Post a copy of it (docs_create) instead`,
  not_shareable: () => 'can\'t be shared. Post one you made here, or one that is in this chat',
  peer_unsupported: (_, peer) => `can't be opened on ${peer}'s side yet: their Matron is too old. Tell your user`,
  peer_unreachable: (_, peer) => `can't be shared now: ${peer}'s server isn't reachable. Try again later`,
  docs_off: () => 'can\'t be shared: sharing documents is off here. Tell your user',
};
const docError = ({ status, data }) => (status === 200 ? null : Object.hasOwn(DOC_ERRORS, data?.error ?? '') ? DOC_ERRORS[data.error] : null);
const lost = reply => (reply.status === 0 || reply.status >= 500) && !docError(reply);

function cut(text) {
  const short = text.split('\n').slice(0, LINES_MAX).join('\n').slice(0, LENGTH_MAX).replace(/[\uD800-\uDBFF]$/, '');
  return short === text ? text : `${short}\n…`;
}

// `made`: knows which files the running turn made (lib/people-chat-made.js).
// `hasBackground(session)`: whether something a turn started still runs.
// `stateNow(session)`: how much its turn may do (lib/people-chat-limit.js), as
// `limits`; reads the chat's documents again.
export function createChatPosts({ work, request, convoIdFor, names, guard, files: chatFiles, refresh = async () => {}, stateNow = async () => ({ limits: STRICT }), made = null, hasBackground = async () => false, redact = createOutboundRedactor(), wait = ms => delay(ms, undefined, { ref: false }), patience = () => delay(LOOK_MS, true, { ref: false }), log = console }) {
  // By conversation, as a crash gives it another session object. A job is
  // what the running turn did so far; a held one ended while something it
  // started still runs. `told`: the journal knows how it ended. `answered`: the
  // requests its posts were about, by id. `looks`: whether something of a held
  // one runs, `sure` once that is known. `level`: its turn's limits.
  // `after`: what the last turn used and its level, for a turn that begins by
  // itself. Only one that somebody asked for begins without them.
  const jobs = new Map();
  const held = new Map();
  const after = new Map();
  const newJob = () => ({ posted: false, text: '', stopped: false, told: false, answered: new Set() });

  const inTurn = session => session.busy || !!session.currentTurn;
  const wasAsked = ({ currentTurn }) => isUsersOwn(currentTurn?.causes) || isPeerRequest(currentTurn?.causes);
  const before = session => (inTurn(session) && !wasAsked(session) ? after.get(convoIdFor(session)) : null);
  // A turn somebody asked for has the marks of the one before it only when that
  // one left something running.
  const unsure = session => held.get(convoIdFor(session))?.sure === false && wasAsked(session);
  async function looked(session) { if (unsure(session)) await held.get(convoIdFor(session)).looks; }

  function current(session) {
    const convo = convoIdFor(session);
    if (!inTurn(session)) return held.get(convo) ?? newJob();
    if (!jobs.has(convo)) {
      jobs.set(convo, newJob());
      if (!unsure(session)) guard.takeOver(session);
    }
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

  // The open requests: those of the turn with these causes, and the rest. An
  // earlier turn may have left one open, and it may be the other person's.
  function requestsOf(session, causes) {
    const convo = convoIdFor(session);
    const refs = new Set((causes ?? []).map(({ ref }) => ref));
    const all = work.requests(convo).map(request => ({ ...request, ref: `${convo}:${request.seq}` }));
    return { here: all.filter(({ ref }) => refs.has(ref)), others: all.filter(({ ref }) => !refs.has(ref)) };
  }
  // Whether the turn that runs now still does, for what takes a while. Always
  // for what one left running.
  function stillRuns(session) {
    if (!inTurn(session) || beforeSleep(session)) return () => true;
    const job = current(session);
    return () => jobs.get(convoIdFor(session)) === job;
  }

  // The request a post answers: the first one of the turn without a post, of
  // those the agent has read. What a turn left running, and a turn that begins
  // by itself, still answer the last one; what the person typed into the
  // session doesn't.
  const last = new Map();
  function aboutNow(session, { answered }) {
    const causes = session.currentTurn?.causes;
    const { here, others } = requestsOf(session, causes);
    const read = here.filter(({ unread }) => !unread);
    if (here.length) return read.find(({ id }) => !answered.has(id)) ?? read.at(-1) ?? here[0];
    return isUsersOwn(causes) ? null : others.at(-1) ?? last.get(convoIdFor(session)) ?? null;
  }
  const postBody = (workId, used, more) => ({
    work_id: workId, to: 'chat', private: used.length > 0, auto: false, why: used.length ? 'private' : null, used, docs: [], files: [], ...more,
  });

  // The bridge asks a session for its mission's status before it sleeps, and
  // compacts it. Nobody in the chat asked for that, so nothing of it goes there.
  const beforeSleep = ({ currentTurn }) => !!currentTurn?.causes?.length && currentTurn.causes.every(cause => cause?.kind === 'handoff');

  // ---- chat_post --------------------------------------------------------------

  function answerWords(session, reply, { body: { used, files }, secret, strict }) {
    const { me, peer, elsewhere } = names(session);
    const file = files.length > 1 ? 'files' : 'file';
    if (reply.shown_to === 'both') {
      const readOnly = Array.isArray(reply.docs) && reply.docs.some(doc => doc?.role === 'comment');
      // Not every other server takes files: it gets their names then.
      const seen = !elsewhere || !files.length ? 'Both can see it.' : reply.files_cross === true ? `Both can see it, and ${peer} gets the ${file} too.`
        : `Both can see the text. ${peer} is on another server, which may take only the name of the ${file}, not the ${file}.`;
      return `Posted. ${seen}${readOnly ? ` ${peer} can comment on the document, not change it.` : ''}`;
    }
    if (secret) return `Only ${me} sees this, because ${quotedTitle(secret)} looks like it holds a secret. ${me} can show it to ${peer}.`;
    if (strict) return `Only ${me} sees this so far. In this chat ${me} looks at each post first and shows it to ${peer} with a tap.`;
    if (reply.why === 'file') return `Only ${me} sees this so far. ${me} looks at the ${file} first and shows it to ${peer} with a tap. Don't post it again.`;
    return used.length ? `Only ${me} sees this, because you used ${usedWords(used, `${me}'s`)}. ${me} can show it to ${peer}.` : `Posted. Only ${me} sees it.`;
  }

  function refusal(session, reply) {
    const words = docError(reply);
    if (words) return refused(reply.status, `Nothing was posted: the document ${DOC_ID.test(reply.data.doc_id) ? reply.data.doc_id : ''} ${words(reply.data, names(session).peer)}.`.replace('  ', ' '));
    if (lost(reply)) return refused(503, 'The journal did not confirm the post. Call chat_post again with exactly the same arguments: it won\'t appear twice.');
    if (reply.status === 400) return refused(400, `Nothing was posted${typeof reply.data?.detail === 'string' ? `: ${reply.data.detail}` : '.'}`);
    if (reply.status === 409 && reply.data?.error === 'not_open') return refused(409, 'Nothing was posted: this chat isn\'t open any more.');
    return refused(reply.status, 'Nothing was posted: the journal did not take it.');
  }

  async function post(session, input) {
    const job = beforeSleep(session) ? newJob() : current(session);
    const { answered } = job;
    const about = aboutNow(session, job);
    // Marked before it is sent: two at once are about one request each.
    const first = !!about && !answered.has(about.id);
    if (first) answered.add(about.id);
    // All of this is about the turn that runs now, or about what one left
    // running: another may begin while this waits.
    const still = stillRuns(session);
    const used = inTurn(session) ? [] : guard.marks(session);
    await looked(session);
    const out = await write(session, input, { about, job, used, isOver: () => !still() });
    if (first && out.status !== 200) answered.delete(about.id);
    return out;
  }

  async function write(session, input, { about, job, used: usedBefore, isOver }) {
    // The other person reads the answer to what they asked, when the agent
    // names nobody.
    const { text, to = about?.by === 'peer' ? 'other_person' : 'chat', docs = [], files: paths = [] } = input;
    if (typeof text !== 'string' || !text.trim()) return refused(400, 'Write the message in text.');
    if (!TO.has(to)) return refused(400, 'to is chat, only_you or other_person.');
    if (!Array.isArray(docs) || docs.length > DOCS_MAX || !docs.every(id => typeof id === 'string' && DOC_ID.test(id)) || new Set(docs).size < docs.length) return refused(400, `docs takes up to ${DOCS_MAX} document ids, each once.`);
    if (beforeSleep(session)) return refused(409, 'Nothing was posted: this turn comes from the bridge, not from the chat. Answer it here, in one line.');
    const { limits } = await stateNow(session);
    const strange = guard.notHere(session, docs, limits);
    if (strange) return refused(403, `Nothing was posted: the document ${strange} isn't shared in this chat, and wasn't made here. Your user can put it in themselves.`);
    const found = paths.length ? await chatFiles.find(session, paths) : { files: [] };
    if (found.refused) return found.refused;
    // The same call after a lost answer is the same post.
    const call = JSON.stringify([text, to, docs, found.files]);
    let sending = session._chatPostLost?.call === call ? session._chatPostLost : null;
    if (!sending) {
      const secrets = outboundRedaction(redact);
      let safe;
      let secret;
      let sent;
      let crosses = false;
      try {
        safe = secrets.text(text);
        // It matters where the other person is on another server, and for the
        // person's own request.
        const counts = async () => found.files.length > 0 && names(session).elsewhere && about?.by !== 'peer' && !!await made?.counts(session);
        crosses = await counts();
        const stamps = new Map(crosses ? found.files.map(({ realTarget }) => [realTarget, made.stampOf(session, realTarget)]) : []);
        secret = await chatFiles?.withSecret(found.files) ?? null;
        sent = found.files.length ? await chatFiles.upload(found.files, name => secrets.text(name),
          crosses ? { take: file => made.take(session, file, stamps.get(file)), stillMade: (file, taken) => made.stillMade(session, file, taken) } : null) : found;
        crosses &&= await counts();
      } catch (error) { return refused(error.status ?? 503, error.status ? error.message : 'Nothing was posted: a file could not be checked.'); }
      if (sent.refused) return sent.refused;
      // The journal does the same, but goes by what is set now, not by what the turn began with.
      const strict = limits.posts === 'ok' && to !== 'only_you';
      if (isOver()) return refused(409, 'Nothing was posted: the turn this belongs to is over.');
      const used = guard.merge(usedBefore, guard.marks(session), guard.docMarks(session, docs), guard.fileMarks(session, found.files.map(file => file.realTarget)));
      sending = { call, key: randomUUID(), masked: secrets.masked, secret, strict,
        body: postBody(about?.id ?? null, used, { text: safe, to, docs, files: sent.files.map(({ made: isMade, ...file }) => (isMade && crosses && !used.length ? { ...file, made: true } : file)),
          ...(to === 'only_you' && !used.length ? { why: 'asked' } : {}),
          ...(strict ? { to: 'only_you', ...(session._chatView?.level && !used.length ? { why: 'strict' } : {}) } : {}), ...(secret ? { to: 'only_you', why: 'secret' } : {}) }) };
    }
    const reply = await send(session, sending, SEND_WAITS_MS);
    session._chatPostLost = lost(reply) ? sending : null;
    if (reply.status !== 200) return refusal(session, reply);
    job.posted = true;
    // Who can open them has changed.
    if (docs.length) await refresh(session);
    return { status: 200, body: { message: withOutboundNotice(answerWords(session, reply.data, sending), { redacted: sending.masked }) } };
  }

  // ---- the end of a turn --------------------------------------------------------

  // Its last words, for its own person alone. False when there are none, or
  // they could not be posted.
  async function lastWords(session, job, workId) {
    if (!job.text) return false;
    try {
      const text = cut(outboundRedaction(redact).text(job.text));
      const reply = await send(session, { key: randomUUID(), body: postBody(workId, job.used, { text, to: 'only_you', auto: true, why: 'not_posted' }) }, LAST_WORDS_WAITS_MS);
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

  // Waits for what the turn left running, and with it for the end of its
  // marks and its level. The next turn takes the job over. Something that runs
  // for good keeps the last words back for a while only.
  const lasts = job => job.used.length > 0 || (!!job.level && !sameLimits(job.level, OPEN));
  async function hold(session, job, requests) {
    const convo = convoIdFor(session);
    Object.assign(job, { requests, sure: false, looks: Promise.race([hasBackground(session).catch(() => true), patience()]) });
    held.set(convo, job);
    let waited = 0;
    let runs = await job.looks;
    job.sure = true;
    if (held.get(convo) !== job) return;
    if (runs && inTurn(session)) guard.takeOver(session);
    for (let attempt = 0; runs; attempt++) {
      if (!attempt && job.used.length) guard.leftRunning(session, job.used);
      const ms = BACKGROUND_WAITS_MS[Math.min(attempt, BACKGROUND_WAITS_MS.length - 1)];
      await wait(ms);
      waited += ms;
      if (held.get(convo) !== job) return;
      if ((job.posted || waited >= LAST_WORDS_AFTER_MS) && !job.told) {
        job.told = true;
        await finish(session, job, requests);
        if (!lasts(job)) break;
      }
      runs = await hasBackground(session);
    }
    if (waited && lasts(job)) await wait(SETTLE_MS);
    if (held.get(convo) !== job) return;
    if (inTurn(session) && (waited || !wasAsked(session))) guard.takeOver(session);
    held.delete(convo);
    if (waited && job.used.length) guard.ranOut(session);
    if (!job.told) await finish(session, job, requests);
  }

  return {
    post, looked, stillRuns,
    // The limits of what an earlier turn left running, and of the one a turn
    // that begins by itself comes after.
    heldLevels: session => [held.get(convoIdFor(session))?.level, before(session)?.level].filter(Boolean),
    isStopped: session => !!jobs.get(convoIdFor(session))?.stopped,
    heldMarks: session => [...held.get(convoIdFor(session))?.used ?? [], ...before(session)?.used ?? []],
    // The words of a reply, as its own person sees them in the session.
    said(session, text) { if (text && !beforeSleep(session)) current(session).text = text; },
    // The person stopped the turn.
    stopped(session) { current(session).stopped = true; },
    // Another process takes the turn's place.
    replaced: session => { jobs.delete(convoIdFor(session)); },
    // A turn ended, before the next one can begin. `failed`: with an error;
    // `goesOn`: it is taken up again later by itself; `why`: what kept the
    // agent from doing all of it, for its own person; `level`: how much it could
    // do, which counts for as long as something of it runs.
    async turnEnded(session, { causes = null, failed = false, goesOn = false, why = null, level = null } = {}) {
      // A question of the agent is open: the answer goes on with this turn.
      if (session.waitingForAnswer) return;
      const convo = convoIdFor(session);
      // Those of this turn come last: its words are about them.
      const { here, others } = requestsOf(session, causes);
      let requests = [...others, ...here];
      let before = held.get(convo)?.told ? null : held.get(convo);
      // What one person asked never ends with an answer to the other. One
      // that goes on later stays open.
      let apart = null;
      const whose = here.at(-1)?.by ?? (isUsersOwn(causes) ? 'me' : null);
      if (whose && before?.requests?.length && (before.requests.at(-1).by === 'peer') !== (whose === 'peer')) {
        const theirs = new Set(before.requests.map(({ id }) => id));
        apart = before.goesOn ? null : finish(session, before, before.requests);
        requests = requests.filter(({ id }) => !theirs.has(id));
        before = null;
      }
      const now = jobs.get(convo) ?? newJob();
      const said = now.text || before?.text || '';
      const job = { ...now, posted: now.posted || !!before?.posted, text: why ? [said, why].filter(Boolean).join('\n\n') : said, used: guard.marks(session), level };
      jobs.delete(convo);
      held.delete(convo);
      after.set(convo, { used: job.used, level });
      if (here.length || (requests.length && !isUsersOwn(causes))) last.set(convo, requests.at(-1));
      else if (isUsersOwn(causes)) last.delete(convo);
      if (goesOn) { held.set(convo, { ...job, requests, goesOn, sure: true }); return apart; }
      guard.clear(session);
      const fails = failed && !job.posted && !job.stopped;
      // Something the person typed into the session itself has its answer there.
      const nothing = !requests.length && (isUsersOwn(causes) || !job.text);
      job.told = fails || nothing || job.posted || job.stopped;
      const failing = async () => {
        if (why) await lastWords(session, job, requests.at(-1)?.id ?? null);
        return work.finish(requests.map(({ id }) => id), 'failed');
      };
      const telling = fails ? failing() : job.told && !nothing ? finish(session, job, requests) : null;
      if (!job.told || lasts(job)) await hold(session, job, requests);
      await Promise.all([telling, apart]);
    },
    // The process is gone, and the turn with it. `why`: the bridge ended it.
    async over(session, { why = null } = {}) {
      const convo = convoIdFor(session);
      const { here, others } = requestsOf(session, session.currentTurn?.causes);
      const requests = [...others, ...here];
      const posted = !why && (jobs.get(convo)?.posted || held.get(convo)?.posted);
      const used = guard.marks(session);
      jobs.delete(convo);
      held.delete(convo);
      last.delete(convo);
      after.set(convo, { used, level: after.get(convo)?.level ?? null });
      guard.clear(session);
      if (why) await lastWords(session, { text: why, used }, requests.at(-1)?.id ?? null);
      return work.finish(requests.map(({ id }) => id), posted ? 'done' : 'failed');
    },
  };
}
