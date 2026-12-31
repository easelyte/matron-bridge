// What the agent of a people chat may do without asking, and what makes its
// posts private (docs/people-chats.md). Asked before every tool call; the
// model never sets a mark itself. Nothing here knows which agent it is: a call
// comes as `{tool, doc?, connector?, reads?, room?, what?, paths?, writes?,
// command?, cwd?, subAgent?}`, one of the tracker with `item?, mission?,
// project?, into?, sharedBy?`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addSpan, fileUses, namedFiles } from './people-chat-file-marks.js';
import { asksFirst, refusal, strictest } from './people-chat-limit.js';
import { isInstructions } from './people-chat-planted.js';
import { shownTitle } from './people-chat-text.js';
import { changesProtected, PROTECTED } from './people-chat-protected.js';
import { writesTracker } from './people-chat-tracker.js';

const reads = (kind, ...tools) => tools.map(tool => [tool, kind]);
const READS = new Map([
  ...reads('memories', 'memory_list', 'memory_get', 'memory_recall'),
  ...reads('search', 'search'),
  ...reads('chats', 'agent_chat_read', 'agent_chat_send', 'agent_chat_join', 'agent_sessions', 'agent_roster', 'unseen_list', 'unseen_mine'),
  ...reads('tracker', 'item_list', 'item_get', 'mission_list', 'mission_get', 'mission_join', 'mission_shares', 'project_list', 'project_get', 'consent_list', 'routine_list', 'timeline_week_read'),
]);
const DOC_READS = new Set(['docs_read', 'docs_shared_read', 'docs_read_google_feedback']);
const DOC_CHANGES = new Set(['docs_edit', 'docs_shared_edit']);
const ASKS = new Set(['memory_save', 'memory_delete', 'agent_chat_send', 'mission_share', 'session_share', 'share_html_page', 'share_sensitive_data']);
const INSTRUCTIONS = 'A file with this name gives an agent instructions, and this chat doesn\'t start with one in its folder. Use another name, or a folder inside it.';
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
  const list = [...new Set(used.map(({ kind, name }) => name ?? words[kind] ?? 'a connector'))];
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
const kindOf = tool => (tool.startsWith('item_') ? 'task' : tool.startsWith('project_') ? 'project' : 'mission');
export const peerCanOpen = doc => !doc.yours || doc.state === 'open';

// `docs`: the chat's documents, null when they are not known now. `made`: the
// documents this session made; `marked`: what each was made with, when that
// was private; `used`: what this turn used so far; `fromFiles`: what the files
// it names were made with; `shared`: who else can read what it changes, as
// lib/people-chat-tracker.js says it. `level` and `by`: how much this turn may
// do (lib/people-chat-limit.js); without a level that is the least.
export function decide(call, { level, by, folder, received, docs = null, used = [], made = [], marked = {}, fromFiles = [], shared = { shared: null }, peer, kind, home = os.homedir(), own = [], bridge }) {
  if (typeof call?.tool !== 'string') return { decision: 'deny', used: [] };
  if (changesProtected(call, { home, bridge })) return { decision: 'deny', reason: PROTECTED, used: [] };
  // What a sub-agent does was begun in a turn that may start one.
  const refused = refusal(call, { level, by: call.subAgent ? 'me' : by, peer, folder, received, home });
  if (refused) return { decision: 'deny', reason: refused, used: [] };
  if (call.writes && folder && call.paths?.some(file => isInstructions(path.relative(folder, path.resolve(call.cwd ?? folder, file)).split(path.sep)[0]))) return { decision: 'deny', reason: INSTRUCTIONS, used: [] };
  const uses = [];
  if (READS.has(call.tool)) uses.push({ kind: READS.get(call.tool) });
  if (call.tool === 'connector') uses.push({ kind: 'connector', name: [...shownTitle(call.connector)].slice(0, NAME_MAX).join('') || 'a connector' });
  const here = call.doc ? docs?.find(sameDoc(call.doc, call.tool)) : null;
  if (DOC_READS.has(call.tool) && call.doc && !here && !made.includes(call.doc)) uses.push({ kind: 'documents' });
  if ((DOC_READS.has(call.tool) || DOC_CHANGES.has(call.tool)) && Object.hasOwn(marked, call.doc ?? '') && !(here && peerCanOpen(here))) uses.push(...marked[call.doc]);
  if (readsPrivate(call, { home, own })) uses.push({ kind: 'files' });

  uses.push(...fromFiles);

  // Reading in a connector follows the rules of any chat.
  if (ASKS.has(call.tool) || call.room || (call.tool === 'connector' && !call.reads) || (strictest(level) === 'careful' && asksFirst(call))) return { decision: 'ask', used: uses };
  // An edit would show the other person what this turn used.
  const all = [...used, ...uses];
  const because = all.length ? `${agentName(kind)} used ${usedWords(all)} for this. ` : '';
  // At its strictest its person looks at everything before the other one does.
  const looks = all.length > 0 || strictest(level) === 'strict';
  if (DOC_CHANGES.has(call.tool) && looks && (here ? peerCanOpen(here) : !made.includes(call.doc) && (docs === null || call.tool === 'docs_shared_edit'))) {
    return { decision: 'ask', used: uses, question: `${because}Change ${here ? `“${shownTitle(here.title)}”` : 'the document'}? ${here || call.tool === 'docs_edit' ? peer : 'Its owner'} can see it.` };
  }
  const tracker = writesTracker(call.tool) && used.length > 0;
  if ((tracker || (call.tool === 'docs_edit' && looks)) && shared.shared !== false) {
    const who = shared.people?.length ? `${shared.people.map(name => shownTitle(name)).join(' and ')} can` : 'Somebody else may';
    return { decision: 'ask', used: uses, question: `${because}${tracker ? `Save this in a ${kindOf(call.tool)}` : 'Change the document'}? ${who} see it.` };
  }
  return { decision: 'allow', used: uses };
}

