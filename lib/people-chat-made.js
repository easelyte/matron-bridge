// Which files the agent of a people chat made in its running turn. One that it
// made for its own person goes to another server without a tap; any other waits
// until that person shows it. So this goes by what the bridge saw, never by
// what the agent says, and where it can't tell, the answer is no.
//
// A file counts when it lies in the chat's folder, or among the pictures Codex
// drew for it, and came or changed during the turn: by a file tool, or while
// the turn ran a command. A command doesn't say what it writes nor what it
// reads. So none counts once the turn reached for anything outside that folder,
// or took a look at something there that no such turn made. That is read from
// the words of a command and of the programs in the folder: one that hides
// what it does can still get past it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { namedFiles } from './people-chat-file-marks.js';
import { MAX_ATTACHMENT_BYTES } from './send-attachment.js';

const FILES_MAX = 200;
const TEXT_MAX = 256 * 1024;
const PROGRAM = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|rb|pl|php|lua|r|jl|go|rs|c|cc|cpp|h|java|swift|mk|tex)$|^(?:makefile|dockerfile)$/i;
const SHELL_PROGRAM = /\.(?:sh|bash|zsh|mk)$|^makefile$/i;
// Where programs and fonts are. Nothing of the person's is there.
const SYSTEM = /^\/(?:(?:usr|bin|sbin|lib\d*|opt|System|Applications|snap|nix)(?:\/|$)|etc\/fonts(?:\/|$)|Library\/Fonts(?:\/|$)|dev\/(?:null|zero|u?random|tty|std(?:in|out|err)|fd)(?:\/|$))/;
// Steps that reach no file of this computer.
const QUIET = new Set(['quiet', 'sessions', 'message', 'inner', 'web']);

