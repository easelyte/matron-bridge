// Which files the agent of a people chat made in its running turn. One that it
// made for its own person goes to another server without a tap; any other waits
// until that person shows it. So this goes by what the bridge saw, never by
// what the agent says, and where it can't tell, the answer is no.
//
// A file counts when it lies in the chat's folder, or among the pictures Codex
// drew for it, came or changed during the turn, and no step of the turn named
// something outside that folder: a file tool by its path, a command and the
// programs that changed in the folder by the paths written in them. A program
// that puts a path together by itself isn't noticed.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { MAX_ATTACHMENT_BYTES } from './send-attachment.js';

// Over any of these the file waits.
const ENTRIES_MAX = 5000;
const PROGRAMS_MAX = 20;
const TEXT_MAX = 256 * 1024;
const NAMES_MAX = 500;
const SPANS_MAX = 50;
const CHUNK = 1024 * 1024;
// How long it goes on reading before the rest of the bridge has its turn.
const BREATH_MS = 10;
// A file's time can be that of the last tick before it was written.
const TICK_MS = 10;

const PROGRAM = /\.(?:[cm]?[jt]sx?|py|ipynb|sh|bash|zsh|rb|pl|php|lua|r|jl|go|rs|c|cc|cpp|h|java|swift|mk|tex|typ|gp)$|^(?:makefile|dockerfile)$/i;
// Turned into a picture or a PDF, they bring in what they name. A long one was
// made by a program, so its beginning is enough.
const PAGE = /\.(?:html?|svg|md|css)$/i;
const SHELL_PROGRAM = /\.(?:sh|bash|zsh|mk)$|^makefile$/i;
// What a package manager put there.
const PACKAGES = new Set(['node_modules', 'site-packages', '__pycache__', '.git']);
// Where programs and fonts are. Nothing of the person's is there.
const SYSTEM = /^\/(?:usr(?!\/local\/var(?:\/|$))|s?bin|lib\d*|opt\/(?:[^/]+\/)?(?:bin|lib|share|opt|Cellar)|System\/Library|Library\/(?:Fonts|Frameworks)|Applications|snap|nix|etc\/(?:fonts|ssl)|dev\/(?:null|zero|u?random|tty|std(?:in|out|err)|fd))(?:\/|$)/;

const stampFrom = info => (info.isFile() && info.nlink === 1 ? `${info.ctimeMs}:${info.size}:${info.ino}` : null);
const inside = (folder, file) => file === folder || file.startsWith(folder + path.sep);
const real = (file) => { try { return fs.realpathSync(file); } catch { return null; } };
// Also of a folder that isn't there yet.
function folderAt(dir) {
  const parent = path.dirname(dir);
  return real(dir) ?? (parent === dir ? null : path.join(folderAt(parent) ?? parent, path.basename(dir)));
}
const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };
// No link is followed, and a pipe doesn't hold it up.
const open = file => fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));

// ---- the paths in a text --------------------------------------------------------

