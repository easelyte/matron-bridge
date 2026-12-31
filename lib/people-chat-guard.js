// What the agent of a people chat may do without asking, and what makes its
// posts private (docs/people-chats.md). Asked before every tool call; the
// model never sets a mark itself. Nothing here knows which agent it is: a call
// comes as `{tool, doc?, connector?, room?, paths?, command?, cwd?}`.
import os from 'node:os';
import path from 'node:path';
import { shownTitle } from './people-chat-text.js';

const reads = (kind, ...tools) => tools.map(tool => [tool, kind]);
const READS = new Map([
  ...reads('memories', 'memory_list', 'memory_get', 'memory_recall'),
  ...reads('search', 'search'),
  ...reads('chats', 'agent_chat_read', 'agent_chat_send', 'agent_chat_join', 'agent_sessions', 'agent_roster', 'unseen_list', 'unseen_mine'),
  ...reads('tracker', 'item_list', 'item_get', 'mission_list', 'mission_get', 'mission_join', 'mission_shares', 'project_list', 'project_get', 'consent_list', 'routine_list', 'timeline_week_read'),
]);
const DOC_READS = new Set(['docs_read', 'docs_shared_read', 'docs_read_google_feedback']);
const DOC_CHANGES = new Set(['docs_edit', 'docs_shared_edit']);
const ASKS = new Set(['memory_save', 'memory_delete', 'agent_chat_send', 'mission_share', 'session_share', 'share_html_page', 'share_sensitive_data', 'connector']);
const USED_MAX = 8;
const NAME_MAX = 40;
const AGENTS = { claude: 'Claude', codex: 'Codex' };

export const agentName = kind => AGENTS[kind] ?? 'Your agent';

// "Gmail and your memories", or "Gmail and Sam's memories".
export function usedWords(used, whose = 'your') {
  const words = {
    memories: `${whose} memories`, search: `${whose} search`, chats: `${whose} other chats`, tracker: `${whose} tasks`,
    documents: `${whose} other documents`, files: 'private files',
  };
  const list = used.map(({ kind, name }) => name ?? words[kind] ?? 'a connector');
  return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] ?? '';
}

// ---- private files ------------------------------------------------------------

