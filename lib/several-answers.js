// A question of Claude's that takes several answers: Claude draws a box before
// each option, and a number only ticks it.
export function takesSeveralAnswers(prompt) {
  const options = prompt?.options || [];
  return prompt?.kind === 'numbered' && options.length > 1 && options.every((o) => /^\[.?\]\s/.test(o.label || ''));
}

// Claude's free-text row before anything is typed in it. An answer of the user's
// own may start with the same words.
const EMPTY_TEXT_ROW_RE = /^\[\s?\]\s*type something(?: else)?[.…]*$/i;

// The options such a question gets buttons for. Not Claude's free-text row
// while it is empty: a number ticks it without opening it for text, and Claude
// then drops the tick. Typed text goes in that row by itself.
export function tickableOptions(prompt) {
  const { options } = prompt;
  return EMPTY_TEXT_ROW_RE.test(options[options.length - 1].label) ? options.slice(0, -1) : options;
}

// Whether picking this option only ticks or unticks it. Claude has no answer
// until the question is submitted.
export function isTick(prompt, index) {
  return takesSeveralAnswers(prompt) && index >= 0 && index < tickableOptions(prompt).length;
}

// Whether this option is Claude's empty free-text row, which cannot be ticked.
export function isEmptyTextRow(prompt, index) {
  return takesSeveralAnswers(prompt) && index >= tickableOptions(prompt).length && index < prompt.options.length;
}

export const withoutBox = (label) => label.replace(/^\[.?\]\s*/, '');

// The ticked options, as the user's answer once the question is submitted.
export function tickedAnswer(prompt) {
  const ticked = prompt.options.filter((o) => /^\[[^\s\]]\]/.test(o.label)).map((o) => withoutBox(o.label));
  return ticked.join(', ') || '(nothing picked)';
}

// What to tell the user after such a pick, which Claude may still not take.
export function tickNotice(prompt, index) {
  const { label } = prompt.options[index];
  const verb = /^\[\s?\]/.test(label) ? 'tick' : 'untick';
  return `→ Sent to Claude: ${verb} "${withoutBox(label)}". Nothing is submitted yet.`;
}
