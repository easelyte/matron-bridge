import { promptQuestionForDisplay } from './prompt-buttons.js';

// Question text for the bridge's button cards. A card reaches the apps as a
// journal prompt: the question line plus one label per button. Anything a
// card needs to say beyond that (the current value, an error, what each
// option means) has to be in the question, because nothing else on the
// card is shown.

// A question that takes several answers: Claude draws a box before each option,
// and a number only ticks it. Its Submit row has no number. What does submit
// it from the chat: Claude puts typed text in the question's own free-text row,
// and the Enter that follows moves on to Submit.
export const SEVERAL_ANSWERS_NOTE = 'This question takes several answers. Picking an option ticks or unticks it. To finish, send any text (Claude adds it to your answers), then send !enter.';

export function takesSeveralAnswers(prompt) {
  const options = prompt?.options || [];
  return prompt?.kind === 'numbered' && options.length > 1 && options.every((o) => /^\[.?\]\s/.test(o.label || ''));
}

// An interactive Claude Code prompt. When the detector captured option
// descriptions (AskUserQuestion menus), the question lists them so the user
// sees each option's detail before choosing; the buttons carry labels only.
export function promptCardQuestion(prompt, buttons) {
  const question = promptQuestionForDisplay(prompt);
  const header = takesSeveralAnswers(prompt) ? `${question}\n\n${SEVERAL_ANSWERS_NOTE}` : question;
  const descOf = (i) => (prompt?.options?.[i]?.description || '').trim();
  if (!buttons.some((_, i) => descOf(i))) return header;
  const lines = buttons.map((b, i) => {
    const d = descOf(i);
    return d ? `${i + 1}. ${b.label}: ${d}` : `${i + 1}. ${b.label}`;
  });
  return `${header}\n\n${lines.join('\n')}`;
}

// Codex /model with no argument: the current model, and why the list may
// be short when the model list could not be read.
export function codexModelCardQuestion({ model = null } = {}, { modelsError = null } = {}) {
  const current = `Current Codex model: ${model || 'Codex config default'}`;
  return modelsError ? `${current}\n\n${modelsError}\nYou can still type /model <model-id>.` : current;
}

// Codex /effort with no argument: the current effort.
export function codexEffortCardQuestion({ effort = null } = {}) {
  return `Codex effort: ${effort || 'config default'}`;
}
