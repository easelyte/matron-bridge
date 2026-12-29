// What Claude's own tool result says about a finished Bash command, for the
// commands that left no tee log (auto mode runs them unwrapped). Used by
// index.js finalizeToolStreamEntry, which redacts before publishing and
// withholds a record that is not complete: a cut can remove the half of a
// secret that identifies the rest.
//
// Claude shortens long output in two ways:
// - a command that succeeded: the text is a preview and the full output is in
//   a file named by the structured result's `persistedOutputPath`;
// - a command that failed: the middle is cut out and saved nowhere.
const NO_OUTPUT = '(Bash completed with no output)';
const PREVIEW = /^\s*<persisted-output>/;
const CUT = /\[\d+ characters truncated\]/;

// `structured` is the event's `tool_use_result` (print mode) or
// `toolUseResult` (transcript lines). It describes the whole event, so pass
// `soleBlock: false` when the event carries more than this one block.
export function bashResultRecord(text, structured, { soleBlock = true } = {}) {
  const own = soleBlock ? structured : null;
  // A command can print the placeholder itself; then its stdout is not blank.
  const printed = typeof own?.stdout === 'string' && own.stdout.trim() !== '';
  const resultText = text.trim() === NO_OUTPUT && !printed ? '' : text;
  const savedOutputPath = own?.persistedOutputPath || null;
  return {
    resultText,
    savedOutputPath,
    resultComplete: !savedOutputPath && !PREVIEW.test(resultText) && !CUT.test(resultText),
  };
}
