import { takesSeveralAnswers, tickableOptions } from './several-answers.js';

// Turn a PromptDetector-classified prompt (see lib/prompt-detector.js) into
// reply buttons, and map a button tap back to the keystroke response that
// InteractiveSession.respondToPrompt expects. Pure + unit-testable; the bridge
// wires these into handleInteractivePrompt and the button-response handler.
//
// promptButtons returns null when the prompt can't be cleanly turned into a
// single-select button set — the caller then falls back to the text rendering.
// A free-text slot (freeTextIdx set, e.g. plan-mode's "Tell Claude what to
// change") falls back to text so the user can still type a freeform reply.

export const INCOMPLETE_PROMPT_NOTICE = 'Claude is waiting for a prompt that the bridge cannot show in full. Replies are blocked. Send !screen to see the terminal, or !esc to cancel it.';

// How long Claude gets to take an Esc before it is asked to draw its screen
// again (cancelInteractivePrompt).
export const ESC_REDRAW_MS = 400;

export function stripPromptBidi(text) {
  return String(text).replace(/\p{Bidi_Control}/gu, '');
}

export function promptQuestionForDisplay(prompt) {
  const heading = stripPromptBidi(prompt?.question || 'Claude is asking');
  if (!prompt?.context) return heading;
  const context = stripPromptBidi(prompt.context);
  const fence = '`'.repeat(Math.max(3, ...[...context.matchAll(/`+/g)].map(m => m[0].length + 1)));
  return `${heading}\n\nFull captured context:\n${fence}text\n${context}\n${fence}`;
}

export function cancelInteractivePrompt(session) {
  // The chat lets go of a question once it is answered, but its menu is still
  // open while that answer is on its way. The next one may be open too, before
  // the chat has shown it. Esc ends both, so look first.
  const answering = !!session._pendingPromptAnswerDelivery || !!session.iv?.menuUnread;
  if (session.iv?.sendKeystroke('esc') !== true) return false;
  const waitingForPrompt = answering || session.pendingInteractivePrompt || session.pendingUnclassifiedPrompt
    || session.iv.detector?.promptIncomplete || session.iv.detector?.cancelling;
  session.pendingInteractivePrompt = null;
  if (waitingForPrompt && session.iv.detector) {
    session.pendingUnclassifiedPrompt = true;
    const { iv } = session;
    iv.detector.cancelPendingPrompt(() => { session.pendingUnclassifiedPrompt = false; });
    // The dismissal is confirmed by a fresh idle screen, and Claude draws next
    // to nothing when Esc closes a prompt, or when there was none to close: the
    // chat then stayed blocked for good. So have Claude draw its whole screen
    // again once the Esc has been taken.
    const redraw = setTimeout(() => {
      if (iv.alive && iv.detector.cancelling && typeof iv.redraw === 'function') iv.redraw();
    }, ESC_REDRAW_MS);
    redraw.unref?.();
  } else {
    session.pendingUnclassifiedPrompt = false;
    session.iv.detector?.reset();
  }
  return true;
}

export function promptButtons(prompt) {
  if (!prompt || !Array.isArray(prompt.options) || prompt.options.length === 0) return null;
  if (prompt.questionComplete === false || !prompt.id) return null;
  if (prompt.freeTextIdx != null) return null;
  if (prompt.multiSelect) return null;
  const severalAnswers = takesSeveralAnswers(prompt);
  const options = severalAnswers ? tickableOptions(prompt) : prompt.options;
  const buttons = [];
  for (let i = 0; i < options.length; i++) {
    const label = stripPromptBidi((options[i] && options[i].label) || '').trim();
    if (!label) return null; // can't label a button — fall back to text
    buttons.push({ id: `prompt-opt-${prompt.id}-${i}`, label, value: `prompt-opt:${prompt.id}:${i}` });
  }
  // Its Submit row has no number, so it gets a button of its own.
  if (severalAnswers) {
    buttons.push({ id: `prompt-opt-${prompt.id}-submit`, label: 'Submit', value: `prompt-opt:${prompt.id}:submit` });
  }
  return { buttons, mode: 'pick_one' };
}

// A tap must name this prompt, including when its journal echo has not arrived
// yet. Labels and bare indices are deliberately not wire identities.
export function resolveInteractivePromptChoice(prompt, choice) {
  const built = promptButtons(prompt);
  if (!built || typeof choice !== 'string') return null;
  const index = built.buttons.findIndex(b => b.value === choice || b.id === choice);
  if (index < 0) return null;
  // The Submit button comes last and is no option.
  return { index, option: built.buttons[index], submit: takesSeveralAnswers(prompt) && index === built.buttons.length - 1 };
}

export function promptResponseForButton(prompt, index) {
  if (!prompt || !Array.isArray(prompt.options)) return null;
  if (prompt.questionComplete === false) return null;
  if (!Number.isInteger(index) || index < 0 || index >= prompt.options.length) return null;
  if (prompt.kind === 'arrow-menu') return { kind: 'arrow-menu', key: String(index) };
  // yes-no / numbered / lettered: the detector stores the keystroke key on the
  // option (e.g. 'y'/'n', '1'/'2', 'a'/'b').
  const key = prompt.options[index].key;
  if (key === undefined || key === null) return null;
  return { kind: prompt.kind, key: String(key) };
}
