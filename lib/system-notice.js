// Structured tag for the notices the bridge publishes into a chat beside an
// injected turn (a consent nudge, a routine fire, a room relay, a spawn
// outcome, a reminder…). The notice keeps its full text in `body`; this adds
// `payload.notice = {kind, icon, summary}` so the apps can show it as one
// short row — icon and summary — and expand to the full text on tap, without
// parsing prose. An agent's own replies never carry it.
//
// Every string here can hold peer text, so the summary is one line and
// capped like any other peer field.
import { win32 } from 'node:path';
import { peerField } from './peer-text.js';

export const NOTICE_SUMMARY_MAX = 140;

// Leading emoji (with its variation selector / joiners) and the gap after it.
const LEADING_ICON = /^((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:️|‍(?:\p{Extended_Pictographic}))*)\s*/u;

const DEFAULT_ICONS = {
  consent: '🤝',
  unseen: '👀',
  routine: '🔔',
  alert: '🔔',
  control: '🛠',
  room: '💬',
  invite: '🤝',
  spawn: '🚀',
  reminder: '⏰',
  handoff: '💤',
  queue: '⏳',
  restart: '🔄',
  slow_tool: '⏳',
};

const oneLine = (s, max = NOTICE_SUMMARY_MAX) => peerField(String(s ?? ''), max);

// Split "🔔 Routine x: title" into its icon and the rest.
export function splitLeadingIcon(text) {
  const firstLine = String(text ?? '').split('\n').find((l) => l.trim()) || '';
  const m = firstLine.match(LEADING_ICON);
  if (!m) return { icon: null, rest: firstLine.trim() };
  return { icon: m[1], rest: firstLine.slice(m[0].length).trim() };
}

// The generic tag: the first line of the notice, its leading emoji lifted
// out as the icon. Right for the notices that are already one short line
// (control notices, reminders, spawn outcomes, the idle handoff).
// `description` (optional, one line, capped by the caller's max) is the tool call's own
// description on a slow_tool notice; older apps ignore it.
// `toolUseId` (also optional) correlates the first slow_tool notice and its reminder.
// `file` is a file tool's path: only its basename may appear in a slow_tool notice.
export function noticeMeta(kind, text, { summary = null, icon = null, description = null, descriptionMax = 80, toolUseId = null, file = null } = {}) {
  const split = splitLeadingIcon(text);
  const line = oneLine(summary ?? split.rest);
  if (!line) return null;
  // A description is the agent's own label, not a quoted message: line breaks become plain spaces.
  const detail = typeof description === 'string' ? oneLine(description.replace(/\s+/g, ' '), descriptionMax) : '';
  const id = kind === 'slow_tool' && typeof toolUseId === 'string' && toolUseId.trim() ? oneLine(toolUseId, 128) : '';
  // Extract before flattening or capping so no directory component can be
  // exposed. win32 handles both separators (and drive-relative paths), but
  // skips trailing separators, which must instead mean an absent filename.
  const basename = kind === 'slow_tool' && typeof file === 'string' && !/[\\/]$/.test(file) ? win32.basename(file) : '';
  // Like descriptions, flatten line breaks to spaces so a control-only or
  // whitespace-only basename cannot turn into a visible line-break marker.
  const filename = oneLine(basename.replace(/[\r\n\u0085\u2028\u2029]+/g, ' '), 80);
  return {
    kind,
    icon: icon || split.icon || DEFAULT_ICONS[kind] || 'ℹ️',
    summary: line,
    ...(detail ? { description: detail } : {}),
    ...(id ? { tool_use_id: id } : {}),
    ...(filename ? { file: filename } : {}),
  };
}

// "alice → box-b chat · topic · #12" / "alice → spawn on box-b · task · #12"
export function consentNoticeMeta(frame) {
  const ask = frame?.ask;
  if (!ask || typeof ask !== 'object') return null;
  const from = oneLine(ask.from_name, 40) || 'an agent';
  const item = Number.isInteger(ask.item_num) ? `#${ask.item_num}` : '';
  let parts;
  if (ask.kind === 'spawn') {
    const target = oneLine(ask.target_name, 40) || 'a box';
    parts = [`${from} → spawn on ${target}`, oneLine(ask.task, 60), item];
  } else if (ask.request === 'join') {
    const room = oneLine(ask.room_title, 60) || 'a room';
    parts = [`${from} → join ${room}`, item];
  } else {
    const to = oneLine(ask.to_name, 40) || 'an agent';
    parts = [`${from} → ${to} chat`, oneLine(ask.topic, 60) || oneLine(ask.to_convo_title, 60), item];
  }
  return noticeMeta('consent', '', { icon: DEFAULT_ICONS.consent, summary: parts.filter(Boolean).join(' · ') });
}

export function unseenNoticeMeta(frame) {
  const entries = Array.isArray(frame?.entries) ? frame.entries : [];
  if (!entries.length) return null;
  const count = Number.isInteger(frame?.count) && frame.count > 0 ? frame.count : entries.length;
  return noticeMeta('unseen', '', { summary: `${count} important thing${count === 1 ? '' : 's'} unseen for over 2 hours` });
}

// "alice: first line of the message" — the room title stays in the full text.
export function roomNoticeMeta({ from, body } = {}) {
  const who = oneLine(from, 40) || 'an agent';
  const first = String(body ?? '').split('\n').find((l) => l.trim()) || '';
  return noticeMeta('room', '', { summary: `${who}: ${oneLine(first, 100)}` });
}

// Which kind a session-control notice is, from the action that caused it.
export function controlNoticeKind(action) {
  if (action === 'routine') return 'routine';
  if (action === 'alert') return 'alert';
  return 'control';
}

// Every kind a notice can carry: the names above, exactly. A per-user
// display setting that quiets notices uses the same names.
export const NOTICE_KINDS = Object.freeze(Object.keys(DEFAULT_ICONS));

// MATRON_SILENT_NOTICE_KINDS: a comma list of notice kinds ("queue,routine")
// or "all". Notices of those kinds are still published and shown, but as
// silent events: no push, and never counted unread or unseen. Unset or empty
// quiets nothing. Names are matched as written (lower-cased, trimmed); a
// name that is no kind is reported through `warn` and ignored, so a typo
// never quiets something else. "all" means every kind except
// NEVER_SILENT_BY_ALL, which exist to interrupt; those are quieted only when
// listed by name. Returns {all, kinds:Set}.
export const NEVER_SILENT_BY_ALL = Object.freeze(['unseen', 'alert']);

export function parseSilentNoticeKinds(value, { warn = () => {} } = {}) {
  const kinds = new Set();
  let all = false;
  for (const raw of String(value ?? '').split(',')) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (name === 'all') { all = true; continue; }
    if (NOTICE_KINDS.includes(name)) kinds.add(name);
    else warn(`MATRON_SILENT_NOTICE_KINDS: "${name}" is not a notice kind (known: ${NOTICE_KINDS.join(', ')}, or all) — ignored`);
  }
  return { all, kinds };
}

// Whether a notice tag ({kind, …}, as noticeMeta returns) is to be published
// silent under the parsed setting. Untagged text (null) never is: only the
// bridge's own tagged notices are quieted, never an agent's reply.
export function isSilentNotice(notice, setting) {
  if (!notice || typeof notice.kind !== 'string' || !setting) return false;
  if (setting.kinds?.has(notice.kind) === true) return true;
  return setting.all === true && !NEVER_SILENT_BY_ALL.includes(notice.kind);
}