const HOME_IN_SHELL = /\$\{HOME\}|\$HOME\b|(?<![\w/.~-])~(?=[/\s"'`;|&)]|$)/g;
const HOME_IN_PROGRAM = /\$\{HOME\}|\$HOME\b|(?<![\w/.~-])~(?=\/)/g;
// The home folder by the name a language has for it.
const HOME_CALL = /\b(?:Path\.home\(\)|(?:os\.)?homedir\(\)|Dir\.home\b|process\.env\.HOME\b|(?:os\.environ(?:\.get)?|(?:os\.)?getenv|ENV)[([]["']HOME["'][)\]])/g;
const WHOLE = /(?<=(?<![\w/.~*$}\])\\])|\s-\w)(?<!:(?=\/\/))\/{1,5}(?=[^\s/])/g;
const ABOVE = /(?<![\w.-]|[\w.-]\/)(?:[\w.-]{1,100}\/){0,20}\.\.(?=[/"'`]|$|[\s;|&<>(),:])/g;
const ABOVE_IN_PROGRAM = /(?<![\w.-]|[\w.-]\/)(?:(?:[\w.-]{1,100}\/){0,20}\.\.(?=\/)|(?<=["'`])\.\.(?=["'`]))/g;
const GOES_TO = /(?:^|[;&|(\n]|\b(?:then|do)[ \t])[ \t]{0,50}(?:cd|pushd)(?![\w-])[ \t]{0,50}([^;&|)\n]{0,300})/g;
const ROOT = /(?:^|[;&|(\n])[ \t]{0,50}[\w./-]{1,60}(?:[ \t]{1,9}-\S{1,60}){0,5}[ \t]{1,9}\/(?=$|[\s;&|)])/;

// What may be written at the start of `text`: up to the next space, or, for a
// name with spaces in quotes, up to the next quote. Without what a program
// still fills in.
function* writtenAt(text) {
  const [word] = /^(?:\\.|[^\s"'`;|&<>(),\\])*/.exec(text);
  const [quoted] = /^[^"'`\n]*/.exec(text);
  for (const name of [word, word.split(':')[0], word.replace(/[.:!?\]}]+$/, ''), quoted]) {
    const [known] = /^[^*?[{$%]*/.exec(name);
    yield (known === name ? name : known.slice(0, known.lastIndexOf('/') + 1)).replace(/\\(.)/g, '$1');
  }
}

// The paths a command (`shell`) or a program names, in full. A name in the
// folder alone isn't one. `bases`: where it runs.
export function* pathsIn(text, { bases, home = os.homedir(), shell = false }) {
  const words = text.replace(/\bfile:\/\/(?=\/)/g, '').replace(HOME_CALL, () => ` "${home}" `)
    .replace(shell ? HOME_IN_SHELL : HOME_IN_PROGRAM, () => home).replace(/\$\{PWD\}|\$PWD\b|\$\(pwd\)/g, '.');
  for (const { index } of words.matchAll(WHOLE)) {
    for (const name of writtenAt(words.slice(index, index + 400).replace(/^\/+/, '/'))) if (name.length > 1) yield path.resolve(name);
  }
  if (shell && ROOT.test(words)) yield '/';
  // Where it stands, by the place in the text. A part in brackets comes back.
  const stands = [{ from: 0, dirs: bases }];
  const comesBack = /[(|]/.test(words) || /\bpopd\b/.test(words);
  for (const { 0: all, index, 1: to } of shell ? words.matchAll(GOES_TO) : []) {
    const name = to.replace(/["']/g, '').trim();
    if (!name) yield home;
    if (name === '-' || stands.length > 20) continue;
    const { dirs } = stands.at(-1);
    const next = name ? dirs.map(dir => path.resolve(dir, name)) : [home];
    stands.push({ from: index + all.length, dirs: comesBack ? [...new Set([...dirs, ...next])].slice(0, 20) : next });
  }
  for (const { index } of words.matchAll(shell ? ABOVE : ABOVE_IN_PROGRAM)) {
    const { dirs } = stands.findLast(({ from }) => from <= index) ?? stands[0];
    for (const name of writtenAt(words.slice(index, index + 400))) if (name) for (const dir of dirs) yield path.resolve(dir, name);
  }
}

// ---- what was left running ------------------------------------------------------

// Whether something works in the folder that no longer belongs to this
// process: a command that was cut loose. `table`: `{pid, ppid}` of each
// process. Only Linux says where one works.
export async function leftBehind(folder, table, { self = process.pid, cwdOf = pid => fs.promises.readlink(`/proc/${pid}/cwd`) } = {}) {
  const parents = new Map(table.map(({ pid, ppid }) => [pid, ppid]));
  const ours = (pid) => { for (let at = pid, n = 0; at && n < 50; at = parents.get(at), n++) if (at === self) return true; return false; };
  const dirs = await Promise.all(table.filter(({ pid }) => !ours(pid)).map(({ pid }) => cwdOf(pid).catch(() => '')));
  const at = real(folder);
  return !!at && dirs.some(dir => inside(at, dir));
}

// ---- the files of a turn ----------------------------------------------------------

// `rootsOf(session)`: the chat's folder first. `stillRuns(session)`: whether
// something the session started still runs. `byPeer(session)`: whether its turn
// is on a request of the other person.
//
// `peopleChat.outside`, saved with the session: `{from, to}` of each turn that
// was private, or named something outside. A file from then never counts, and
// naming one is like naming something outside. Without `to` something may still
// run. The running turn is there from its first step on, as `open`, until it is
// known that it was neither: one that a crash cut off stays.
export function createMadeFiles({ rootsOf, stillRuns = async () => true, save = () => {}, byPeer = () => false, home = os.homedir() }) {
  const turns = new WeakMap();
  const endings = new WeakMap();
  const turnOf = (session) => { const turn = turns.get(session); return turn && turn.of === session.currentTurn ? turn : null; };
  const spansOf = session => session.peopleChat.outside ?? [];
  const temporary = [...new Set([os.tmpdir(), '/tmp'].map(real).filter(Boolean))];

  // Whether a file is from a turn that was outside. `open`: until when one that
  // may still run counts; to name a file of this turn is no reason by itself.
  const isOutsides = (session, turn, info, open = turn.from - TICK_MS - 1) => spansOf(session).some(({ from, to = open }) => from !== turn.from
    && [info.mtimeMs, info.ctimeMs].some(at => at >= from - TICK_MS && at <= to));

  // Whether this is something outside the chat's folder that exists. What the
  // turn itself put into the temporary folder isn't.
  function isOutside(session, turn, name) {
    const file = real(name);
    if (!file) return false;
    if (turn.roots.some(root => inside(root, file))) { const info = lstat(file); return !!info?.isFile() && isOutsides(session, turn, info); }
    if (SYSTEM.test(file) || SYSTEM.test(name)) return false;
    if (temporary.some(dir => file !== dir && inside(dir, file))) { const info = lstat(file); return !info || (info.birthtimeMs || info.ctimeMs) < turn.from - TICK_MS; }
    return true;
  }

  // What lies in the folder: the programs that came or changed in this turn,
  // and the names that stand for something outside (links, and files of turns
  // that were). Null when that is too much to look at.
  async function look(session, turn) {
    const programs = [];
    const names = new Set();
    const marked = spansOf(session).some(({ from }) => from !== turn.from);
    const left = [turn.roots[0]];
    let count = 0;
    while (left.length) {
      const dir = left.pop();
      if (lstat(path.join(dir, 'pyvenv.cfg'))) continue;
      let entries;
      try { entries = await fs.promises.opendir(dir); } catch (error) { if (error.code === 'ENOENT') continue; return null; }
      for await (const entry of entries) {
        if (++count > ENTRIES_MAX) return null;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!PACKAGES.has(entry.name)) left.push(file); continue; }
        if (entry.isSymbolicLink()) { if (isOutside(session, turn, file)) names.add(entry.name); continue; }
        const program = PROGRAM.test(entry.name) || PAGE.test(entry.name);
        const info = program || marked ? lstat(file) : null;
        if (!info?.isFile()) continue;
        if (marked && isOutsides(session, turn, info)) names.add(entry.name);
        if (program && info.ctimeMs >= turn.from - TICK_MS && programs.push(file) > PROGRAMS_MAX) return null;
      }
    }
    return { programs, names };
  }

  // Nothing when it is no text, null when it can't be looked at.
  async function textOf(file) {
    let handle;
    try {
      handle = await open(file);
      const info = await handle.stat();
      if (!info.isFile()) return '';
      if (info.size > TEXT_MAX && !PAGE.test(file)) return null;
      const buffer = Buffer.alloc(Math.min(info.size, TEXT_MAX));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, 8192).includes(0) ? '' : buffer.toString('utf8', 0, bytesRead);
    } catch (error) { return error.code === 'ENOENT' ? '' : null; } finally { await handle?.close().catch(() => {}); }
  }

  async function textIsOutside(session, turn, text, names, where) {
    if (text === null || text.length > TEXT_MAX) return true;
    const seen = new Set();
    let since = performance.now();
    for (const name of pathsIn(text, { ...where, home })) {
      if (performance.now() - since > BREATH_MS) { await nextTurn(); since = performance.now(); }
      if (seen.has(name)) continue;
      if (seen.add(name).size > NAMES_MAX || isOutside(session, turn, name)) return true;
    }
    if (!names.size) return false;
    const parts = new Set(text.split(/[\s"'`;|&<>(),=:/\\]+/));
    return [...names].some(name => parts.has(name) || (/[\s"'`;|&<>(),=:\\]/.test(name) && text.includes(name)));
  }

  // Whether a step names something outside, by itself or in a program.
  async function goesOutside(session, turn, call = null) {
    const cwd = call?.cwd ?? turn.roots[0];
    for (const name of call?.paths ?? (call?.searches ? ['.'] : [])) {
      const file = path.resolve(cwd, name.replace(/^~(?=\/|$)|^\$HOME\b|^\$\{HOME\}/, () => home));
      if (isOutside(session, turn, file) || (call.searches && isOutside(session, turn, file.replace(/[*?[{].*$/s, '')))) return true;
    }
    if (call && call.command === undefined) return false;
    const found = await look(session, turn);
    if (!found) return true;
    if (call && (isOutside(session, turn, cwd) || await textIsOutside(session, turn, call.command, found.names, { bases: [cwd], shell: true }))) return true;
    for (const file of found.programs) {
      if (await textIsOutside(session, turn, await textOf(file), found.names, { bases: [...new Set([path.dirname(file), turn.roots[0]])], shell: SHELL_PROGRAM.test(path.basename(file)) })) return true;
    }
    return false;
  }

  // Whether nothing of earlier turns runs any more. That closes what they left
  // open, `at` the last time they may have written something.
  async function restIsOver(session, turn, at = null) {
    const isOpen = span => span.to === undefined && span !== turn.span;
    if (!spansOf(session).some(isOpen)) return true;
    if (await Promise.resolve(stillRuns(session)).catch(() => true)) return false;
    const to = at ?? Date.now();
    session.peopleChat.outside = spansOf(session).map(span => (isOpen(span) ? { from: span.from, to } : span));
    save(session);
    return true;
  }

  // The stamp of a file that counts when its turn does, or null.
  function stampOf(session, file) {
    const turn = turnOf(session);
    const info = turn && !turn.outside && turn.roots.some(root => inside(root, file)) && real(file) === file ? lstat(file) : null;
    const isNew = info && Math.min(info.mtimeMs, info.ctimeMs) >= turn.from - TICK_MS;
    return isNew && !isOutsides(session, turn, info, Infinity) ? stampFrom(info) : null;
  }

  // Reads it once, a part at a time. `keep`: with its bytes.
  async function read(file, stamp, { keep = false } = {}) {
    let handle;
    try {
      handle = await open(file);
      const info = await handle.stat();
      if (stampFrom(info) !== stamp || info.size > MAX_ATTACHMENT_BYTES) return null;
      const bytes = Buffer.allocUnsafe(keep ? info.size : Math.min(info.size, CHUNK));
      const hash = createHash('sha256');
      for (let at = 0; at < info.size;) {
        const into = keep ? at : 0;
        const { bytesRead } = await handle.read(bytes, into, Math.min(CHUNK, info.size - at), at);
        if (!bytesRead) return null;
        hash.update(bytes.subarray(into, into + bytesRead));
        at += bytesRead;
      }
      return stampFrom(await handle.stat()) === stamp ? { stamp, hash: hash.digest('hex'), ...(keep ? { bytes } : {}) } : null;
    } catch { return null; } finally { await handle?.close().catch(() => {}); }
  }

  return {
    // Before the first step of a turn.
    begin(session) {
      if (!session.currentTurn) return undefined;
      const last = turns.get(session);
      if (last && (last.of === session.currentTurn || last.goesOn)) { Object.assign(last, { of: session.currentTurn, goesOn: false }); return last.ready; }
      const from = Date.now();
      const roots = rootsOf(session).filter(Boolean).map(folderAt).filter(Boolean);
      // One that never came to an end: what comes next may go on with it.
      const cutOff = spansOf(session).some(span => span.open);
      const turn = { of: session.currentTurn, from, roots, span: { from, open: true }, outside: !roots.length || cutOff || process.platform === 'win32' };
      turns.set(session, turn);
      const list = [...spansOf(session).map(({ from: at, to }) => ({ from: at, ...(to === undefined ? {} : { to }) })), turn.span];
      if (list.length > SPANS_MAX) { const [one, two] = list; list.splice(0, 2, { from: one.from, ...(one.to === undefined || two.to === undefined ? {} : { to: Math.max(one.to, two.to) }) }); }
      session.peopleChat.outside = list;
      save(session);
      turn.ready = Promise.resolve(endings.get(session)).then(() => restIsOver(session, turn, from - TICK_MS - 1));
      return turn.ready;
    },
    // It goes on with an answer of the person.
    goesOn(session) { const turn = turnOf(session); if (turn) turn.goesOn = true; },
    // A call that goes ahead, or may.
    async note(session, call) {
      const turn = turnOf(session);
      if (!turn || turn.outside) return;
      if (!call || byPeer(session) || await goesOutside(session, turn, call)) turn.outside = true;
    },
    // Whether the files of the running turn count, as far as its steps go.
    async counts(session) {
      const turn = turnOf(session);
      if (!turn || turn.outside) return false;
      if (byPeer(session) || await goesOutside(session, turn)) turn.outside = true;
      return !turn.outside && await restIsOver(session, turn) && turnOf(session) === turn;
    },
    stampOf,
    // What a file holds that still has this stamp: `{bytes, stamp, hash}`, or null.
    take: async (session, file, stamp) => (stamp && stampOf(session, file) === stamp ? read(file, stamp, { keep: true }) : null),
    // Whether that is still what lies there, and counts.
    async stillMade(session, file, { stamp, hash }) {
      return stampOf(session, file) === stamp && (await read(file, stamp))?.hash === hash;
    },
    // `marked`: the turn used something private.
    async turnOver(session, { marked = false } = {}) {
      const turn = turnOf(session);
      if (!turn) return;
      const outside = marked || turn.outside || byPeer(session);
      const over = (stays) => {
        session.peopleChat.outside = spansOf(session).flatMap(span => (span.from !== turn.from ? [span] : stays ? [{ from: span.from }] : []));
        if (!session.peopleChat.outside.length) delete session.peopleChat.outside;
        save(session);
      };
      turns.delete(session);
      over(true);
      if (outside) return;
      // A program may have come after the last step.
      const ending = goesOutside(session, turn).catch(() => true).then((is) => { if (!is) over(false); });
      endings.set(session, ending);
      await ending;
    },
  };
}
