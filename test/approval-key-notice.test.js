import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createApprovalKeyNotice,
  clipLabel,
  noticeBody,
  APPROVAL_KEY_SETUP_LABEL,
  NOTICE_TITLE,
  NOTICE_INTERVAL_MS,
} from '../lib/approval-key-notice.js';
import { reservedLabelIn } from '../lib/reserved-labels.js';

// A secret shared as a plain link because the account has no approval key
// files one notice, at most once a week per account on this box.

const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const T0 = Date.UTC(2026, 0, 5, 12);
const DAY = 24 * 60 * 60_000;

function setup({ create = async () => ({ status: 201, data: { item: { num: 7 } } }), account = 'alice' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'approval-key-notice-'));
  const file = path.join(dir, 'state.json');
  let t = T0;
  const client = { create: vi.fn(create) };
  const make = () => createApprovalKeyNotice({ client, file, account: () => account, now: () => t });
  return { client, file, make, notice: make(), advance: (ms) => { t += ms; }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('approval-key setup notice', () => {
  it('files one notice the first time a secret goes out as a plain link', async () => {
    const s = setup();
    expect(await s.notice.maybeFile({ convoId: 'c1', label: 'Demo key' })).toBe(true);
    expect(s.client.create).toHaveBeenCalledTimes(1);
    expect(s.client.create.mock.calls[0][0]).toEqual({
      kind: 'notice',
      title: NOTICE_TITLE,
      body: noticeBody('Demo key'),
      labels: [APPROVAL_KEY_SETUP_LABEL],
      convo_id: 'c1',
      private: true,
    });
    expect(s.client.create.mock.calls[0][1]).toEqual({ idemKey: 'approval-key-setup:alice:0' });
    expect(NOTICE_TITLE).toBe('A secret reached you as a browser link');
    expect(APPROVAL_KEY_SETUP_LABEL).toBe('approval-key-setup');
    expect(s.client.create.mock.calls[0][0]).not.toHaveProperty('actions');
    expect(JSON.parse(readFileSync(s.file, 'utf8'))).toEqual({ alice: T0 });
    s.cleanup();
  });

  it('skips within seven days, also after a restart', async () => {
    const s = setup();
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    s.advance(6 * DAY);
    expect(await s.notice.maybeFile({ convoId: 'c1', label: 'B' })).toBe(false);
    expect(await s.make().maybeFile({ convoId: 'c2', label: 'C' })).toBe(false);
    expect(s.client.create).toHaveBeenCalledTimes(1);
    s.cleanup();
  });

  it('files again once seven days have passed', async () => {
    const s = setup();
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    s.advance(NOTICE_INTERVAL_MS);
    expect(await s.make().maybeFile({ convoId: 'c1', label: 'B' })).toBe(true);
    expect(s.client.create).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(s.file, 'utf8'))).toEqual({ alice: T0 + NOTICE_INTERVAL_MS });
    s.cleanup();
  });

  it('keeps time per account', async () => {
    const s = setup();
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    const bob = createApprovalKeyNotice({ client: s.client, file: s.file, account: 'bob', now: () => T0 + DAY });
    expect(await bob.maybeFile({ convoId: 'c1', label: 'A' })).toBe(true);
    expect(JSON.parse(readFileSync(s.file, 'utf8'))).toEqual({ alice: T0, bob: T0 + DAY });
    s.cleanup();
  });

  it('records nothing when the journal does not take it, so the next share tries again', async () => {
    const s = setup({ create: async () => ({ status: 0, data: {} }) });
    expect(await s.notice.maybeFile({ convoId: 'c1', label: 'A' })).toBe(false);
    expect(await s.notice.maybeFile({ convoId: 'c1', label: 'A' })).toBe(false);
    expect(s.client.create).toHaveBeenCalledTimes(2);
    s.cleanup();
  });

  it('is private, so it never reaches anyone the mission is shared with', async () => {
    const s = setup();
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    expect(s.client.create.mock.calls[0][0].private).toBe(true);
    s.cleanup();
  });

  it('files nothing until the account name is known, then files once', async () => {
    let name = null;
    const s = setup();
    const n = createApprovalKeyNotice({ client: s.client, file: s.file, account: () => name, now: () => T0 });
    expect(await n.maybeFile({ convoId: 'c1', label: 'A' })).toBe(false);
    expect(s.client.create).not.toHaveBeenCalled();
    name = 'alice';
    expect(await n.maybeFile({ convoId: 'c1', label: 'A' })).toBe(true);
    expect(await n.maybeFile({ convoId: 'c1', label: 'A' })).toBe(false);
    expect(s.client.create).toHaveBeenCalledTimes(1);
    s.cleanup();
  });

  it('retries a lost response under the same idempotency key, and a new window gets a new key', async () => {
    let status = 0;
    const s = setup({ create: async () => ({ status, data: {} }) });
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    status = 200; // the journal had stored it: the retry is its replay
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    const keys = s.client.create.mock.calls.map((c) => c[1].idemKey);
    expect(keys).toEqual(['approval-key-setup:alice:0', 'approval-key-setup:alice:0']);
    s.advance(NOTICE_INTERVAL_MS);
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' });
    expect(s.client.create.mock.calls[2][1].idemKey).toBe(`approval-key-setup:alice:${T0}`);
    s.cleanup();
  });

  it('moves the key on when the journal replays a notice older than the interval', async () => {
    const s = setup();
    mkdirSync(s.file); // the earlier notice's time was never saved
    s.client.create
      .mockResolvedValueOnce({ status: 200, data: { item: { num: 3, created_at: T0 - 30 * DAY } } })
      .mockResolvedValueOnce({ status: 201, data: { item: { num: 9, created_at: T0 } } });
    const n = createApprovalKeyNotice({ client: s.client, file: s.file, account: 'alice', now: () => T0 });
    expect(await n.maybeFile({ convoId: 'c1', label: 'A' })).toBe(true);
    expect(s.client.create.mock.calls.map((c) => c[1].idemKey)).toEqual([
      'approval-key-setup:alice:0',
      `approval-key-setup:alice:${T0 - 30 * DAY}`,
    ]);
    expect(await n.maybeFile({ convoId: 'c1', label: 'B' })).toBe(false);
    expect(s.client.create).toHaveBeenCalledTimes(2);
    s.cleanup();
  });

  it('keys a replay retry from the same time the later notice was keyed from', async () => {
    // A journal that stores notices by key, with its clock a little ahead.
    const stored = new Map();
    let jt = T0 + 5000;
    const create = async (_body, { idemKey }) => {
      if (stored.has(idemKey)) return { status: 200, data: { item: stored.get(idemKey) } };
      const item = { num: stored.size + 1, created_at: jt };
      stored.set(idemKey, item);
      return { status: 201, data: { item } };
    };
    const s = setup({ create });
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' }); // notice 1
    s.advance(NOTICE_INTERVAL_MS + 60_000); jt += NOTICE_INTERVAL_MS + 60_000;
    await s.notice.maybeFile({ convoId: 'c1', label: 'A' }); // notice 2, in a new week
    expect(stored.size).toBe(2);
    // The state is lost (a new process, an unwritable file): the first try
    // replays notice 1, which is old, and the retry must replay notice 2.
    rmSync(s.file);
    s.advance(DAY); jt += DAY;
    expect(await s.make().maybeFile({ convoId: 'c1', label: 'A' })).toBe(true);
    expect(stored.size).toBe(2);
    s.cleanup();
  });

  it('a recent replay counts as the week\'s notice', async () => {
    const s = setup({ create: async () => ({ status: 200, data: { item: { num: 3, created_at: T0 - DAY } } }) });
    expect(await s.notice.maybeFile({ convoId: 'c1', label: 'A' })).toBe(true);
    expect(s.client.create).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(s.file, 'utf8'))).toEqual({ alice: T0 - DAY });
    s.cleanup();
  });

  it('does not call a multi-use link one-time', async () => {
    const s = setup();
    await s.notice.maybeFile({ convoId: 'c1', label: 'A', oneTime: false });
    const body = s.client.create.mock.calls[0][0].body;
    expect(body).toContain('as a plain browser link');
    expect(body).not.toContain('one-time');
    expect(noticeBody('A')).toContain('as a plain one-time link');
    s.cleanup();
  });

  it('holds the limit in memory when the state file cannot be written', async () => {
    const s = setup();
    mkdirSync(s.file); // a directory where the file should be: every write fails
    const n = createApprovalKeyNotice({ client: s.client, file: s.file, account: 'alice', now: () => T0 });
    expect(await n.maybeFile({ convoId: 'c1', label: 'A' })).toBe(true);
    expect(await n.maybeFile({ convoId: 'c1', label: 'B' })).toBe(false);
    expect(s.client.create).toHaveBeenCalledTimes(1);
    s.cleanup();
  });

  it('never rejects when filing throws', async () => {
    const s = setup({ create: async () => { throw new Error('journal down'); } });
    await expect(s.notice.maybeFile({ convoId: 'c1', label: 'A' })).resolves.toBe(false);
    s.cleanup();
  });

  it('uses a label agents cannot set themselves', () => {
    expect(reservedLabelIn([APPROVAL_KEY_SETUP_LABEL])).toBe(APPROVAL_KEY_SETUP_LABEL);
  });

  it('clips a long or multi-line label', () => {
    expect(clipLabel('a\n  b')).toBe('a b');
    const long = clipLabel('x'.repeat(200));
    expect(long).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
    expect(noticeBody('Demo key')).toContain('"Demo key"');
    expect(noticeBody('Demo key')).toContain('Settings ▸ Approval keys');
  });
});

