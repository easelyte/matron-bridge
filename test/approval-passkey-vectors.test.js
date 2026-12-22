// Why a passkey approval must never reach a verifier that was not asked to
// check passkeys.
//
// A browser passkey signs other bytes than an app's key does, and its
// approval carries a third member (`webauthn`). A gate call that does not
// pass `passkey: true` (every caller but a tap on a tracker item), and the
// vendored verifier without `passkeys: true`, read an honest passkey tap as
// forged, exactly as a bridge that predates passkeys does, and three forged
// approvals shut the box's gate. The journal therefore never hands a
// passkey approval to a box that has not announced that it can check one.
// These tests pin the behaviour that rule rests on.
import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { createApprovalGate, FORGED_REASONS } from '../lib/approval-gate.js';
import { verifyApproval } from '../lib/vendor/approval-verify.mjs';
import { vectors, SIGNED_AT, PINNED, tempKeys, UNIX } from './approval-helpers.js';

const temps = [];
afterEach(() => { while (temps.length) temps.pop().cleanup(); });

const old = vectors.passkey.old_verifier;
const TAP = { type: 'item_tap', subject: { box: 'box-a' }, item_num: 7, action: 'Approve', reply_to: null };

function gate() {
  const t = tempKeys(PINNED);
  temps.push(t);
  const refusals = [];
  const g = createApprovalGate({
    keysFile: t.keysFile, uid: t.uid, noncesFile: path.join(t.dir, 'approval-nonces.json'),
    journalHost: 'journal.example', user: () => 'alice', now: () => SIGNED_AT + 1000, log: { warn() {}, log() {} },
  });
  g.onRefusal((reason) => refusals.push(reason));
  return { g, refusals };
}

describe('the shared passkey vectors', () => {
  it('are the journal\'s, with an assertion for each case a verifier must handle', () => {
    const a = vectors.passkey.assertions;
    for (const name of ['item_tap', 'item_tap_reply', 'cross_origin_false', 'counter_none', 'counter_regressed', 'backed_up_later',
      'wrong_challenge', 'user_not_present', 'user_not_verified', 'wrong_type', 'wrong_rp_id', 'wrong_origin', 'cross_origin_true',
      'top_origin_present', 'backup_eligible_changed']) expect(a[name], name).toBeTruthy();
    expect(old.note).toMatch(/^NEVER FORWARDED/);
  });

  it('every assertion is over the hash of its statement', () => {
    for (const [name, v] of Object.entries(vectors.passkey.assertions)) {
      if (name === 'wrong_challenge') continue;
      const clientData = JSON.parse(Buffer.from(v.webauthn.client_data_json, 'base64url').toString('utf8'));
      expect(clientData.challenge, name).toBe(crypto.createHash('sha256').update(v.statement, 'utf8').digest('base64url'));
    }
  });
});

describe.skipIf(!UNIX)('a passkey approval at a gate that predates passkeys', () => {
  it('is refused as bad_statement with its webauthn member, and counted as forged', () => {
    const { g, refusals } = gate();
    expect(Object.keys(old.approval).sort()).toEqual(['signature', 'statement', 'webauthn']);
    expect(g.check(old.approval, TAP)).toEqual({ ok: false, reason: old.expect_gate });
    expect(old.expect_gate).toBe('bad_statement');
    expect(FORGED_REASONS).toContain('bad_statement');
    expect(refusals).toEqual(['bad_statement']);
  });

  it('is refused as signature without it, and counted as forged', () => {
    const { g, refusals } = gate();
    const { statement, signature } = old.approval;
    expect(g.check({ statement, signature }, TAP)).toEqual({ ok: false, reason: old.expect_verifier });
    expect(old.expect_verifier).toBe('signature');
    expect(FORGED_REASONS).toContain('signature');
    expect(refusals).toEqual(['signature']);
  });

  it('three honest passkey taps would be three forged approvals', () => {
    const { g, refusals } = gate();
    for (const name of ['item_tap', 'cross_origin_false', 'counter_none']) {
      const v = vectors.passkey.assertions[name];
      g.check({ statement: v.statement, signature: v.signature, webauthn: v.webauthn }, TAP);
    }
    expect(refusals).toHaveLength(3);
    for (const r of refusals) expect(FORGED_REASONS).toContain(r);
  });

  it('the same tap with no approval at all is not forged: it is what the journal presents instead', () => {
    const { g, refusals } = gate();
    const r = g.check(null, TAP);
    expect(r).toEqual({ ok: false, reason: 'approval_required' });
    expect(FORGED_REASONS).not.toContain(r.reason);
    expect(refusals).toEqual(['approval_required']);
  });
});

describe('the vendored verifier', () => {
  it('lets the extra member through and then fails the signature', () => {
    const r = verifyApproval(old.approval, {
      keys: PINNED,
      expect: { journal: 'journal.example', user: 'alice', type: 'item_tap', subject: { box: 'box-a' }, item_num: 7, action: 'Approve', reply_to: null },
      now: SIGNED_AT + 1000, maxAgeMs: 60000,
    });
    expect(r).toEqual({ ok: false, reason: old.expect_verifier });
  });
});
