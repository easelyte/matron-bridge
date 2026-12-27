import { describe, it, expect } from 'vitest';
import { viewItemBody, createSensitiveView, viewSubject, liveKeysFrom, sweepViewCards, LOST_CARD_COMMENT, VIEW_ACTION, VIEW_LABEL } from '../lib/sensitive-view.js';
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

  it('drops any key that is not an enclave key', () => {
    const keys = [
      { key_id: 'a', public_key: 'p', revoked_at: null },
      { key_id: 'b', public_key: 'q', revoked_at: null, kind: 'enclave' },
      { key_id: 'c', public_key: 'r', revoked_at: null, kind: 'passkey', rp_id: 'chat.example', origin: 'https://chat.example' },
      { key_id: 'd', public_key: 's', revoked_at: null, kind: 'something-new' },
      { key_id: 'e', public_key: 't', revoked_at: null, kind: null },
    ];
    expect(liveKeysFrom({ enabled: true, keys })).toEqual({ keys: [{ key_id: 'a', public_key: 'p' }, { key_id: 'b', public_key: 'q' }] });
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

describe('closing View cards whose value the box no longer holds', () => {
  const T = 1_000_000_000;
  const card = (secret, { box = 'box-a', created = T - 600_000, id = `it_${secret}` } = {}) =>
    ({ id, state: 'open', created_at: created, labels: [VIEW_LABEL], subject: viewSubject({ box, secretId: secret }) });

  function run(pages, { live = [], boxName = 'box-a' } = {}) {
    const closed = [];
    const queries = [];
    let i = 0;
    return sweepViewCards({
      list: async (q) => { queries.push(q); return pages[i++] ?? { status: 200, data: { items: [] } }; },
      close: async (id, body) => { closed.push({ id, body }); return { status: 200, data: {} }; },
      boxName,
      isLive: (s) => live.includes(s),
      now: () => T,
      log: { warn() {} },
    }).then((r) => ({ r, closed, queries }));
  }

  it('closes this box\'s open cards whose value is gone, with a note', async () => {
    const { r, closed, queries } = await run([{ status: 200, data: { items: [card('lost'), card('kept')] } }], { live: ['kept'] });
    expect(r.closed).toBe(1);
    expect(closed).toEqual([{ id: 'it_lost', body: { resolution: 'cancelled', comment: LOST_CARD_COMMENT } }]);
    expect(queries[0]).toMatchObject({ label: VIEW_LABEL, state: 'open' });
  });

  it('leaves other boxes\' cards, fresh cards and cards with no View subject alone', async () => {
    const items = [
      card('other', { box: 'box-b' }),
      card('fresh', { created: T - 10_000 }),
      { id: 'it_plain', state: 'open', created_at: T - 600_000, labels: [VIEW_LABEL], subject: { op: 'something_else', box: 'box-a', secret: 'x' } },
    ];
    const { r, closed } = await run([{ status: 200, data: { items } }]);
    expect(r.closed).toBe(0);
    expect(closed).toEqual([]);
  });

  it('follows the next page', async () => {
    const { r } = await run([
      { status: 200, data: { items: [card('a')], next_cursor: 'c1' } },
      { status: 200, data: { items: [card('b')] } },
    ]);
    expect(r.closed).toBe(2);
  });

  it('does nothing before the box knows its name, or when the list fails', async () => {
    expect((await run([], { boxName: null })).r.skipped).toBe('no_identity');
    expect((await run([{ status: 0, data: null }])).r.skipped).toBe('list_failed');
  });
});

it('gives the owner a local expiry on the private view card', () => {
  expect(viewItemBody({ label: 'key', expiresAt: Date.UTC(2026, 11, 26, 23, 15), zone: 'Europe/Berlin' }))
    .toContain('Expires Dec 27, 2026, 12:15 AM Berlin.');
});
