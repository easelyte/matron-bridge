// Face ID to view a secret an agent shares (share_sensitive_data).
//
// When the account has an approval key, a shared value is not released to
// whoever holds its link. The bridge files a private step-up card for it
// ("View secret: <label>"), and the value is released only to a request that
// carries the user's signed tap on that card's View button: an `item_tap`
// statement over this item, its words and the subject
// {op:'view_secret', box, secret}. The Matron app signs it (Face ID / Touch
// ID unlock the device key) and sends it to this box through the viewer,
// together with the link's token. The value goes from the box to that device
// only, never through the journal.
//
// The box checks the signature itself:
// - with keys pinned on the box (lib/approval-gate.js), against those only,
//   spending the nonce in the gate's ledger;
// - with no pinned keys, against the account's live keys as the journal
//   lists them (GET /approval-keys). The signature, the item, the words, the
//   subject and the time are still checked here; only the list of keys
//   comes from the journal. Nonces are remembered in memory.
import { expiryTime } from './user-time.js';
import { verifyApproval } from './vendor/approval-verify.mjs';
import { WINDOWS } from './approval-gate.js';
import { promptDigest } from './items-approval.js';

export const VIEW_ACTION = 'View';
export const VIEW_LABEL = 'secret-view';
export const VIEW_OP = 'view_secret';

