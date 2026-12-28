// POST /wake on the loopback API: lets a scheduled job on the same machine
// wake ONE configured conversation with ONE configured, fixed text.
//
// `/send` accepts any text but only reaches a session that is alive, so a
// wake sent after the idle reaper has taken the session down is lost. This
// route delivers the way a timer firing does instead: find the session,
// resume it if it is not running, then route the text through the same
// path a typed message takes (a busy session queues it).
//
// The conversation and the text come from the bridge's environment
// (MATRON_WAKE_CONVO_ID, MATRON_WAKE_TEXT) and never from the request: the
// handler accepts only numeric references when the text contains {{ids}}.
// With either unset the route is off.
//
// Coalescing: a scheduler that fires twice in quick succession (a retry, two
// overlapping jobs) must not stack copies of the same text into a session
// that has not got round to the first one. A wake within COALESCE_MS of the
// last accepted delivery, while that session is still busy or holding queued
// input, answers ok without delivering again; so does one arriving while a
// delivery is still in progress.

import { timingSafeEqual } from 'node:crypto';

export const WAKE_COALESCE_MS = 30_000;

// The header a caller presents the optional wake token in.
export const WAKE_TOKEN_HEADER = 'x-matron-wake-token';

// Whether a request may wake at all. The loopback port is open to every
// local user, so an operator can set MATRON_WAKE_TOKEN and have the
// scheduled job present it; with no token configured the route stays open
// to any local caller, as before. Constant-time compare, on bytes.
export function wakeTokenOk(expected, presented) {
  if (typeof expected !== 'string' || expected === '') return true;
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Build the /wake handler.
 *
 * @param {object} deps
 * @param {string} [deps.convoId] conversation to wake (unset/empty = route off)
 * @param {string} [deps.text] configured text, optionally containing {{ids}} (unset/empty = route off)
 * @param {(convoId: string) => object|null} deps.findSession running session for the convo, if any
 * @param {(convoId: string) => object|null} deps.resumeConvo resume a stopped session; null when it cannot
 * @param {(session: object, text: string, opts: {onLateDelivery: () => void}) => Promise<unknown>} deps.routeText deliver as a typed message would; resolves false when the session refused it, and calls `onLateDelivery` if that text goes in after all
 * @param {(message: string, session: object|null) => void} deps.publishNotice visible notice in the conversation
 * @param {(session: object) => boolean} deps.isPending session is busy or still holds undelivered input
 * @param {() => number} [deps.now] clock, injectable for tests
 * @returns {(ids?: string[]) => Promise<{status: number, body: object}>}
 */
export function createWakeHandler({
  convoId,
  text,
  findSession,
  resumeConvo,
  routeText,
  publishNotice,
  isPending,
  now = Date.now,
}) {
  const configured = typeof convoId === 'string' && convoId.trim() !== ''
    && typeof text === 'string' && text.trim() !== '';
  const acceptsIds = configured && text.includes('{{ids}}');
  const deliveredAt = new Map();
  // The session a refused text went into after all: only its pending work
  // makes a retry a repeat, not that of a session that has replaced it.
  const lateInto = new Map();
  let inFlight = null;

  async function deliver(deliveryText) {
    // Keep each accepted batch until its own window expires: a different
    // batch arriving between a delivery and its retry must not erase it.
    const currentTime = now();
    for (const [acceptedText, at] of deliveredAt) {
      if (currentTime - at >= WAKE_COALESCE_MS) {
        deliveredAt.delete(acceptedText);
        lateInto.delete(acceptedText);
      }
    }
    let session = findSession(convoId);
    const into = lateInto.get(deliveryText);
    if (deliveredAt.has(deliveryText) && session && session.alive && isPending(session) && (!into || into === session)) {
      return { status: 200, body: { ok: true, coalesced: true } };
    }

    let resumed = false;
    if (!session || !session.alive) {
      session = resumeConvo(convoId);
      resumed = !!session;
    }
    if (!session) {
      publishNotice(`⏰ Wake fired, but this conversation's session can't be found or resumed — "${deliveryText}" was not delivered.`, null);
      return { status: 503, body: { error: "the conversation's session can't be found or resumed" } };
    }

    // The delivery path skips the journal mirror (it assumes the client
    // already shows the message), so the chat's visible record is this notice.
    publishNotice(`⏰ Wake: "${deliveryText}"`, session);
    let accepted;
    try {
      // An answer whose Enter was held back is refused here, and may still be
      // submitted by the user afterwards. From then on a retry is a repeat.
      accepted = await routeText(session, deliveryText, {
        onLateDelivery: () => {
          deliveredAt.set(deliveryText, now());
          lateInto.set(deliveryText, session);
        },
      });
    } catch (e) {
      publishNotice(`⚠️ Wake: "${deliveryText}" could not be delivered: ${e?.message ?? e}`, session);
      return { status: 500, body: { error: 'wake delivery failed' } };
    }
    if (accepted === false) {
      publishNotice(`⚠️ Wake: the session did not accept "${deliveryText}".`, session);
      return { status: 503, body: { error: 'the session did not accept the text' } };
    }
    // Recorded only once the text was accepted, so a retry after a failure
    // is delivered rather than coalesced into nothing.
    deliveredAt.set(deliveryText, now());
    lateInto.delete(deliveryText);
    return { status: 200, body: { ok: true, resumed } };
  }

  return async function handleWake(ids = []) {
    if (!configured) return { status: 404, body: { error: 'wake is not configured' } };
    // A template opts in to references, never caller-supplied prose or a
    // different destination. Reject duplicate parameters and oversized lists.
    if (!Array.isArray(ids) || (acceptsIds
      ? ids.length !== 1 || typeof ids[0] !== 'string' || !/^[1-9][0-9]{0,14}(,[1-9][0-9]{0,14}){0,99}$/.test(ids[0])
      : ids.length !== 0)) {
      return { status: 400, body: { error: 'wake requires the configured numeric references' } };
    }
    const deliveryText = acceptsIds ? text.replaceAll('{{ids}}', [...new Set(ids[0].split(','))].join(', ')) : text;

    // Different reference lists must not disappear into the first delivery.
    // Serialize them; identical concurrent wakes share the same outcome.
    while (inFlight) {
      const current = inFlight;
      const result = await current.promise;
      if (current.text === deliveryText) {
        return result.status === 200 ? { status: 200, body: { ok: true, coalesced: true } } : result;
      }
    }
    const pending = { text: deliveryText, promise: deliver(deliveryText) };
    inFlight = pending;
    try {
      return await pending.promise;
    } finally {
      if (inFlight === pending) inFlight = null;
    }
  };
}

// Named wake targets: one bridge can run several conversations that each need
// their own wake (a desk session and a second session beside it on the same
// box). MATRON_WAKE_TARGETS lists the names; each name's conversation and text
// come from MATRON_WAKE_CONVO_ID_<NAME> and MATRON_WAKE_TEXT_<NAME>, with the
// name upper-cased and dashes made underscores ("chat-2" reads
// MATRON_WAKE_CONVO_ID_CHAT_2). POST /wake/<name> wakes that target; the bare
// POST /wake keeps waking MATRON_WAKE_CONVO_ID. As with the bare route, the
// request picks only which configured target, never a conversation or a text.
export const WAKE_TARGET_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WAKE_TARGET_NAME_MAX = 32;

function envSuffix(name) {
  return name.toUpperCase().replace(/-/g, '_');
}

/**
 * The named targets the environment configures. A listed name that is
 * malformed, repeated, or missing its conversation or text is left out and
 * reported in `problems`, so a typo leaves that one target off (404) rather
 * than stopping the bridge.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {{targets: Map<string, {convoId: string, text: string}>, problems: string[]}}
 */
export function wakeTargetsFromEnv(env) {
  const targets = new Map();
  const problems = [];
  const names = String(env.MATRON_WAKE_TARGETS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of names) {
    if (name.length > WAKE_TARGET_NAME_MAX || !WAKE_TARGET_NAME.test(name)) {
      problems.push(`wake target "${name}" is not a valid name (lowercase letters, digits and single dashes)`);
      continue;
    }
    if (targets.has(name)) {
      problems.push(`wake target "${name}" is listed twice`);
      continue;
    }
    const convoId = String(env[`MATRON_WAKE_CONVO_ID_${envSuffix(name)}`] ?? '').trim();
    const text = String(env[`MATRON_WAKE_TEXT_${envSuffix(name)}`] ?? '');
    if (!convoId || !text.trim()) {
      problems.push(`wake target "${name}" needs MATRON_WAKE_CONVO_ID_${envSuffix(name)} and MATRON_WAKE_TEXT_${envSuffix(name)}`);
      continue;
    }
    targets.set(name, { convoId, text });
  }
  return { targets, problems };
}

/**
 * Which wake a request path asks for: '' for the bare /wake, the target name
 * for /wake/<name> (and their /wake-references equivalents), or null when
 * the path is not a wake route at all. Older bridges reject the distinct
 * /wake-references paths instead of acknowledging an unexpanded template. Whether
 * a named target is configured is the caller's lookup (unknown = 404).
 *
 * @param {string} pathname
 * @returns {string|null}
 */
export function wakeRouteName(pathname) {
  if (pathname === '/wake' || pathname === '/wake-references') return '';
  const prefix = pathname.startsWith('/wake-references/') ? '/wake-references/' : '/wake/';
  if (!pathname.startsWith(prefix)) return null;
  const name = pathname.slice(prefix.length);
  return name.length <= WAKE_TARGET_NAME_MAX && WAKE_TARGET_NAME.test(name) ? name : null;
}
