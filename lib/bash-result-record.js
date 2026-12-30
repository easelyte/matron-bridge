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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openOwnLiveLog } from './live-log-dir.js';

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

const projectsDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');

// Opens the file `savedOutputPath` names, or null. The path comes from an
// event, so it only counts inside a `tool-results` folder below Claude's own
// projects folder, with links resolved first. Then the checks for a live log
// apply (lib/live-log-dir.js openOwnLiveLog).
export async function openSavedOutput(savedPath, { root = projectsDir(), openLog = openOwnLiveLog } = {}) {
  let base, dir;
  try {
    base = await fs.promises.realpath(root);
    dir = await fs.promises.realpath(path.dirname(savedPath));
  } catch { return null; }
  const inside = path.relative(base, dir);
  if (path.isAbsolute(inside) || inside.split(path.sep)[0] === '..') return null;
  if (path.basename(dir) !== 'tool-results') return null;
  return openLog(path.join(dir, path.basename(savedPath)));
}
