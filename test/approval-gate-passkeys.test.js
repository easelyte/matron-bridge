// A box that pins browser passkeys: the gate checks a passkey's tap against
// the pin, for a tap on a tracker item and for nothing else.
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { createApprovalGate, approvalKindsReport, FORGED_REASONS } from '../lib/approval-gate.js';
import { createTapVerifier, promptDigest } from '../lib/items-approval.js';
import { vectors, SIGNED_AT, PINNED, tempKeys, UNIX } from './approval-helpers.js';

const temps = [];
afterEach(() => { while (temps.length) temps.pop().cleanup(); });

const pk = vectors.passkey;
const pin = (key, extra = {}) => ({ key_id: key.key_id, public_key: key.public_key, name: 'laptop', rp_id: key.rp_id, origin: key.origin, allow: ['item_tap'], allow_synced: key.backup_eligible, ...extra });
const approvalOf = (a) => ({ statement: a.statement, signature: a.signature, webauthn: a.webauthn });
const expectOf = (a) => {
  const st = JSON.parse(a.statement);
  return st.type === 'item_tap'
    ? { type: 'item_tap', subject: st.subject, item_num: st.item.num, action: st.action, reply_to: st.item.reply_to }
    : { type: st.type, subject: st.subject };
};

function gateWith(keys) {
  const t = tempKeys(keys);
  temps.push(t);
  const refusals = [];
  const gate = createApprovalGate({
    keysFile: t.keysFile, uid: t.uid, noncesFile: path.join(t.dir, 'approval-nonces.json'),
    journalHost: 'journal.example', user: () => 'alice', now: () => SIGNED_AT + 1000, log: { warn() {}, log() {} },
  });
  gate.onRefusal((reason) => refusals.push(reason));
  return { gate, refusals, t };
}
const passkeyGate = (key = pk.keys.device_bound, extra) => gateWith({ keys: [], passkeys: [pin(key, extra)] });

// What a box answers for each shared vector. It stores no counter and no
// backup-eligible flag, so its answer is derived from the vector, not copied
// from the journal's `expect`.
function boxAnswer(name, a) {
  if (name === 'backup_eligible_changed') return 'synced_not_allowed';
  if (name === 'backup_eligible_cleared') return null;
  if (!a.expect.ok) return a.expect.detail === 'signature' ? 'signature' : 'webauthn';
  return JSON.parse(a.statement).type === 'item_tap' ? null : 'key_kind_not_allowed';
}

describe.skipIf(!UNIX)('a pinned passkey at the gate', () => {
  for (const [name, a] of Object.entries(pk.assertions)) {
    it(`shared vector ${name}`, () => {
      const { gate, refusals } = passkeyGate(pk.keys[a.key]);
      const want = boxAnswer(name, a);
      const r = gate.check(approvalOf(a), { ...expectOf(a), passkey: true });
      if (want === null) {
        expect(r).toMatchObject({ ok: true, keyId: pk.keys[a.key].key_id, kind: 'passkey' });
        expect(refusals).toEqual([]);
      } else {
        expect(r).toEqual({ ok: false, reason: want });
        expect(refusals).toEqual([want]);
      }
    });
  }

  it('counts an assertion no honest browser makes as forged, and a policy refusal not at all', () => {
    expect(FORGED_REASONS).toEqual(['signature', 'bad_statement', 'webauthn']);
    for (const reason of ['key_kind_not_allowed', 'synced_not_allowed', 'unknown_key', 'mismatch', 'stale', 'nonce_reused']) expect(FORGED_REASONS).not.toContain(reason);
  });

  it('spends the nonce: the same tap a second time is nonce_reused', () => {
    const { gate } = passkeyGate();
    const a = pk.assertions.item_tap;
    expect(gate.check(approvalOf(a), { ...expectOf(a), passkey: true }).ok).toBe(true);
    expect(gate.check(approvalOf(a), { ...expectOf(a), passkey: true })).toEqual({ ok: false, reason: 'nonce_reused' });
  });

  it('is for a tap on an item only: every caller that does not ask for passkeys refuses the approval as before', () => {
    const { gate, refusals } = passkeyGate();
    const a = pk.assertions.item_tap;
    expect(gate.check(approvalOf(a), expectOf(a))).toEqual({ ok: false, reason: 'bad_statement' });
    expect(gate.check(approvalOf(a), { ...expectOf(a), passkey: false })).toEqual({ ok: false, reason: 'bad_statement' });
    expect(gate.check(approvalOf(a), { ...expectOf(a), passkey: 'yes' })).toEqual({ ok: false, reason: 'bad_statement' });
    // Without its webauthn member the shape passes, and the passkey pin is
    // simply not looked at: the key is unknown.
    const { webauthn: _w, ...bare } = approvalOf(a);
    expect(gate.check(bare, expectOf(a))).toEqual({ ok: false, reason: 'unknown_key' });
    expect(refusals).toEqual(['bad_statement', 'bad_statement', 'bad_statement', 'unknown_key']);
  });

  it('never unlocks a box, clears a lockdown or approves a consent, whatever the pin allows', () => {
    const { gate } = passkeyGate(pk.keys.device_bound, { allow: ['item_tap', 'account', 'consent'] });
    const a = pk.assertions.attach_key;
    expect(gate.check(approvalOf(a), { ...expectOf(a), passkey: true })).toEqual({ ok: false, reason: 'key_kind_not_allowed' });
  });

  it('a passkey the file does not pin is unknown_key, and one pinned in "keys" is a failed signature', () => {
    const a = pk.assertions.item_tap;
    const unpinned = gateWith(PINNED.keys[0].key_id === pk.keys.device_bound.key_id ? { keys: [], passkeys: [] } : PINNED);
    expect(unpinned.gate.check(approvalOf(a), { ...expectOf(a), passkey: true })).toEqual({ ok: false, reason: 'unknown_key' });
    const wrongPlace = gateWith({ keys: [{ key_id: pk.keys.device_bound.key_id, public_key: pk.keys.device_bound.public_key, name: 'x' }], passkeys: [pin(pk.keys.device_bound)] });
    expect(wrongPlace.gate.check(approvalOf(a), { ...expectOf(a), passkey: true })).toEqual({ ok: false, reason: 'signature' });
  });

  it('an enclave key still verifies through the same call, and says its kind', () => {
    const { gate } = gateWith({ ...PINNED, passkeys: [] });
    const v = vectors.statements.item_tap;
    const st = JSON.parse(v.statement);
    const r = gate.check({ statement: v.statement, signature: v.signature }, { type: 'item_tap', subject: st.subject, item_num: st.item.num, action: st.action, reply_to: st.item.reply_to, passkey: true });
    expect(r).toMatchObject({ ok: true, kind: 'enclave' });
  });

  it('a pin without rp_id or origin is not a pin: an honest tap is unknown_key, never counted as forged, and the box does not announce passkeys', () => {
    const a = pk.assertions.item_tap;
    for (const extra of [{ rp_id: undefined }, { origin: '' }, { rp_id: 5 }, { public_key: undefined }, { origin: 'https://chat.example/' }, { origin: 'https://chat.example/app' }, { origin: 'chat.example' }, { origin: 'https://chat.example:443' }]) {
      const { gate, refusals } = passkeyGate(pk.keys.device_bound, extra);
      expect(gate.check(approvalOf(a), { ...expectOf(a), passkey: true })).toEqual({ ok: false, reason: 'unknown_key' });
      expect(refusals.filter((r) => FORGED_REASONS.includes(r))).toEqual([]);
      expect(gate.passkeyCount()).toBe(0);
      expect(approvalKindsReport(gate)).toEqual({});
    }
  });

  it('says at start how many passkey entries it ignored', () => {
    const t = tempKeys({ keys: [], passkeys: [pin(pk.keys.device_bound), pin(pk.keys.device_bound, { origin: 'https://chat.example/app' }), null] });
    temps.push(t);
    const warnings = [];
    const gate = createApprovalGate({ keysFile: t.keysFile, uid: t.uid, journalHost: 'journal.example', user: 'alice', log: { warn: (m) => warnings.push(m), log() {} } });
    expect(gate.passkeyCount()).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/2 passkey entries .* ignored/);
  });

  it('refuses a keys file whose "passkeys" is not an array', () => {
    const t = tempKeys({ keys: [], passkeys: {} });
    temps.push(t);
    expect(() => createApprovalGate({ keysFile: t.keysFile, uid: t.uid, journalHost: 'journal.example', user: 'alice', log: { warn() {}, log() {} } })).toThrow(/"passkeys" must be an array/);
  });
});

