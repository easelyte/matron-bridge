import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createJournalRequester, enc } from './journal-http.js';
import { peerField } from './peer-text.js';
import { redactViewerLinks } from './viewer-link-redaction.js';

const MARKDOWN_MAX = 48 * 1024;
const TITLE_MAX = 120;
const CHUNK_MAX = 16 * 1024;
const DISCOVERY_TIMEOUT_MS = 750;
const DISCOVERY_RETRY_DELAY_MS = 150;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const CURSOR = /^([a-zA-Z0-9_-]{1,128}):([1-9]\d{0,15}):([1-9]\d{0,15})$/;
const INELIGIBLE_CHAT = /^(?:bridge-|room_|people_|inbound_)|:(?:sub|codex):/;
const INPUT_FIELDS = {
  available: [],
  read: ['doc_id', 'cursor'],
  create: ['title', 'markdown', 'scope'],
  edit: ['doc_id', 'base_version', 'markdown', 'title'],
};

export const DOCS_FOREIGN_ERROR = 'Docs are unavailable in turns started by another person.';
export const isDocsTool = (name) => typeof name === 'string' && /^mcp__ask[-_]user__docs_(?:create|read|edit)$/.test(name);

const fail = (status, error, details) => ({ status, body: { error, ...details } });
const bad = (error) => fail(400, error);
const missing = () => fail(404, 'Doc or conversation not found.');
const stale = (version) => fail(409, 'This doc changed. Read the latest version and try again.', { current_version: version });
const unreachable = () => fail(502, 'The journal could not be reached.');
export const DOCS_UNCONFIRMED = 'The write may have been saved. List or read Docs before trying again. '
  + 'If this chat has changed mission since, ask your user to check the earlier mission first.';
const unconfirmed = () => fail(502, DOCS_UNCONFIRMED);
const positiveInt = (n) => Number.isSafeInteger(n) && n > 0;
const validId = (id) => typeof id === 'string' && ID.test(id);

export function createDocsClient(opts) {
  const request = createJournalRequester(opts);
  return (method, convoId, docId, body, timeoutMs) => request(
    method, `/conversations/${enc(convoId)}/docs${docId ? `/${enc(docId)}` : ''}`, { body, timeoutMs },
  );
}

function journalFailure({ status, data }) {
  if (status === 0) return unreachable();
  if (status === 404) return missing();
  if (status === 409 && data.error === 'stale_version') return stale(data.current_version);
  if (status === 409 && data.error === 'mutation_key_reused') return fail(409, 'This mutation key was already used.');
  if (status === 413 && positiveInt(data.limit)) {
    const message = {
      markdown_too_large: 'Markdown is too large',
      title_too_long: 'The title is too long',
      request_too_large: 'The request is too large',
    }[data.error] || 'Document limit reached';
    return fail(413, `${message} (limit ${data.limit}).`, { limit: data.limit });
  }
  if (status === 400) return bad(peerField(redactViewerLinks(typeof data.reason === 'string' ? data.reason : ''), 240)
    || 'The journal rejected the document.');
  return fail(502, 'The journal did not return a document result.');
}

function summary(doc) {
  if (!validId(doc?.id) || typeof doc.title !== 'string' || !positiveInt(doc.version)
      || !['chat', 'mission'].includes(doc.home?.kind) || typeof doc.home.id !== 'string') return null;
  const { id, title, home, version, updated_at, updated_by, bytes } = doc;
  return { id, title: redactViewerLinks(title), home: { kind: home.kind, id: home.id }, version, updated_at, updated_by, bytes };
}

function readPosition({ doc_id: docId, cursor }) {
  if (docId !== undefined && !validId(docId)) return { err: bad('Use the doc_id from the Docs list.') };
  if (cursor === undefined) return { docId, offset: 0 };
  const match = typeof cursor === 'string' && CURSOR.exec(cursor);
  if (!match || (docId !== undefined && match[1] !== docId) || !positiveInt(Number(match[2])) || !positiveInt(Number(match[3]))) {
    return { err: bad('Use the next_cursor from docs_read with the same doc_id, or by itself.') };
  }
  return { docId: match[1], version: Number(match[2]), offset: Number(match[3]) };
}

const continuation = (byte) => (byte & 0xc0) === 0x80;

function readChunk(doc, markdown, { version, offset }) {
  if (version !== undefined && doc.version !== version) return stale(doc.version);
  // Redact the whole body before slicing, so a link crossing the chunk
  // boundary is subject to the same viewer-link policy as other agent reads.
  const text = Buffer.from(redactViewerLinks(markdown));
  if ((offset && offset >= text.length) || continuation(text[offset])) return bad('Use the next_cursor from docs_read.');
  let end = Math.min(offset + CHUNK_MAX, text.length);
  while (continuation(text[end])) end -= 1;
  return {
    status: 200,
    body: {
      doc,
      markdown: text.toString('utf8', offset, end),
      next_cursor: end < text.length ? `${doc.id}:${doc.version}:${end}` : null,
    },
  };
}

