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

// Each from the least to the most.
const PARTS = { own: ['files', 'asks', 'anything'], theirs: ['never', 'files'], posts: ['ok', 'itself'] };
const made = choose => Object.freeze(Object.fromEntries(Object.entries(PARTS).map(([part, values]) => [part, choose(part, values)])));
export const STRICT = made((_part, [least]) => least);
// The levels with a name.
const LEVELS = new Map([['open', made((_part, values) => values.at(-1))], ['careful', Object.freeze({ own: 'asks', theirs: 'files', posts: 'itself' })], ['strict', STRICT]]);

export const OPEN = LEVELS.get('open');
export const sameLimits = (one, other) => Object.keys(PARTS).every(part => one[part] === other[part]);

// What the journal said: all three parts, or, from one that doesn't say them,
// a level by name. Anything else is the least.
export function limitsOf({ level, limits } = {}) {
  if (limits && Object.entries(PARTS).every(([part, values]) => values.includes(limits[part]))) return made(part => limits[part]);
  return LEVELS.get(level) ?? STRICT;
}
// Of several the least, part by part.
export const strictest = (...list) => made((part, values) => values[Math.min(...list.map(limits => values.indexOf(limits[part])))] ?? values[0]);
// Whether what the agent makes may reach the other person without a tap.
export const crossesAlone = ({ own, posts }) => own !== 'files' && posts === 'itself';
export const DOCUMENT_TOOLS = new Set(['docs_create', 'docs_read', 'docs_edit', 'docs_shared_read', 'docs_shared_edit', 'chat_post', 'chat_read', 'chat_file_get']);
const NAMES_DOCUMENT = new Set(['docs_read', 'docs_edit', 'docs_shared_read', 'docs_shared_edit']);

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

// The bridge's own tools that only read.
const READING = new Set(['docs_read', 'docs_shared_read', 'docs_read_google_feedback', 'chat_read', 'chat_file_get', 'memory_list', 'memory_get', 'memory_recall', 'search',
  'agent_chat_read', 'agent_sessions', 'agent_roster', 'agent_boxes', 'unseen_list', 'unseen_mine', 'item_list', 'item_get', 'mission_list', 'mission_get', 'mission_shares',
  'project_list', 'project_get', 'consent_list', 'routine_list', 'reminder_list', 'contact_list', 'timeline_week_read', 'usage_history']);
// And those that pass where the person is asked first (`own` 'asks'): they
// write documents and the tracker, speak to this session alone, or bring the
// person a card of their own. Every other one asks, also a new one.
const PASSING = new Set([...READING, ...DOCUMENT_TOOLS, 'item_create', 'item_comment', 'item_close', 'item_reopen', 'item_reorder', 'item_move', 'milestone_post',
  'mission_start', 'mission_create', 'mission_join', 'mission_leave', 'mission_update', 'mission_status', 'mission_close', 'project_create', 'project_update', 'project_status',
  'reminder_create', 'reminder_cancel', 'unseen_flag', 'compact_self', 'send_attachment', 'request_secret', 'permission_request', 'docs_ask_share', 'docs_ask_google_share', 'mcp__show-file__show_file']);

// Whether a call only looks at something.
export const onlyReads = call => READING.has(call.tool) || ['quiet', 'sessions'].includes(call.what) || (call.tool === 'connector' && call.reads === true)
  || (['files', 'file'].includes(call.what) && !call.writes && !call.command);

// Whether the person is asked first when `own` is 'asks': before a command,
// the web, a file outside the chat's folder, words for another agent, and
// what isn't known to be something else. `ownItem`: the task belongs to this
// session, so nobody else is told of a comment. A connector that changes
// something asks in any chat, and so do words for another session of Claude.
export function asksFirst(call, { ownItem = false, folder, home } = {}) {
  if (call.command !== undefined) return true;
  if (call.tool === 'connector') return false;
  if (call.tool !== 'other') return !PASSING.has(call.tool) || (call.tool === 'item_comment' && !ownItem) || (!!call.sharedBy && !READING.has(call.tool));
  if (call.what === 'files' || call.what === 'file') return !!call.writes && !inFolder(call, { folder, home });
  return !!call.remote || !['quiet', 'sessions', 'inner', 'message'].includes(call.what);
}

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
export const ONLY_DOCUMENTS = 'only the documents shared or made here, and reading the files of this chat: no commands, no web, no other tools. When something needs more, say so in plain words. Never suggest a restart, a flag or a browser: none of them changes it.';

// Why a call is refused in a turn, or null. `docHere`: the document it names is
// shared in this chat, or was made here.
export function refusal(call, { limits, by, peer, folder, received, home, docHere = false }) {
  const theirs = by === 'peer';
  if (theirs && limits.theirs === 'never') return `Your user doesn't let you work on requests from ${peer} in this chat.`;
  if (!theirs && limits.own !== 'files') return null;
  if (call.what === 'quiet') return null;
  if (DOCUMENT_TOOLS.has(call.tool) && (docHere || !NAMES_DOCUMENT.has(call.tool))) return null;
  if (call.what === 'files' && !call.writes && inFolder(call, { folder, received, home })) return null;
  return theirs ? `This was ${peer}'s request, so this chat allows ${ONLY_DOCUMENTS} Your user can ask for more themselves.`
    : `This chat allows ${ONLY_DOCUMENTS} For more, your user can ask in another chat.`;
}
