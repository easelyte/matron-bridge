// How much the agent of a people chat may do in one turn. It follows from two
// values: `level`, which the journal says for every turn ('open', 'careful';
// anything else counts as strict), and `by`, 'peer' when the turn began with a request of the other person that its own person
// said yes to (docs/people-chats.md). What isn't named here is refused.
import fs from 'node:fs';
import path from 'node:path';
import { isInstructions } from './people-chat-planted.js';

// From the least to the most.
const LEVELS = ['strict', 'careful', 'open'];
// The strictest of what was said. What is missing or unknown is strict.
export const strictest = (...levels) => LEVELS[Math.max(0, Math.min(...levels.map(level => LEVELS.indexOf(level))))];
const isWide = level => strictest(level) !== 'strict';
export const DOCUMENT_TOOLS = new Set(['docs_create', 'docs_read', 'docs_edit', 'docs_shared_read', 'docs_shared_edit', 'chat_post', 'chat_read', 'chat_file_get']);

// Where a path really leads, also when its end isn't there yet. Null when that
// can't be said, as for a link to nowhere.
function leadsTo(file) {
  const rest = [];
  for (let at = file; ; at = path.dirname(at)) {
    try { return path.join(fs.realpathSync(at), ...rest); } catch (error) { if (error.code !== 'ENOENT') return null; }
    try { if (fs.lstatSync(at)) return null; } catch { /* nothing there */ }
    rest.unshift(path.basename(at));
  }
}
const inside = (folder, file) => file === folder || file.startsWith(folder + path.sep);

// Whether a turn has less than its person's own agent has.
export const isLimited = ({ level, by }) => !isWide(level) || by === 'peer';

// Whether the person is asked first at `careful`: before a command, the web, a
// connector, and what isn't known to be something else.
export const asksFirst = call => call.tool === 'connector' || call.command !== undefined
  || (call.tool === 'other' && !call.writes && !call.paths?.length && !['files', 'quiet', 'inner'].includes(call.what));

// The paths of a file tool, when all of them are in the chat's folder, or, to
// read, among the files that came with its messages.
function inFolder({ cwd, paths = [], searches = false, writes = false }, { folder, received, home }) {
  const roots = [folder, ...(writes ? [] : [received])].filter(Boolean).map(leadsTo).filter(Boolean);
  const files = paths.length || !searches ? paths : ['.'];
  const found = files.map((file) => {
    // The agent's tools cut spaces off.
    if (file !== file.trim() || file.includes('\0')) return null;
    const wildcard = searches ? file.search(/[*?[{]/) : -1;
    if (wildcard >= 0 && file.slice(wildcard).includes('..')) return null;
    const stem = wildcard < 0 ? file : path.dirname(`${file.slice(0, wildcard)}x`);
    const at = leadsTo(path.resolve(cwd ?? '/', stem.replace(/^~(?=\/|$)/, home)));
    const root = at && roots.find(dir => inside(dir, at));
    return root ? path.relative(root, at) : null;
  });
  return found.length && !found.includes(null) ? found : null;
}

// What the agent is told of such a turn. In other chats a restart with
// `--browser` helps; here it changes nothing.
export const ONLY_DOCUMENTS = 'only documents and files: no commands, no web, no other tools. When something needs more, say so in plain words. Never suggest a restart, a flag or a browser: none of them changes it.';

// Why a call is refused in a turn, or null.
export function refusal(call, { level, by, peer, folder, received, home }) {
  const theirs = by === 'peer';
  if (!isWide(level) && theirs) return `Your user doesn't let you work on requests from ${peer} in this chat.`;
  if (isWide(level) && !theirs) return null;
  if (DOCUMENT_TOOLS.has(call.tool) || call.what === 'quiet') return null;
  const files = call.what === 'files' ? inFolder(call, { folder, received, home }) : null;
  if (files) {
    // Such a file could give orders to a later turn, or run something in it.
    const hidden = call.writes && files.some(file => isInstructions(file) || file.split(path.sep).some(name => name.startsWith('.')));
    return hidden ? 'Hidden files and files with instructions for an agent can\'t be written here. Use another name.' : null;
  }
  return theirs ? `This was ${peer}'s request, so this chat allows ${ONLY_DOCUMENTS} Your user can ask for more themselves.`
    : `This chat allows ${ONLY_DOCUMENTS} For more, your user can ask in another chat.`;
}