const value = (v) => (typeof v === 'function' ? v() : v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function viewSubject({ box, secretId }) {
  return { op: VIEW_OP, box: String(box), secret: String(secretId) };
}

export function viewItemTitle(label) {
  return `🔐 View secret: ${label}`;
}

export function viewItemBody({ label, expiresAt, zone }) {
  return [
    `An agent shared **${label}** with you.`,
    '',
    'Tap **View secret** in the Matron app. Face ID or Touch ID signs the request, this box checks the signature, and only then sends the value, straight to your device. It never passes through the journal or this tracker.',
    '',
    'The link on this card does not show the value in a browser.',
    '',
    `Expires ${expiryTime(expiresAt, zone)}.`,
  ].join('\n');
}

// The account's live keys from GET /approval-keys, as the verifier wants
// them ({keys:[{key_id, public_key}]}), or null when the journal cannot say.
// Only enclave keys: the verifier checks a signature over the statement's
// bytes, which a browser passkey's is not, so a passkey in this list would
// make an honest tap read as forged. The journal does not list passkeys to
// a box; an entry that names another kind is dropped here as well. (An entry
// with no `kind` is from a journal that predates kinds, and is an enclave
// key.)
export function liveKeysFrom(data) {
  if (!isObj(data) || data.enabled !== true || !Array.isArray(data.keys)) return null;
  return {
    keys: data.keys
      .filter((k) => isObj(k) && (k.revoked_at === null || k.revoked_at === undefined)
        && (k.kind === undefined || k.kind === 'enclave')
        && typeof k.key_id === 'string' && typeof k.public_key === 'string')
      .map((k) => ({ key_id: k.key_id, public_key: k.public_key })),
  };
}

export function createSensitiveView({
  // lib/approval-gate.js: used when it is on (keys pinned on this box).
  gate,
  // async () -> {status, data}: GET /approval-keys on the journal.
  fetchApprovalKeys,
  // async (itemId) -> {status, data:{item}}: the item as stored.
  getItem,
  // The journal's host as statements name it, and the account's name.
  journalHost,
  user,
  now = Date.now,
  log = console,
} = {}) {
  const warn = (msg) => { try { log.warn(msg); } catch { /* logging must never throw */ } };
  const gateOn = () => !!gate && gate.enabled === true;
  const nonces = new Map(); // nonce -> forget after (ms)

  // Read fresh every time: one request per share or view, and a key added
  // or revoked a moment ago counts at once.
  async function journalKeys() {
    let keys = null;
    try {
      const res = await fetchApprovalKeys();
      keys = res?.status === 200 ? liveKeysFrom(res.data) : null;
    } catch (e) {
      warn(`[sensitive-view] could not read the account's approval keys: ${e?.message ?? e}`);
    }
    return keys;
  }

  // Whether a shared value must wait for a signed View tap: the account has
  // a live key on the journal, or this box pins one. Unknown (null) when
  // neither can say, and the caller then refuses to share rather than fall
  // back to a bare link. A pinned keys file that cannot be read counts as no
  // pinned keys here, so the journal's answer still turns Face ID on (and
  // the check then refuses, failing closed).
  async function required() {
    const keys = await journalKeys();
    if (keys && keys.keys.length > 0) return true;
    if (gateOn() && gate.keyCount() > 0) return true;
    if (!keys) return null;
    return false;
  }

  function expectFor(record, item) {
    return {
      type: 'item_tap',
      subject: record.subject,
      item_num: item.num,
      item_id: item.id,
      action: VIEW_ACTION,
      reply_to: null,
      prompt_digest: promptDigest({ title: item.title, body: item.body }),
    };
  }

  // approval: {statement, signature}. record: the stored share, with
  // itemId and subject. -> {ok:true, keyId} | {ok:false, reason}
  async function check(approval, record) {
    if (!record?.itemId || !isObj(record.subject)) return { ok: false, reason: 'no_card' };
    let item;
    try {
      const res = await getItem(record.itemId);
      item = res?.status === 200 ? res.data?.item : null;
    } catch {
      item = null;
    }
    if (!isObj(item) || item.id !== record.itemId || !Number.isInteger(item.num)) return { ok: false, reason: 'card_unreadable' };
    const expect = expectFor(record, item);

    if (gateOn()) {
      const r = gate.check(approval, { ...expect, maxAgeMs: WINDOWS.tap });
      return r.ok ? { ok: true, keyId: r.keyId } : { ok: false, reason: r.reason };
    }

    const journal = value(journalHost);
    const account = value(user);
    if (typeof journal !== 'string' || !journal || typeof account !== 'string' || !account) return { ok: false, reason: 'identity_unknown' };
    if (!isObj(approval) || Object.keys(approval).sort().join() !== 'signature,statement'
      || typeof approval.statement !== 'string' || typeof approval.signature !== 'string') return { ok: false, reason: 'bad_statement' };
    const keys = await journalKeys();
    if (!keys || keys.keys.length === 0) return { ok: false, reason: 'no_keys' };
    let r;
    try {
      r = verifyApproval(approval, { keys, expect: { journal, user: account, ...expect }, now: now(), maxAgeMs: WINDOWS.tap });
    } catch (e) {
      warn(`[sensitive-view] the check itself failed: ${e?.message ?? e}`);
      return { ok: false, reason: 'check_failed' };
    }
    if (!r || r.ok !== true) return { ok: false, reason: typeof r?.reason === 'string' ? r.reason : 'check_failed' };
    const t = now();
    for (const [n, until] of nonces) if (until <= t) nonces.delete(n);
    if (nonces.has(r.statement.nonce)) return { ok: false, reason: 'nonce_reused' };
    nonces.set(r.statement.nonce, r.statement.signed_at + WINDOWS.tap + 60_000);
    return { ok: true, keyId: r.statement.key_id };
  }

  return { required, check, subject: viewSubject };
}

// Shared values live in this process's memory only, so a restart loses them
// and their expiry timers. Their View cards would stay open and fail when
// tapped ("already viewed"). This closes every open View card this box filed
// whose value it no longer holds. Cards filed in the last `graceMs` are left
// alone: the share may be between filing its card and storing its value.
export const LOST_CARD_COMMENT = 'This share is no longer on the box (the bridge restarted, or it expired). Ask the agent to share it again.';

export async function sweepViewCards({ list, close, boxName, isLive, now = Date.now, graceMs = 120_000, maxPages = 10, log = console } = {}) {
  const box = typeof boxName === 'function' ? boxName() : boxName;
  if (typeof box !== 'string' || !box) return { closed: 0, skipped: 'no_identity' };
  let cursor;
  let closed = 0;
  for (let page = 0; page < maxPages; page++) {
    let res;
    try {
      res = await list({ label: VIEW_LABEL, state: 'open', limit: 100, cursor });
    } catch (e) {
      res = { status: 0, data: { error: e?.message ?? String(e) } };
    }
    if (res?.status !== 200 || !Array.isArray(res.data?.items)) {
      try { log.warn(`[sensitive-view] could not list View cards (HTTP ${res?.status ?? '?'})`); } catch { /* never throw */ }
      return { closed, skipped: 'list_failed' };
    }
    for (const item of res.data.items) {
      const s = item?.subject;
      if (!isObj(s) || s.op !== VIEW_OP || s.box !== box || typeof s.secret !== 'string') continue;
      if (item.state !== undefined && item.state !== 'open') continue;
      if (isLive(s.secret)) continue;
      const created = typeof item.created_at === 'number' ? item.created_at : Date.parse(item.created_at);
      if (!Number.isFinite(created) || now() - created < graceMs) continue;
      try {
        const r = await close(item.id, { resolution: 'cancelled', comment: LOST_CARD_COMMENT });
        if (r?.status === 200) closed++;
      } catch { /* the next sweep tries again */ }
    }
    cursor = res.data.next_cursor;
    if (!cursor) break;
  }
  return { closed };
}
