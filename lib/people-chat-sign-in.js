// Tells the person that the agent for their chats with people needs a Codex
// sign-in, or what else keeps it from starting: one card each in For you, with a button that does what
// `/login people-chat` does. The card is private to them and lives in the
// bridge's own conversation, so the tap is the bridge's to act on and no
// session or other person sees any of it.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteFileSync } from './atomic-write.js';
import { markerIntegrationSource } from './integration-text.js';
import { tappedAction } from './turn-cause.js';

export const SIGN_IN_LABEL = 'Sign in';
export const NEW_CODE_LABEL = 'New code';
const CHECK_LABEL = 'Check again';
const RETRY_MS = 1500;
// How long a card its person closed stays away while the bridge keeps running.
const CLOSED_MS = 24 * 3600_000;

const STEPS = 'Tap Sign in and this card shows a page and a one-time code. Your own Codex chats keep their sign-in.';
const CHECK_TAP = 'The agent still can’t start. Tap Check again once it is solved. Typed answers do nothing here.';
const TAP = 'The agent still needs its sign-in. Tap Sign in to get a page and a one-time code. Typed answers do nothing here.';
const CODE_TAP = 'Typed answers do nothing here. Enter the code above on its page, or tap New code for another one.';
const inTheWay = reason => reason ? `\n\n**In the way:** ${reason}` : '';
const CARDS = {
  first: {
    title: 'Sign in the agent for your chats with people',
    body: box => `The agent that answers in your chats with people uses Codex on ${box} and needs a sign-in of its own. It can't answer there until you do this once.\n\n${STEPS}`,
  },
  again: {
    title: 'Codex needs you to sign in again',
    body: box => `Codex on ${box} no longer accepts the sign-in of the agent for your chats with people, so it stopped answering there. Only you see this.\n\n${STEPS} Then send your message to the agent again.`,
  },
  blocked: {
    title: 'Codex can’t start for your chats with people',
    body: box => `Codex on ${box} can’t start the agent for your chats with people, so it doesn’t answer there. Your own Codex chats are not affected.\n\nTap Check again once it is solved.`,
    label: CHECK_LABEL, tap: CHECK_TAP,
  },
};