describe.skipIf(!UNIX)('what the bridge tells the journal it can check', () => {
  it('says "passkey" only while the keys file pins one', () => {
    expect(approvalKindsReport(passkeyGate().gate)).toEqual({ approval_kinds: ['enclave', 'passkey'] });
    expect(approvalKindsReport(gateWith(PINNED).gate)).toEqual({});
    expect(approvalKindsReport(gateWith({ ...PINNED, passkeys: [] }).gate)).toEqual({});
    expect(approvalKindsReport(gateWith({ ...PINNED, passkeys: [null, 'x'] }).gate)).toEqual({});
  });

  it('says nothing with the gate off, with no gate, or when the gate throws', () => {
    expect(approvalKindsReport(createApprovalGate({}))).toEqual({});
    expect(approvalKindsReport(null)).toEqual({});
    expect(approvalKindsReport({ enabled: true, passkeyCount() { throw new Error('x'); } })).toEqual({});
  });

  it('stops saying it once the file can no longer be used', () => {
    const { gate, t } = passkeyGate();
    expect(gate.passkeyCount()).toBe(1);
    temps.push({ cleanup() {} });
    t.cleanup();
    expect(gate.passkeyCount()).toBe(0);
    expect(approvalKindsReport(gate)).toEqual({});
  });
});

describe.skipIf(!UNIX)('a passkey tap on an item, checked by the tap verifier', () => {
  const a = pk.assertions.item_tap;
  const st = JSON.parse(a.statement);
  // The item whose words hash to the vector's prompt_digest is not known
  // here, so the thread is built to match by digest instead.
  const thread = (title, body) => ({ item: { id: st.item.id, num: st.item.num, title, body, subject: st.subject }, comments: [{ id: 'cm_tap', action: st.action, reply_to: null, approval: approvalOf(a) }] });

  it('labels a verified passkey tap with its kind, and a tap whose question changed as a mismatch', async () => {
    const words = vectors.prompt_digest_example.input;
    expect(promptDigest({ title: words.title, body: words.body })).toBe(st.prompt_digest);
    const { gate, refusals } = passkeyGate();
    const verifier = createTapVerifier({ gate, getItem: async () => ({ status: 404 }) });
    const data = thread(words.title, words.body);
    expect(await verifier.forThread(data, data.comments[0])).toEqual({ ok: true, keyId: st.key_id, kind: 'passkey' });
    // A label check spends nothing: the same tap reads the same again.
    expect(await verifier.forThread(data, data.comments[0])).toEqual({ ok: true, keyId: st.key_id, kind: 'passkey' });
    expect(refusals).toEqual([]);
    const changed = thread('Other words', 'entirely');
    expect(await verifier.forThread(changed, changed.comments[0])).toEqual({ ok: false, reason: 'mismatch' });
  });
});