const inside = (folder, file) => file === folder || file.startsWith(folder.replace(/\/$/, '') + path.sep);
const AGENT_FOLDERS = ['.claude', '.codex', '.matron'];
const WILDCARD = /[*?[{]/;

// The agents' and the bridge's own folders at home hold memories, other chats
// and their files. `own`: this chat's folders. A pattern counts when it can
// reach there.
function isPrivate(file, { home, own }) {
  if (own.some(folder => inside(folder, file))) return false;
  const wildcard = file.search(WILDCARD);
  const stem = wildcard < 0 ? file : file.slice(0, wildcard);
  if (stem === path.join(home, '/') + '.') return true;
  const [first, second] = path.relative(home, stem).split(path.sep);
  if (wildcard >= 0 && second === undefined && /^\.[^.]/.test(first) && AGENT_FOLDERS.some(name => name.startsWith(first))) return true;
  return AGENT_FOLDERS.some(name => first.startsWith(name)) && !(['.claude', '.codex'].includes(first) && ['skills', 'plugins'].includes(second));
}

function readsPrivate({ cwd, paths = [], searches = false, command }, folders) {
  const { home } = folders;
  const full = file => path.resolve(cwd ?? home, file.replace(/^~(?=\/|$)|^\$HOME\b|^\$\{HOME\}/, home));
  const above = file => inside(full(file).split(WILDCARD)[0].replace(/(?<=.)\/$/, ''), home);
  if (paths.some(file => isPrivate(full(file), folders) || (searches && above(file)))) return true;
  if (!command) return false;
  // The words of the command that can be paths; a relative one may be meant
  // from the home folder, after a `cd`.
  const words = command.replace(/["'\\]/g, '').split(/[\s`;|&<>()=]+/).filter(word => word.includes('/') || word.startsWith('.'));
  return isPrivate(full('.'), folders) || words.some(word => isPrivate(full(word), folders) || (word.startsWith('.') && isPrivate(path.resolve(home, word), folders)));
}

// ---- one call -------------------------------------------------------------------

// An own document goes by its id, one of the other person by its share.
const sameDoc = (id, tool = null) => doc => (doc.yours ? doc.doc_id : doc.share_id) === id && (tool === null || tool.startsWith('docs_shared') === !doc.yours);
export const peerCanOpen = doc => !doc.yours || doc.state === 'open';

// `docs`: the chat's documents, null when they are not known now. `made`: the
// documents this session made; `marked`: what each was made with, when that
// was private; `used`: what this turn used so far.
export function decide(call, { docs = null, used = [], made = [], marked = {}, peer, kind, home = os.homedir(), own = [] }) {
  if (typeof call?.tool !== 'string') return { decision: 'deny', used: [] };
  const uses = [];
  if (READS.has(call.tool)) uses.push({ kind: READS.get(call.tool) });
  if (call.tool === 'connector') uses.push({ kind: 'connector', name: [...shownTitle(call.connector)].slice(0, NAME_MAX).join('') || 'a connector' });
  const here = call.doc ? docs?.find(sameDoc(call.doc, call.tool)) : null;
  if (DOC_READS.has(call.tool) && call.doc && !here && !made.includes(call.doc)) uses.push({ kind: 'documents' });
  if ((DOC_READS.has(call.tool) || DOC_CHANGES.has(call.tool)) && Object.hasOwn(marked, call.doc ?? '') && !(here && peerCanOpen(here))) uses.push(...marked[call.doc]);
  if (readsPrivate(call, { home, own })) uses.push({ kind: 'files' });

  if (ASKS.has(call.tool) || call.room) return { decision: 'ask', used: uses };
  // An edit would show the other person what this turn used.
  const all = [...used, ...uses];
  if (DOC_CHANGES.has(call.tool) && all.length && (here ? peerCanOpen(here) : !made.includes(call.doc) && (docs === null || call.tool === 'docs_shared_edit'))) {
    return { decision: 'ask', used: uses, question: `${agentName(kind)} used ${usedWords(all)} for this. Change ${here ? `“${shownTitle(here.title)}”` : 'the document'}? ${here || call.tool === 'docs_edit' ? peer : 'Its owner'} can see it.` };
  }
  return { decision: 'allow', used: uses };
}

// ---- the marks of a session --------------------------------------------------------

// Saved with the session, so that a restart in the middle of a turn, or a
// document posted next week, changes nothing. `docsOf(session)` reads the
// chat's documents again; `ownFolders(session)` are its own; `held(session)`:
// what an earlier turn used, while something it started still runs.
export function createChatGuard({ docsOf, save = () => {}, ownFolders = () => [], held = () => [], home }) {
  const at = session => session.peopleChat;
  const known = session => session._chatView?.docs ?? null;
  // Messages of a room come in by themselves.
  const roomMessages = session => (session.currentTurn?.causes?.some(cause => cause?.kind === 'room_message') ? [{ kind: 'chats' }] : []);
  const merge = (...lists) => {
    const list = new Map(lists.flat().map(use => [JSON.stringify([use.kind, use.name ?? null]), use]));
    return [...list.values()].slice(0, USED_MAX);
  };
  const marks = session => merge(at(session).used ?? [], held(session), roomMessages(session));

  return {
    marks,
    clear(session) {
      if (!at(session).used?.length) return;
      delete at(session).used;
      save(session);
    },
    async check(session, call) {
      // Its person may have shown a document on since the turn began.
      const missing = call?.doc && (!known(session)?.some(sameDoc(call.doc, call.tool)) || (DOC_CHANGES.has(call.tool) && marks(session).length));
      const docs = missing ? await docsOf(session) : known(session);
      const { used: uses, ...answer } = decide(call, { ...at(session), docs, used: marks(session), own: ownFolders(session), ...(home ? { home } : {}) });
      const used = merge(at(session).used ?? [], uses);
      if (used.length > (at(session).used?.length ?? 0)) {
        at(session).used = used;
        save(session);
      }
      return answer;
    },
    // A document was made or changed here.
    docSaved(session, id, { created = false } = {}) {
      const chat = at(session);
      const used = marks(session);
      const here = known(session)?.find(sameDoc(id));
      if (created) chat.made = [...(chat.made ?? []), id];
      if (used.length && !(here && peerCanOpen(here))) chat.marked = { ...chat.marked, [id]: merge(chat.marked?.[id] ?? [], used) };
      if (created || used.length) save(session);
    },
    // What the documents of a post were made with.
    docMarks(session, ids) {
      return merge(...ids.map(id => (known(session)?.some(doc => doc.doc_id === id && peerCanOpen(doc)) ? [] : at(session).marked?.[id] ?? [])));
    },
    merge,
  };
}
