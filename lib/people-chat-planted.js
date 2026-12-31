// Files that would tell the agent of a people chat what to do, or run
// something, where its session starts: in the chat's folder, or in a folder
// above it. The other person's files land in the chat's folder, and a step of
// the agent may write there. The start options keep both agents from reading
// them (lib/people-chat-session-claude.js, -codex.js); this looks at the real
// folder before every start as well (docs/people-chats.md).
import fs from 'node:fs';
import path from 'node:path';

const FILES = ['claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'matron.md', '.mcp.json'];
const FOLDERS = ['.claude', '.codex', '.agents', '.claude-plugin'];
// The settings of a Git repository that start a program, also with `git status`.
// One can stand on the line of its section: `[core] pager = x`.
const GIT_RUNS = /(?:^|\])\s*(?:fsmonitor|hookspath|sshcommand|pager|editor|askpass|textconv|external|command|cmd|driver|clean|smudge|process|program|helper|path)\s*=|^\s*\[\s*include/im;

const lstat = file => { try { return fs.lstatSync(file); } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; } };

// Whether a path has such a name in it.
export const isInstructions = file => file.toLowerCase().split(/[\\/]/).some((name, index, all) => FOLDERS.includes(name) || (index === all.length - 1 && FILES.includes(name)));

// The first file below a folder, or null: an empty one says nothing.
function fileIn(dir, left = { entries: 2000 }) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (--left.entries < 0 || !entry.isDirectory()) return file;
    const found = fileIn(file, left);
    if (found) return found;
  }
  return null;
}

function repositoryRuns(git) {
  const info = lstat(git);
  if (!info) return null;
  // A link or a file leads to a repository somewhere else.
  if (!info.isDirectory()) return git;
  const hook = lstat(path.join(git, 'hooks'))?.isDirectory() && fs.readdirSync(path.join(git, 'hooks')).find(name => !name.endsWith('.sample'));
  if (hook) return path.join(git, 'hooks', hook);
  return ['config', 'config.worktree'].map(name => path.join(git, name)).find(file => lstat(file) && GIT_RUNS.test(fs.readFileSync(file, 'utf8'))) ?? null;
}

// A folder above the home folder may not be listed for us, and still give a
// file that is named.
function names(dir, listed) {
  try { return fs.readdirSync(dir).sort(); } catch (error) { if (listed || !['EACCES', 'EPERM'].includes(error.code)) throw error; }
  return ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'MATRON.md', '.mcp.json', ...FOLDERS].filter(name => lstat(path.join(dir, name)));
}

function here(dir, listed) {
  for (const name of names(dir, listed)) {
    const file = path.join(dir, name);
    if (FILES.includes(name.toLowerCase())) return file;
    if (!FOLDERS.includes(name.toLowerCase())) continue;
    const found = lstat(file)?.isDirectory() ? fileIn(file) : file;
    if (found) return found;
  }
  return repositoryRuns(path.join(dir, '.git'));
}

// Such a file for a session that starts in `folder`, or null. `home` is the
// owner's: what lies right in it is their own setup for all their agents and
// stays, unless another user of the computer could have put it there. Nothing
// else on the way up is the owner's.
export function plantedFile(folder, { home, uid = process.getuid?.() }) {
  const real = fs.realpathSync(folder);
  const homes = [path.resolve(home), fs.realpathSync(home)];
  for (let dir = real; ; dir = path.dirname(dir)) {
    if (homes.includes(dir)) {
      const foreign = fs.readdirSync(dir).filter(name => [...FILES, ...FOLDERS].includes(name.toLowerCase())).map(name => path.join(dir, name)).find((file) => {
        const info = lstat(file);
        return info && uid !== undefined && (![0, uid].includes(info.uid) || (!info.isSymbolicLink() && (info.mode & 0o002) !== 0));
      });
      if (foreign) return foreign;
    } else {
      let found;
      // What is closed to us is closed to the agent.
      try { found = here(dir, dir === real); } catch (error) { if (dir === real || !['EACCES', 'EPERM'].includes(error.code)) throw error; }
      if (found) return found;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

// Why a session doesn't start, for its person, or null. A folder that can't
// be looked through doesn't start one either.
export function plantedWords(folder, { home }) {
  let file;
  try { file = plantedFile(folder, { home }); } catch { return 'Your agent for this chat didn\'t start: its folder could not be checked for files that would give it instructions.'; }
  if (!file) return null;
  const name = path.relative(home, file);
  return `Your agent for this chat didn't start: the file ${name.startsWith('..') ? file : `~/${name}`} would give it instructions or run something. Delete it if you didn't put it there, or move it away, then write again.`;
}