// ---- the marks of a session --------------------------------------------------------

// Saved with the session, so that a restart in the middle of a turn, or a
// document posted next week, changes nothing. `docsOf(session)` reads the
// chat's documents again; `ownFolders(session)` are its own; `held(session)`:
// what an earlier turn used, while something it started still runs.
// `placeOf(session)`: `{folder, received}`, the chat's folder and the one its
// files come to. `docShared(session, id)` and `trackerShared(session, call)`:
// who else can read what a call changes.
export function createChatGuard({ docsOf, docShared = async () => ({ shared: false }), trackerShared = async () => ({ shared: null }), save = () => {}, ownFolders = () => [], placeOf = () => ({}), held = () => [], home }) {
  const at = session => session.peopleChat;
  const known = session => session._chatView?.docs ?? null;
  // Messages of a room come in by themselves.
  const roomMessages = session => (session.currentTurn?.causes?.some(cause => cause?.kind === 'room_message') ? [{ kind: 'chats' }] : []);
  const merge = (...lists) => {
    const list = new Map(lists.flat().map(use => [JSON.stringify([use.kind, use.name ?? null]), use]));
    return [...list.values()].slice(0, USED_MAX);
  };
  const marks = session => merge(at(session).used ?? [], held(session), roomMessages(session));
  const looks = (session, level) => marks(session).length > 0 || strictest(level) === 'strict';
  function add(session, uses) {
    const used = merge(at(session).used ?? [], uses);
    if (used.length === (at(session).used?.length ?? 0)) return;
    at(session).since ??= Date.now();
    at(session).used = used;
    save(session);
  }
  const fileMarks = (session, files) => merge(...files.map(file => fileUses(file, { spans: at(session).spans, saved: session._chatSaved, running: held(session).length > 0 })));
  // Whether somebody else can read what a call changes.
  async function sharedNow(session, call, docs) {
    if (writesTracker(call.tool)) return trackerShared(session, call);
    const here = docs?.find(sameDoc(call.doc, call.tool));
    return call.tool === 'docs_edit' && !(here && peerCanOpen(here)) ? docShared(session, call.doc) : undefined;
  }

  return {
    marks, fileMarks,
    // The running turn used something that no call says.
    mark: add,
    // The running turn may see what came of an earlier one that still has
    // something running, so it has the marks of that one as well, to its end.
    takeOver: session => add(session, merge(held(session), roomMessages(session))),
    // The turn is over. What it used counts for its files from now on.
    clear(session) {
      const chat = at(session);
      const open = chat.spans?.some(({ to }) => to === undefined);
      if (!chat.used?.length && !open) return;
      const now = Date.now();
      chat.spans = (chat.spans ?? []).map(span => ({ ...span, to: span.to ?? now }));
      if (chat.used?.length) chat.spans = addSpan(chat.spans, { from: chat.since ?? now, to: now, used: chat.used }, merge);
      delete chat.used;
      delete chat.since;
      save(session);
    },
    // What it left running may still write files.
    leftRunning(session, used) {
      at(session).spans = addSpan(at(session).spans, { from: Date.now(), used }, merge);
      save(session);
    },
    // Such a job is over.
    ranOut(session) {
      const now = Date.now();
      at(session).spans = (at(session).spans ?? []).map(span => ({ ...span, to: span.to ?? now }));
      save(session);
    },
    // The bridge wrote this file itself: a turn that ran then didn't.
    fileSaved(session, file) {
      try { (session._chatSaved ??= new Map()).set(file, fs.statSync(file).mtimeMs); } catch { /* it is gone */ }
    },
    // `level`: what the running turn has.
    async check(session, call, level) {
      // Its person may have shown a document on since the turn began.
      const missing = call?.doc && (!known(session)?.some(sameDoc(call.doc, call.tool)) || (DOC_CHANGES.has(call.tool) && looks(session, level)));
      const docs = missing ? await docsOf(session) : known(session);
      const own = ownFolders(session);
      const fromFiles = call ? fileMarks(session, namedFiles(call, { own, home })) : [];
      const shared = call && (looks(session, level) || at(session).marked?.[call.doc]) ? await sharedNow(session, call, docs) : undefined;
      const { used: uses, ...answer } = decide(call, { ...at(session), level, ...placeOf(session), docs, fromFiles, shared, used: marks(session), own, ...(home ? { home } : {}) });
      add(session, uses);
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
