// Tells the person that the agent for their chats with people needs a Codex
// sign-in: one card in For you, with a button that does what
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
const RETRY_MS = 1500;

const STEPS = 'Tap Sign in and this card shows a page and a one-time code. Your own Codex chats keep their sign-in.';
const CARDS = {
  first: {
    title: 'Sign in the agent for your chats with people',
    body: box => `The agent that answers in your chats with people uses Codex on ${box} and needs a sign-in of its own. It can't answer there until you do this once.\n\n${STEPS}`,
  },
  again: {
    title: 'Codex needs you to sign in again',
    body: box => `Codex on ${box} no longer accepts the sign-in of the agent for your chats with people, so it stopped answering there. Only you see this.\n\n${STEPS} Then send your message to the agent again.`,
  },
};

// `signIn(args, how)` is createPeopleChatSignIn (lib/codex-controls.js);
// `client` is lib/items-client.js, or null without a journal.
export function createPeopleChatSignInCard({ client, convoId, box = () => '', file, signIn, retryMs = RETRY_MS, log = console }) {
  let card; // {key, kind, id?, asked?}: the open card, kept across a restart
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

  async function close(text) {
    if (!card) return;
    if (card.id) await ask(() => client.close(card.id, { resolution: 'done', comment: text }));
    save(null);
  }

  async function update(kind) {
    load();
    if (!kind) return close('Signed in and checked. The agent can answer in your chats with people now.');
    if (card && card.kind !== kind) await close('Replaced by a newer card.');
    if (!card) save({ key: `people-chat-sign-in-${randomUUID()}`, kind });
    if (!card.id) {
      const { title, body } = CARDS[kind];
      const answer = await ask(() => client.create({
        kind: 'question', title, body: body(box() || 'this computer'), actions: [SIGN_IN_LABEL], labels: ['people-chat'],
        private: true, convo_id: convoId, awaiting: 'user',
      }, { idemKey: card.key }));
      const id = answer.data?.item?.id;
      if (answer.status >= 300 || typeof id !== 'string') throw new Error('The journal refused the card');
      save({ ...card, id });
      log.warn(`Asked for a people chat sign-in with a card in For you (${kind}).`);
    } else if (card.asked && !here) {
      // The code shown before a restart leads nowhere now.
      const { asked: _asked, ...rest } = card;
      await ask(() => client.comment(card.id, { body: 'The bridge restarted before the sign-in was done. Tap New code to go on.', actions: [NEW_CODE_LABEL] }));
      save(rest);
    }
  }

  return {
    // 'first', 'again', or null when the agent works.
    need: kind => client ? queue(() => update(kind)) : Promise.resolve(),
    // The person's tap on this card. True when it was one, and it is handled.
    onItem(payload) {
      load();
      if (!client || !card?.id || payload?.item_id !== card.id || payload.action !== 'commented' || markerIntegrationSource(payload)
        || ![SIGN_IN_LABEL, NEW_CODE_LABEL].includes(tappedAction(payload.comment))) return false;
      here = true;
      save({ ...card, asked: true });
      void Promise.resolve(signIn([], {
        // Buttons bring an answered card back to For you, with the code on it.
        reply: text => comment(text, [NEW_CODE_LABEL]),
        showCode: ({ url, code }) => comment(`1. Open ${url}\n2. Enter this code: **${code}**\n\nThis card closes when the agent is ready. If the page asks for it, turn on device-code login in ChatGPT's security settings, or ask your workspace admin.`, [NEW_CODE_LABEL]),
      })).catch(() => { log.warn('Could not start the people chat sign-in from its card.'); });
      return true;
    },
  };
}
