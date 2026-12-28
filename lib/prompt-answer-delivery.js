import { samePrompt } from './prompt-detector.js';

function deliveryError(error, fallback) {
  if (error instanceof Error) return error;
  if (typeof error === 'string' && error) return new Error(error);
  return new Error(fallback);
}

// Set on the session while an answer is on its way. `outcome` resolves to
// whether it was delivered. An answer whose Enter was held back may still go
// in later, when the user sends the Enter: `onLateDelivery`, if a caller set
// one, is told so.
function startDelivery(session) {
  const token = {};
  token.outcome = new Promise((resolve) => { token.settle = resolve; });
  session._pendingPromptAnswerDelivery = token;
  return token;
}

function finishDelivery(session, token, delivered, callback, value) {
  try {
    callback?.(value);
  } finally {
    if (session._pendingPromptAnswerDelivery === token) {
      session._pendingPromptAnswerDelivery = null;
    }
    token.settle(delivered);
    session.iv?.emit?.('answer-delivery-ended');
  }
}

// A prompt answer sent through Claude's stream-json stdin is not dispatched
// merely because write() did not throw synchronously. Keep provider handoffs
// blocked until the Writable callback confirms the chunk, then record it.
export function writePromptAnswer(session, payload, { onDelivered, onError } = {}) {
  const stream = session?.proc?.stdin;
  if (!stream || typeof stream.write !== 'function') {
    onError?.(new Error('Claude stdin is unavailable.'));
    return false;
  }

  const token = startDelivery(session);
  let settled = false;
  let synchronousFailure = false;
  let writing = true;

  const settle = (error) => {
    if (settled) return;
    settled = true;
    if (error) {
      if (writing) synchronousFailure = true;
      finishDelivery(
        session,
        token,
        false,
        onError,
        deliveryError(error, 'Claude rejected the prompt answer.'),
      );
      return;
    }
    finishDelivery(session, token, true, onDelivered);
  };

  try {
    // A false return means backpressure, not rejection; the callback remains
    // the success/failure signal for this accepted chunk.
    stream.write(payload, settle);
  } catch (error) {
    settle(error);
    writing = false;
    return false;
  }
  writing = false;
  return !synchronousFailure;
}

// Picks an option of Claude's menu. The answer counts as delivered once its
// Enter is in, not when its first keys are. A digit needs no Enter, so it
// counts at once. When the Enter is held back, 'answer-not-taken' tells the
// user, and `onDelivered` never runs.
export function sendPromptPick(session, response, onDelivered) {
  const { iv } = session;
  if (iv.respondToPrompt(response) !== true) return false;
  const token = startDelivery(session);
  const settle = (delivered) => finishDelivery(session, token, delivered, delivered ? onDelivered : null);
  if (iv.answerState === 'typing') iv.once('answer-settled', settle);
  else settle(true);
  return true;
}

// Submits a question that takes several answers. It counts as delivered once
// the Enter is in. When Enter is not pressed, 'submit-not-pressed' tells the
// user.
export function sendPromptSubmit(session, onDelivered) {
  const { iv } = session;
  if (iv.pressSubmit() !== true) return false;
  const token = startDelivery(session);
  iv.once('answer-settled', (delivered) => finishDelivery(session, token, delivered, delivered ? onDelivered : null));
  return true;
}

// How long to wait for Claude to put its cursor on a free-text option.
const OPTION_WAIT_MS = 2000;

// Free-text options in Claude's TUI need a short menu-to-input transition.
// Hold the handoff gate across that delay, and until sendText has pressed the
// text's own Enter. Only then is the answer recorded.
export function sendDelayedPromptAnswer(
  session,
  { response, text, delayMs = 250, onDelivered, onError } = {},
) {
  const iv = session?.iv;
  if (!iv || !iv.alive || typeof iv.respondToPrompt !== 'function' || typeof iv.sendText !== 'function') {
    onError?.(new Error('Claude interactive input is unavailable.'));
    return false;
  }

  const token = startDelivery(session);
  let accepted;
  try {
    accepted = iv.respondToPrompt(response) === true;
  } catch (error) {
    finishDelivery(session, token, false, onError, deliveryError(error, 'Claude rejected the prompt selection.'));
    return false;
  }

  if (!accepted) {
    finishDelivery(session, token, false, onError, new Error('Claude rejected the prompt selection.'));
    return false;
  }

  let until = Date.now() + OPTION_WAIT_MS;
  const chosen = iv._chosen;
  // Until this ends, the same menu drawn again with the cursor on the option
  // is the field the text goes into, not a new question.
  if (chosen) chosen.awaitsText = true;
  const finish = (...result) => {
    if (chosen) chosen.awaitsText = false;
    finishDelivery(session, token, ...result);
  };
  const rejected = () => finish(false, onError, new Error('Claude rejected the prompt answer.'));
  let withheld = false;
  const ended = (state) => {
    if (withheld) {
      // The user's own Enter has submitted the text since: record it now.
      try {
        onDelivered?.();
      } finally {
        token.onLateDelivery?.();
      }
    } else if (state === 'done') {
      finish(true, onDelivered);
    } else if (state === 'withheld') {
      // The 'enter-withheld' event has already told the user.
      withheld = true;
      finish(false);
    } else {
      rejected();
    }
  };
  const deliver = () => {
    // Esc, or an answer to a later question, takes this one's choice away.
    const current = session.iv === iv && iv.alive && iv._chosen === chosen;
    // The 'answer-not-taken' event has already told the user.
    if (current && iv.answerState === 'withheld') {
      finish(false);
      return;
    }
    // The option itself still waits for its Enter (an arrow menu), or Claude
    // has yet to show that it is ready for the text.
    const typing = iv.answerState === 'typing';
    const focused = iv.chosenOptionFocused?.() !== false;
    if (typing) until = Date.now() + OPTION_WAIT_MS;
    else if (chosen?.redrawnAt) until = chosen.redrawnAt + OPTION_WAIT_MS;
    if (current && (typing || (!focused && Date.now() < until))) {
      setTimeout(deliver, delayMs);
      return;
    }
    try {
      if (!current || !focused || iv.sendText(text, ended) !== true) {
        // The caller has let go of the prompt: show it again if Claude still
        // has it. A question read since is in the chat already.
        if (current && samePrompt(iv.detector?.shown, chosen?.prompt)) iv.redraw();
        rejected();
      }
    } catch (error) {
      finish(false, onError, deliveryError(error, 'Claude rejected the prompt answer.'));
    }
  };
  setTimeout(deliver, delayMs);

  return true;
}