// `signIn(args, how)` is createPeopleChatSignIn (lib/codex-controls.js);
// `client` is lib/items-client.js, or null without a journal.
export function createPeopleChatSignInCard({ client, convoId, box = () => '', file, signIn, works = 'Signed in and checked. The agent can answer in your chats with people now.', retryMs = RETRY_MS, now = Date.now, log = console }) {
  let card; // {key, kind, id?, reason?, asked?, closed?}: the last card, kept across a restart
  let looked = false; // whether this process has looked at that card
  let here = false; // whether this process answered the last tap
  let last = Promise.resolve();

  function load() {
    if (card !== undefined) return;
    try { card = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { card = null; }
    if (typeof card?.key !== 'string' || !Object.hasOwn(CARDS, card.kind)) card = null;
  }
  function save(value) {
    card = value;
    atomicWriteFileSync(file, JSON.stringify(value));
  }
  // One thing at a time, in order. A card that cannot be filed never stops
  // anything else.
  const queue = work => (last = last.then(work).catch(() => { log.warn('Could not update the people chat sign-in card.'); }));

  // Resolves to the answer, also a refusal; throws while the journal is away.
  async function ask(request) {
    for (let attempt = 0; ; attempt++) {
      const answer = await request();
      if (answer?.status >= 200 && answer.status < 500) return answer;
      if (attempt >= 2) throw new Error('The journal did not answer');
      await delay(retryMs);
    }
  }

  const comment = (body, actions) => {
    const [id, key] = [card?.id, randomUUID()];
    return queue(async () => {
      if (id && card?.id === id) await ask(() => client.comment(id, { body, ...(actions ? { actions } : {}) }, { idemKey: key }));
    });
  };

  const labelOf = () => CARDS[card.kind].label ?? SIGN_IN_LABEL;
  const tapOf = () => CARDS[card.kind].tap ?? TAP;

  async function close(text) {
    if (!card) return;
    if (card.id) await ask(() => client.close(card.id, { resolution: 'done', comment: text }));
    save(null);
  }

  async function update(kind, reason) {
    load();
    if (!kind) return close(works);
    if (card && card.kind !== kind) await close('Replaced by a newer card.');
    if (!card) save({ key: `people-chat-sign-in-${randomUUID()}`, kind, ...(reason ? { reason } : {}) });
    if (!card.id) {
      const { title, body } = CARDS[kind];
      const answer = await ask(() => client.create({
        kind: 'question', title, body: `${body(box() || 'this computer')}${inTheWay(card.reason)}`, actions: [labelOf()], labels: ['people-chat'],
        private: true, convo_id: convoId, awaiting: 'user',
      }, { idemKey: card.key }));
      const id = answer.data?.item?.id;
      if (answer.status >= 300 || typeof id !== 'string') throw new Error('The journal refused the card');
      save({ ...card, id });
      log.warn(kind === 'blocked' ? 'Told in For you what keeps the people chat agent from starting.' : `Asked for a people chat sign-in with a card in For you (${kind}).`);
      looked = true;
      return;
    }
    // The person, or an agent of theirs, may have closed it or typed on it.
    const answer = await ask(() => client.get(card.id));
    if (answer.status === 404) { save(null); return update(kind, reason); }
    const item = answer.data?.item;
    const { asked, closed, ...rest } = card;
    const first = !looked;
    looked = true;
    if (item?.state === 'closed') {
      if (!first && !(now() - closed >= CLOSED_MS)) {
        if (!closed) save({ ...card, closed: now() });
        return;
      }
      // The same card again, never a second one.
      await ask(() => client.reopen(card.id, {}));
      await ask(() => client.comment(card.id, { body: tapOf(), actions: [labelOf()] }));
      save(rest);
    } else if (asked && !here) {
      // The code shown before a restart leads nowhere now.
      await ask(() => client.comment(card.id, { body: 'The bridge restarted before the sign-in was done. Tap New code to go on.', actions: [NEW_CODE_LABEL] }));
      save(rest);
    } else if (item?.awaiting === 'agent' && !here) {
      await ask(() => client.comment(card.id, { body: tapOf(), actions: [labelOf()] }));
    }
    if (reason && reason !== card.reason) {
      await ask(() => client.comment(card.id, { body: inTheWay(reason).trim(), actions: [card.asked ? NEW_CODE_LABEL : labelOf()] }));
      save({ ...card, reason });
    }
  }

  return {
    // 'first', 'again', or null when the agent works. `reason` is what else is
    // in the way, for example a file to remove.
    need: (kind, reason = null) => client ? queue(() => update(kind, reason)) : Promise.resolve(),
    // The person's reply on this card. True when it was one, and it is handled.
    onItem(payload) {
      load();
      if (!client || !card?.id || payload?.item_id !== card.id || payload.action !== 'commented' || markerIntegrationSource(payload)
        || !payload.comment) return false;
      const blocked = card.kind === 'blocked';
      if (!(blocked ? [CHECK_LABEL] : [SIGN_IN_LABEL, NEW_CODE_LABEL]).includes(tappedAction(payload.comment))) {
        // Typed words leave the card waiting for an agent, out of For you.
        void comment(card.asked ? CODE_TAP : tapOf(), [card.asked ? NEW_CODE_LABEL : labelOf()]);
        return true;
      }
      here = true;
      if (!blocked) save({ ...card, asked: true });
      void Promise.resolve(signIn([], {
        // Buttons bring an answered card back to For you, with the code on it.
        reply: text => comment(text, [blocked ? CHECK_LABEL : NEW_CODE_LABEL]),
        showCode: ({ url, code }) => comment(`1. Open ${url}\n2. Enter this code: **${code}**\n\nThis card closes when the agent is ready. If the page asks for it, turn on device-code login in ChatGPT's security settings, or ask your workspace admin.`, [NEW_CODE_LABEL]),
      })).catch(() => { log.warn('Could not start the people chat sign-in from its card.'); });
      return true;
    },
  };
}

// The same for a start that Codex refused for another reason. `check` looks
// again: {ok, problem}.
export function createPeopleChatBlockedCard({ check, ...options }) {
  const card = createPeopleChatSignInCard({
    works: 'Codex starts again. The agent can answer in your chats with people now.', ...options,
    signIn: async (_args, { reply }) => {
      const { ok, problem } = await check().catch(() => ({ ok: false }));
      if (ok) await card.need(null);
      else await reply(`Still not working. ${problem ?? 'The check did not finish.'}`);
    },
  });
  return { need: reason => card.need(reason === null ? null : 'blocked', reason), onItem: card.onItem };
}