function validateWrite(op, { title, markdown, scope, doc_id: docId, base_version: base }) {
  if (op === 'edit' && (!validId(docId) || !positiveInt(base))) {
    return bad('Use a doc_id and a positive base_version from docs_read.');
  }
  if (scope !== undefined && scope !== 'chat' && scope !== 'mission') return bad('scope must be chat or mission.');
  if (op === 'create' || title !== undefined) {
    // eslint-disable-next-line no-control-regex -- titles are single-line text.
    if (typeof title !== 'string' || !title.trim() || !title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title)) {
      return bad('title must be nonempty text without control characters.');
    }
    if ([...title].length > TITLE_MAX) return fail(413, 'The title is too long (limit 120 characters).', { limit: TITLE_MAX });
  }
  if (op === 'edit' && markdown === undefined) {
    return title === undefined ? bad('Specify title or markdown.') : null;
  }
  // eslint-disable-next-line no-control-regex -- Markdown allows tab, CR and LF only.
  if (typeof markdown !== 'string' || !markdown.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(markdown)) {
    return bad('markdown must be text without control characters other than tabs and line breaks.');
  }
  if (Buffer.byteLength(markdown.replace(/\r\n?/g, '\n')) > MARKDOWN_MAX) {
    return fail(413, 'Markdown is too large (limit 48 KiB).', { limit: MARKDOWN_MAX });
  }
  return null;
}

export function createDocsHandlers({ sessions, client, docsSupported, journalConvoIdFor, isRoom, isCoordinator, accountLocked }) {
  function eligible(session) {
    if (accountLocked() || !session?.alive || session.foreignTurn
        || !['claude', 'codex'].includes(session.agent)) return null;
    const convoId = journalConvoIdFor(session);
    if (!validId(convoId) || INELIGIBLE_CHAT.test(convoId) || INELIGIBLE_CHAT.test(session.roomId)
        || isRoom(session.roomId) || isRoom(convoId) || isCoordinator(session, convoId)) return null;
    return convoId;
  }

  return async (op, caller, input) => {
    const roomId = caller?.kind === 'session' ? caller.roomId : null;
    const session = roomId && sessions.get(roomId);
    const convoId = docsSupported() && eligible(session);
    if (!convoId) return missing();
    const sameEligibleSession = () => sessions.get(roomId) === session && eligible(session) === convoId;
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some((key) => !INPUT_FIELDS[op].includes(key))) return bad('Unexpected Docs input.');
    if (op === 'available') {
      // The session can have a local record after the journal has transferred
      // the chat or changed its eligibility. Confirm the journal's authority
      // without returning any document data to the tool inventory request.
      const canDiscover = () => docsSupported() && sameEligibleSession();
      const list = (timeoutMs) => client('GET', convoId, undefined, undefined, timeoutMs);
      const deadline = performance.now() + DISCOVERY_TIMEOUT_MS;
      let r = await list(DISCOVERY_TIMEOUT_MS);
      // On a spawn, the startup HTTP request can beat the conversation upsert
      // sent over the journal WebSocket. Recheck within the startup budget.
      if (r.status === 404 && session.spawnedByAgent && canDiscover()
          && deadline - performance.now() > DISCOVERY_RETRY_DELAY_MS) {
        await delay(DISCOVERY_RETRY_DELAY_MS);
        const remaining = Math.floor(deadline - performance.now());
        if (remaining > 0 && canDiscover()) r = await list(remaining);
      }
      return r.status === 200 && Array.isArray(r.data.docs) && canDiscover()
        ? { status: 204 } : missing();
    }

    const turn = session.currentTurn;
    const stillEligible = () => session.currentTurn === turn && sameEligibleSession();
    if (op === 'read') {
      const position = readPosition(input);
      if (position.err) return position.err;
      const r = await client('GET', convoId, position.docId);
      if (!stillEligible()) return missing();
      if (r.status !== 200) return journalFailure(r);
      if (position.docId) {
        const doc = summary(r.data);
        if (doc?.id !== position.docId || typeof r.data.markdown !== 'string') return journalFailure(r);
        return readChunk(doc, r.data.markdown, position);
      }
      const docs = Array.isArray(r.data.docs) && r.data.docs.map(summary);
      if (!docs || docs.includes(null)) return journalFailure(r);
      return { status: 200, body: { docs } };
    }

    const invalid = validateWrite(op, input);
    if (invalid) return invalid;
    const { doc_id: docId, ...fields } = input;
    const body = { ...fields, mutation_key: randomUUID() };
    const method = op === 'create' ? 'POST' : 'PUT';
    const expected = op === 'create' ? 201 : 200;
    const send = () => client(method, convoId, docId, body);
    const canConfirm = () => docsSupported() && stillEligible();
    let r = await send();
    if (!canConfirm()) return unconfirmed();
    // A disconnect, gateway failure, or lost JSON reply may follow a commit.
    // Retry once with the same key and payload, through journal authority.
    const lostReply = ({ status, data }) => status === 0 || status === 502 || status === 504
      || (status === expected && !summary(data.doc));
    if (lostReply(r)) {
      r = await send();
      // The journal replays a saved outcome before its version and limit
      // checks, so those answers settle the write. It checks access first, so
      // a 404 (or any other status) says nothing about the first attempt.
      const settled = [expected, 400, 409, 413].includes(r.status);
      if (!canConfirm() || lostReply(r) || !settled) return unconfirmed();
    }
    if (r.status !== expected) return journalFailure(r);
    return { status: expected, body: { doc: summary(r.data.doc) } };
  };
}