// Programs that hold things of the person themselves, reach other computers, or
// fetch something.
const REACHING = 'curl|wget|aria2c|ssh|scp|sftp|rsync|ftp|nc|ncat|socat|git|gh|docker|podman|sudo|su|mount|locate|mdfind|env|printenv|history|psql|mysql|pg_dump|mongo\\w*|redis-cli|kubectl|aws|gcloud|xclip|xsel|wl-paste|pbpaste|screencapture|scrot|osascript|npm|npx|yarn|pnpm|bun|pipx?\\d*|uvx?|brew|apt(?:-get)?|gem|cargo';
const IN_COMMAND = new RegExp(`(?:^|[\\s;&|(\`])(?:${REACHING})(?=$|[\\s;&|)])`, 'm');
const IN_PROGRAM = new RegExp(`["'\`](?:${REACHING})(?=["'\`\\s])`);
// What can lead out of the folder without naming a place: the settings of the
// process, names put together piece by piece, and other computers.
const HIDDEN = [
  /\bos\.environ|\benvironb?\b|process\.env|\bgetenv\b|\bENV\[|userInfo|\bgetpw\w*|expanduser|homedir|expandvars|Path\.home|Dir\.home/,
  /\beval\b|(?<!\.)\bexec\(|base64\s+(?:-\w*[dD]|--decode)|b(?:64|32|16|85)decode|\batob\(|Buffer\.from\(|\bchr\(|from(?:CharCode|CodePoint|hex)|unhexlify|\bxxd\b|__import__|importlib|\bpickle\b|\bmarshal\b|ctypes/,
  /\\(?:x2f|u002f|u\{2f\}|0?57)|\b(?:os|path)\.(?:sep|pardir)\b|(?<!\w)file:\//i,
  /\b(?:import|from)\s+(?:requests|httpx|aiohttp|socket|urllib\w*|http\.client|ftplib|paramiko)\b|\burlopen\b|(?<![.\w])fetch\(|\baxios\b|\bhttps?\.(?:get|request)\(|\bXMLHttpRequest\b/,
];
// A variable a command did not set itself comes from outside.
const GIVEN = ['PWD', 'RANDOM', 'LINENO', 'SECONDS', 'IFS', 'BASH_SOURCE'];

const inside = (folder, file) => file === folder || file.startsWith(folder + path.sep);
const stampFrom = info => (info.isFile() && info.nlink === 1 ? `${info.ctimeMs}:${info.size}:${info.ino}` : null);
const real = (file) => { try { return fs.realpathSync(file); } catch { return null; } };
// What `read(fd, info)` makes of a file, opened once: no link is followed, and a
// pipe doesn't hold it up.
function opened(file, read) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try { return read(fd, fs.fstatSync(fd)); } finally { fs.closeSync(fd); }
}
// Where a path leads, also when its end isn't there yet.
function leadsTo(file) {
  for (let at = file, rest = []; ; rest = [path.basename(at), ...rest], at = path.dirname(at)) {
    const found = real(at);
    if (found) return path.join(found, ...rest);
    if (at === path.dirname(at)) return null;
    try { fs.lstatSync(at); return null; } catch { /* nothing there */ }
  }
}

// Whether a command (`shell`), or the text of a program it may run, reaches for
// anything outside `roots`. True when that can't be said.
export function reachesOut(text, { roots, home = os.homedir(), shell = false }) {
  if (HIDDEN.some(sign => sign.test(text)) || (shell ? IN_COMMAND : IN_PROGRAM).test(text)) return true;
  const words = text.replaceAll(/\$\{HOME\}|\$HOME\b|(?<![\w/.])~(?=\/)/g, () => home);
  if (/(?:^|[^\w.])\.\.(?=$|[/\s"'`;&|),])/m.test(words) || /\b[A-Za-z]:\\/.test(words) || /["'`]\/+["'`]/.test(words)) return true;
  if (shell) {
    if (/(?:^|[\s;&|(])(?:cd|pushd)\s*(?:$|[;&|)\n-])/.test(words) || /(?:^|[\s"'=:(])~/.test(words)) return true;
    if (/\b(?:find|fd|ls|du|tree|cp|mv|ln|tar|zip|cd|grep|rg|cat)\b[^\n;|&]*\s\/(?=\s|$)/.test(words)) return true;
    const set = new Set([...GIVEN, ...[...words.matchAll(/(?:^|[\s;&|(])(\w+)=|\bfor\s+(\w+)\s+in\b|\bread\s+(?:-\w+\s+)*(\w+)/g)].map(([, ...names]) => names.find(Boolean))]);
    if ([...words.matchAll(/\$\{?!?([A-Z_][A-Z0-9_]*)\b/g)].some(([, name]) => !set.has(name))) return true;
  }
  for (const [, found] of words.matchAll(/(?:(?<![\w/.])|(?<=\s-\w))(\/+[^\s"'`;|&<>(),]+)/g)) {
    const file = found.replace(/^\/+/, '/');
    const [, first, rest] = /^\/([^/]*)(.*)$/.exec(file);
    // A comment begins like a pattern does.
    if (/^[*?]*$/.test(first)) { if (/^\/+[\w.*?]/.test(rest)) return true; continue; }
    if (SYSTEM.test(file) || roots.some(root => inside(root, file.replace(/[:\]}]+$/, '')))) continue;
    if (/[*?[{$]/.test(first) || fs.existsSync(`/${first}`)) return true;
  }
  return false;
}

// `rootsOf(session)`: the chat's folder first. `stillRuns(session)`: whether
// something the session started still runs. `byPeer(session)`: whether its turn
// is on a request of the other person. What an earlier turn made is saved
// with the session, by path: a later one may go on with it.
export function createMadeFiles({ rootsOf, stillRuns = async () => true, save = () => {}, byPeer = () => false, home }) {
  const turns = new WeakMap();
  const realRoots = session => rootsOf(session).filter(Boolean).map(leadsTo).filter(Boolean);
  const turnOf = session => (session.currentTurn ? turns.get(session.currentTurn) : undefined);

  // Null for anything but a file that has this one name.
  function stampOf(file) {
    try { return stampFrom(fs.lstatSync(file)); } catch { return null; }
  }
  // Every file there with its stamp. `odd`: links, or more than is looked at.
  function look(roots) {
    const files = new Map();
    let odd = false;
    const left = [...roots];
    while (left.length && files.size <= FILES_MAX) {
      const dir = left.pop();
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { odd ||= error.code !== 'ENOENT'; }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { left.push(file); continue; }
        const stamp = stampOf(file);
        if (!stamp) odd = true;
        files.set(file, stamp);
      }
    }
    return { files, odd: odd || files.size > FILES_MAX };
  }

  // Null when it can't be read, is a link or too long, nothing when it is no text.
  function textOf(file) {
    try {
      return opened(file, (fd, info) => {
        if (!info.isFile()) return '';
        const start = Buffer.alloc(8192);
        if (start.subarray(0, fs.readSync(fd, start, 0, start.length, 0)).includes(0)) return '';
        return info.size > TEXT_MAX ? null : fs.readFileSync(fd, 'utf8');
      });
    } catch (error) { return error.code === 'ENOENT' ? '' : null; }
  }
  // The programs in the folder, and what a command names there.
  function programsReachOut({ roots }, call = null) {
    const named = call ? namedFiles(call, { own: roots, ...(home ? { home } : {}) }).filter(file => roots.some(root => inside(root, file))) : [];
    const programs = [...look(roots.slice(0, 1)).files.keys()].filter(file => PROGRAM.test(path.basename(file)));
    return [...new Set([...named, ...programs])].some((file) => {
      const text = textOf(file);
      return text === null || reachesOut(text, { roots, home, shell: SHELL_PROGRAM.test(path.basename(file)) });
    });
  }

  // Whether the turn still holds nothing from elsewhere after this call.
  function stays(turn, call) {
    if (!call || call.remote) return false;
    if (call.tool !== 'other') return true;
    const { roots, foreign } = turn;
    const at = file => leadsTo(path.resolve(call.cwd ?? roots[0], file.replace(/^~(?=\/|$)/, home ?? os.homedir()).split(/[*?[{]/)[0]));
    const named = (call.paths ?? (call.searches ? ['.'] : [])).map(at);
    if (named.some(file => !file || !roots.some(root => inside(root, file)))) return false;
    // Also one that it changes: the rest of it stays what it was.
    if (named.some(file => [...foreign].some(other => inside(file, other)))) return false;
    if (call.writes) for (const file of named) turn.wrote.add(file);
    if (call.draws) turn.ran = true;
    if (call.command === undefined) return call.draws ? !call.earlier : named.length > 0 || QUIET.has(call.what);
    turn.ran = true;
    const cwd = leadsTo(call.cwd ?? roots[0]);
    return !foreign.size && !turn.odd && !!cwd && roots.some(root => inside(root, cwd))
      && !reachesOut(call.command, { roots, home, shell: true }) && !programsReachOut(turn, call);
  }

  // The stamp of a file that counts now, or null. What the other person asked
  // for is never their own doing.
  function made(session, file) {
    const turn = turnOf(session);
    if (turn && byPeer(session)) turn.outside = true;
    if (!turn || turn.outside || real(file) !== file || session._chatLoose || !turn.roots.some(root => inside(root, file))) return null;
    const stamp = stampOf(file);
    if (!stamp || turn.before.get(file) === stamp || !(turn.wrote.has(file) || turn.ran)) return null;
    // A program may have been written after the bridge was asked about the
    // command that ran it.
    return turn.ran && programsReachOut(turn) ? null : stamp;
  }

  // What a file that counts holds, read once, without following a link:
  // `{bytes, stamp, hash}`, or null.
  function take(session, file) {
    const stamp = made(session, file);
    if (!stamp) return null;
    try {
      return opened(file, (fd, info) => {
        if (stampFrom(info) !== stamp || info.size > MAX_ATTACHMENT_BYTES) return null;
        const bytes = fs.readFileSync(fd);
        return stampFrom(fs.fstatSync(fd)) === stamp ? { bytes, stamp, hash: createHash('sha256').update(bytes).digest('hex') } : null;
      });
    } catch { return null; }
  }

  return {
    take,
    // Whether that is still what lies there, and counts.
    stillMade(session, file, taken) {
      const now = taken && take(session, file);
      return !!now && now.stamp === taken.stamp && now.hash === taken.hash;
    },
    // Before the first step of a turn: what lies there is not of this turn.
    begin(session) {
      if (!session.currentTurn || turns.has(session.currentTurn)) return;
      const roots = realRoots(session);
      const { files, odd } = look(roots);
      const known = session.peopleChat.madeFiles ?? {};
      turns.set(session.currentTurn, {
        roots, odd, before: files, outside: !roots.length, wrote: new Set(), ran: false,
        foreign: new Set([...files].filter(([file, stamp]) => !stamp || known[file] !== stamp).map(([file]) => file)),
      });
    },
    // A call that goes ahead, or may.
    note(session, call) {
      const turn = turnOf(session);
      if (turn && !turn.outside && !stays(turn, call)) turn.outside = true;
    },
    // `marked`: the turn used something private.
    turnOver(session, { marked = false } = {}) {
      const turn = turnOf(session);
      if (!turn) return;
      const known = session.peopleChat.madeFiles ?? {};
      const kept = [...look(turn.roots).files].filter(([file, stamp]) => stamp && (turn.before.get(file) === stamp ? known[file] === stamp : !marked && made(session, file)));
      turns.delete(session.currentTurn);
      const now = Object.fromEntries(kept.slice(0, FILES_MAX));
      if (JSON.stringify(now) !== JSON.stringify(known)) {
        session.peopleChat.madeFiles = now;
        save(session);
      }
      // What it left running may still write something from elsewhere.
      if (!turn.ran || !(turn.outside || marked)) return;
      session._chatLoose = true;
      void stillRuns(session).catch(() => true).then((runs) => { if (!runs) session._chatLoose = false; });
    },
  };
}
