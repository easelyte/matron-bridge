import { describe, it, expect } from 'vitest';
import { createSensitiveView, viewSubject, liveKeysFrom, VIEW_ACTION } from '../lib/sensitive-view.js';
import { createApprovalGate } from '../lib/approval-gate.js';
import { promptDigest } from '../lib/items-approval.js';
import { sign, otherKeyPem, vectors, SIGNED_AT, UNIX, tempKeys, PINNED } from './approval-helpers.js';

// Face ID to view a shared secret: the value is released only to a signed
// tap on its own View card, checked on the box.

const item = { id: 'it_view1', num: 41, title: '🔐 View secret: Demo key', body: 'An agent shared **Demo key** with you.' };
const subject = viewSubject({ box: 'box-a', secretId: 'sec-1' });
const record = { itemId: item.id, subject };
const now = () => SIGNED_AT + 1000;

function tap(overrides = {}) {
  return sign({
    type: 'item_tap',
    subject: overrides.subject ?? subject,
    nonce: overrides.nonce,
    privateKeyPem: overrides.privateKeyPem,
    tap: {
      item: { id: overrides.itemId ?? item.id, num: overrides.num ?? item.num, reply_to: null },
      action: overrides.action ?? VIEW_ACTION,
      prompt_digest: overrides.digest ?? promptDigest({ title: item.title, body: item.body }),
    },
  });
}

const journalKeys = (keys = [{ key_id: vectors.key_id, public_key: vectors.public_key, revoked_at: null }]) =>
  async () => ({ status: 200, data: { enabled: true, journal: 'journal.example', keys } });

function view({ gate = { enabled: false }, fetchApprovalKeys = journalKeys(), getItem = async () => ({ status: 200, data: { item } }) } = {}) {
  return createSensitiveView({ gate, fetchApprovalKeys, getItem, journalHost: 'journal.example', user: 'alice', now, log: { warn() {} } });
}

describe('sensitive view, keys from the journal (no pinned keys)', () => {
  it('releases on a signed View tap over this card', async () => {
    const r = await view().check(tap(), record);
    expect(r).toEqual({ ok: true, keyId: vectors.key_id });
  });

  it('refuses a signature from a key the account does not have', async () => {
    const r = await view().check(tap({ privateKeyPem: otherKeyPem() }), record);
    expect(r.ok).toBe(false);
  });

  it('refuses a revoked key', async () => {
    const v = view({ fetchApprovalKeys: journalKeys([{ key_id: vectors.key_id, public_key: vectors.public_key, revoked_at: 5 }]) });
    expect((await v.check(tap(), record)).reason).toBe('no_keys');
  });

  it('refuses a tap signed for another secret, card, button or wording', async () => {
    const v = view();
    for (const o of [
      { subject: viewSubject({ box: 'box-a', secretId: 'sec-2' }) },
      { subject: viewSubject({ box: 'box-b', secretId: 'sec-1' }) },
      { num: 42 },
      { itemId: 'it_other' },
      { action: 'Approve' },
      { digest: promptDigest({ title: item.title, body: 'changed' }) },
    ]) {
      expect((await v.check(tap(o), record)).reason).toBe('mismatch');
    }
  });

  it('refuses the same statement twice', async () => {
    const v = view();
    const a = tap({ nonce: 'once' });
    expect((await v.check(a, record)).ok).toBe(true);
    expect((await v.check(a, record)).reason).toBe('nonce_reused');
  });

  it('refuses a stale tap', async () => {
    const v = createSensitiveView({ gate: { enabled: false }, fetchApprovalKeys: journalKeys(), getItem: async () => ({ status: 200, data: { item } }), journalHost: 'journal.example', user: 'alice', now: () => SIGNED_AT + 10 * 60_000, log: { warn() {} } });
    expect((await v.check(tap(), record)).reason).toBe('stale');
  });

  it('refuses no approval, a bad shape, or a card it cannot read', async () => {
    const v = view();
    expect((await v.check(undefined, record)).reason).toBe('bad_statement');
    expect((await v.check({ statement: 'x', signature: 'y', extra: 1 }, record)).reason).toBe('bad_statement');
    expect((await view({ getItem: async () => ({ status: 404, data: {} }) }).check(tap(), record)).reason).toBe('card_unreadable');
    expect((await v.check(tap(), { itemId: null, subject })).reason).toBe('no_card');
  });

  it('says whether a share must wait for a tap, and unknown when the journal cannot say', async () => {
    expect(await view().required()).toBe(true);
    expect(await view({ fetchApprovalKeys: journalKeys([]) }).required()).toBe(false);
    expect(await view({ fetchApprovalKeys: async () => ({ status: 0, data: null }) }).required()).toBe(null);
  });

  it('keeps only live keys from the journal list', () => {
    expect(liveKeysFrom({ enabled: false, keys: [] })).toBe(null);
    expect(liveKeysFrom({ enabled: true, keys: [{ key_id: 'a', public_key: 'p', revoked_at: null }, { key_id: 'b', public_key: 'q', revoked_at: 1 }] }))
      .toEqual({ keys: [{ key_id: 'a', public_key: 'p' }] });
  });
});

describe('sensitive view, whether a share waits for a tap', () => {
  it('waits when the journal lists a key, even if the pinned file has none or cannot be read', async () => {
    const gate = { enabled: true, keyCount: () => 0 };
    expect(await view({ gate }).required()).toBe(true);
  });
  it('waits when only the box pins a key, and is unknown only when neither can say', async () => {
    expect(await view({ gate: { enabled: true, keyCount: () => 1 }, fetchApprovalKeys: async () => ({ status: 0 }) }).required()).toBe(true);
    expect(await view({ gate: { enabled: true, keyCount: () => 0 }, fetchApprovalKeys: async () => ({ status: 0 }) }).required()).toBe(null);
  });
});

describe.skipIf(!UNIX)('sensitive view, keys pinned on the box', () => {
  it('checks against the pinned keys, never the journal list', async () => {
    const t = tempKeys(PINNED);
    try {
      const gate = createApprovalGate({ keysFile: t.keysFile, uid: t.uid, journalHost: 'journal.example', user: 'alice', now, log: { warn() {} } });
      let asked = 0;
      const v = view({ gate, fetchApprovalKeys: async () => { asked++; return { status: 200, data: { enabled: true, keys: [] } }; } });
      expect(await v.required()).toBe(true);
      expect((await v.check(tap(), record)).ok).toBe(true);
      expect((await v.check(tap({ privateKeyPem: otherKeyPem() }), record)).ok).toBe(false);
      // The pinned check never reads the journal's list (required() may).
      expect(asked).toBe(1);
    } finally {
      t.cleanup();
    }
  });
});
