// Optional author metadata, captured when the prose is produced, not when a
// queued journal frame is delivered. Do not publish placeholders as model ids.
import { codexSessionOptions } from './codex-account.js';
import { trackedEffort } from './effort-tracker.js';

function boundedId(value, max) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length <= max && /^[a-z0-9][a-z0-9._:/[\]-]*$/i.test(id)
    && id !== 'default' ? id : null;
}

export function messageModel(model, effort) {
  const id = boundedId(model, 128);
  if (!id) return {};
  const level = boundedId(effort, 16);
  return { model: id, ...(level ? { effort: level } : {}) };
}

export function sessionMessageModel(session) {
  if (session?.agent === 'codex') {
    const { model, effort } = codexSessionOptions(session);
    return messageModel(model, effort);
  }
  return messageModel(session?.currentModel || session?.initData?.model, trackedEffort(session));
}

// sendCallback drives the journal mirror synchronously. Scope the stamp to
// all chunks of this reply, including chunks after the single-use stream ref.
export function withMessageModel(session, stamp, send) {
  const previous = session._journalMessageModel;
  session._journalMessageModel = stamp;
  try { return send(); }
  finally { session._journalMessageModel = previous; }
}
