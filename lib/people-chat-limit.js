// How much the agent of a people chat may do in one turn. It follows from
// `limits`, which the journal says for every turn, and `by`, 'peer' when the
// turn began with a request of the other person that its own person said yes to
// (docs/people-chats.md). What isn't named here is refused.
//
// `limits` has three parts: `own`, what the person's own request may do
// ('anything', 'asks' first, documents and 'files'), `theirs`, the other
// person's ('files' or 'never'), and `posts`, whether one crosses by 'itself'
// or waits for the person's 'ok'.
import fs from 'node:fs';
import path from 'node:path';
import { isInstructions } from './people-chat-planted.js';

// Each from the least to the most.
const PARTS = { own: ['files', 'asks', 'anything'], theirs: ['never', 'files'], posts: ['ok', 'itself'] };
const made = choose => Object.freeze(Object.fromEntries(Object.entries(PARTS).map(([part, values]) => [part, choose(part, values)])));
export const STRICT = made((_part, [least]) => least);
// The levels with a name.
const LEVELS = new Map([['open', made((_part, values) => values.at(-1))], ['careful', Object.freeze({ own: 'asks', theirs: 'files', posts: 'itself' })], ['strict', STRICT]]);

// What the journal said: all three parts, or, from one that doesn't say them,
// a level by name. Anything else is the least.
export function limitsOf({ level, limits } = {}) {
  if (limits && Object.entries(PARTS).every(([part, values]) => values.includes(limits[part]))) return made(part => limits[part]);
  return LEVELS.get(level) ?? STRICT;
}
// Of several the least, part by part.
export const strictest = (...list) => made((part, values) => values[Math.min(...list.map(limits => values.indexOf(limits[part])))] ?? values[0]);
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
export const isLimited = ({ limits, by }) => limits.own === 'files' || by === 'peer';

// What starts an agent somewhere else, which may then run commands.
const STARTS = new Set(['agent_session_start', 'agent_chat_start', 'agent_chat_invite', 'item_handover', 'routine_create', 'routine_update', 'routine_run']);
// Whether the person is asked first when `own` is 'asks': before a command,
// the web, a start of another agent, and what isn't known to be something else.
// A connector that changes something asks in any chat.
export const asksFirst = call => STARTS.has(call.tool) || call.command !== undefined
  || (call.tool === 'other' && !['files', 'file', 'quiet', 'inner'].includes(call.what));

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
export function refusal(call, { limits, by, peer, folder, received, home }) {
  const theirs = by === 'peer';
  if (theirs && limits.theirs === 'never') return `Your user doesn't let you work on requests from ${peer} in this chat.`;
  if (!theirs && limits.own !== 'files') return null;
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
