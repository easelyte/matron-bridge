// Which files a turn that used something private made or changed. A shell
// command doesn't say what it writes, so the time of a file's last change is
// compared with those turns (lib/people-chat-guard.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SPANS_MAX = 50;
const NAMES_MAX = 100;
// A file's time can be that of the last tick before it was written.
const TICK_MS = 10;
const STARTED = Date.now();

// `spans`: `{from, to, used}` of each such turn. Without `to` it is not over
// yet, or it ended with the process before this one.
export function addSpan(spans, span, merge) {
  const list = [...(spans ?? []), span];
  while (list.length > SPANS_MAX) {
    const [first, second] = list;
    list.splice(0, 2, { from: Math.min(first.from, second.from), to: Math.max(first.to ?? STARTED, second.to ?? STARTED), used: merge(first.used, second.used) });
  }
  return list;
}

// What the turns used that a file may come from. `saved`: when the bridge
// itself wrote it, by path; `running`: a span without an end still goes on.
export function fileUses(file, { spans = [], saved, running = false }) {
  if (!spans.length) return [];
  let info;
  try { info = fs.statSync(file); } catch { return []; }
  if (!info.isFile() || saved?.get(file) === info.mtimeMs) return [];
  const times = [info.mtimeMs, info.ctimeMs].map(Math.floor);
  return spans.filter(({ from, to }) => times.some(at => at >= from - TICK_MS && at <= (to ?? (running ? Infinity : STARTED)))).flatMap(({ used }) => used);
}

// The files a call names, in the chat's folders or the temporary one.
export function namedFiles({ cwd, paths = [], command }, { home = os.homedir(), own }) {
  const words = command ? command.replace(/["'\\]/g, '').split(/[\s`;|&<>()=]+/).filter(Boolean).slice(0, NAMES_MAX) : [];
  const folders = [...own, os.tmpdir()];
  const full = [...paths, ...words].map(name => path.resolve(cwd ?? home, name.replace(/^~(?=\/|$)|^\$HOME\b|^\$\{HOME\}/, home)));
  return [...new Set(full)].filter(file => folders.some(folder => file.startsWith(folder.replace(/\/$/, '') + path.sep)));
}