// index.js cannot be imported in-process, so the wiring is pinned by source
// inspection like the other *-wiring tests.
describe('approval-key setup notice wiring', () => {
  const start = index.indexOf("if (url.pathname === '/share-sensitive')");
  const share = index.slice(start, index.indexOf('const sensitiveRevealMatch', start));

  it('files only when Face ID is on and the account has no key, after the share is stored', () => {
    const call = share.indexOf('approvalKeyNotice.maybeFile(');
    expect(call).toBeGreaterThan(share.indexOf('pendingSensitiveData.set('));
    expect(share.slice(call - 200, call)).toMatch(/needsApproval === false && convoId && process\.env\.MATRON_SENSITIVE_FACE_ID === '1'/);
  });

  it('the share does not wait on it, and a failure cannot fail the share', () => {
    expect(share).toMatch(/\n\s+approvalKeyNotice\.maybeFile\(\{ convoId, label, oneTime: record\.oneTime \}\)\.catch\(\(\) => \{\}\);/);
    expect(share).not.toMatch(/await approvalKeyNotice/);
  });

  it('keeps its state beside the other bridge state files', () => {
    expect(index).toMatch(/file: path\.join\(os\.homedir\(\), '\.matron-bridge-approval-key-notice\.json'\)/);
  });
});
