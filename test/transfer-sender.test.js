import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import crypto from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync, utimesSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { createTransferSender, TRANSFER_CHUNK_BYTES } from '../lib/transfer-sender.js';
import { createPublishRedactor } from '../lib/redact.js';
import { execFileSync } from 'node:child_process';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const silent = { log() {}, warn() {}, error() {} };

// 16 bytes in chunks of 4: four chunks, so a resume can skip the first two.
function fixture({ content = 'aaaabbbbccccdddd' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'transfer-sender-'));
  const absPath = path.join(dir, 'notes.txt');
  writeFileSync(absPath, content);
  const st = statSync(absPath);
  const stateFile = path.join(dir, 'transfers.json');
  return { dir, absPath, size: st.size, mtimeMs: st.mtimeMs, stateFile, bytes: Buffer.from(content) };
}

function fakeClient({ received = [], chunkBytes = 4, chunks = 4 } = {}) {
  return {
    create: vi.fn(async () => ({ ok: true, status: 201, body: { transfer_id: 'tr-1', chunk_bytes: chunkBytes, chunks } })),
    status: vi.fn(async () => ({ ok: true, status: 200, body: { id: 'tr-1', phase: 'open', consent: 'awaiting_user', upload: 'uploading', chunk_bytes: chunkBytes, chunks, received } })),
    putChunk: vi.fn(async (id, n) => ({ ok: true, status: 200, body: { n } })),
    complete: vi.fn(async () => ({ ok: true, status: 200, body: { id: 'tr-1', phase: 'open', upload: 'uploaded' } })),
    cancel: vi.fn(async () => ({ ok: true, status: 200, body: { phase: 'cancelled' } })),
  };
}

const cleanScan = vi.fn(async () => ({ verdict: 'clean', findings: [] }));
const readState = (f) => JSON.parse(readFileSync(f, 'utf-8'));

function startArgs(fx, extra = {}) {
  return { sessionKey: '!s1', roomId: 'room-1', fromConvoId: 'convo-own', absPath: fx.absPath, name: 'notes.txt', size: fx.size, mtimeMs: fx.mtimeMs, contentType: 'text/plain', caption: 'build log for the bug', ...extra };
}

describe('transfer sender', () => {
  it('refuses to create a transfer when a resumed caption cannot be checked', async () => {
    const fx = fixture();
    const client = fakeClient();
    const notify = vi.fn();
    const job = startArgs(fx, { transferId: null });
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { demo: job } }));
    const sender = createTransferSender({
      client, notify, stateFile: fx.stateFile, log: silent,
      redact: () => { throw new Error('redactor failed'); },
    });
    await sender.resumeAll();
    expect(client.create).not.toHaveBeenCalled();
    expect(notify.mock.calls[0][0].text).toMatch(/^Nothing sent/);
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('checks legacy names and captions before creating a resumed transfer', async () => {
    const fx = fixture();
    const client = fakeClient();
    const note = ['password', 'queuedBeforeUpgrade'].join('=');
    const job = startArgs(fx, { name: note + '.txt', caption: note, transferId: null });
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { demo: job } }));
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    await sender.resumeAll();
    const wire = client.create.mock.calls[0][0];
    expect(wire.name).toContain('[REDACTED');
    expect(wire.reason).toContain('[REDACTED');
    expect(JSON.stringify(client.create.mock.calls)).not.toContain(note);
    expect(readState(fx.stateFile).jobs.demo.absPath).toBe(fx.absPath);
  });

  it('uses 32 MiB chunks by default', () => {
    expect(TRANSFER_CHUNK_BYTES).toBe(33554432);
  });

  it('start returns a job id before any upload starts', async () => {
    const fx = fixture();
    const client = fakeClient();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    const r = sender.start(startArgs(fx));
    expect(typeof r.jobId).toBe('string');
    expect(client.create).not.toHaveBeenCalled();
    expect(client.putChunk).not.toHaveBeenCalled();
    await sender.idle();
    expect(client.create).toHaveBeenCalledTimes(1);
  });
  it('rejects a new job before persisting or uploading when metadata checking fails', async () => {
    const fx = fixture();
    const client = fakeClient();
    const sender = createTransferSender({ client, stateFile: fx.stateFile, log: silent,
      redact: () => { throw new Error('fixture policy failure'); } });
    expect(() => sender.start(startArgs(fx))).toThrow('Nothing sent: secret redaction is unavailable.');
    await sender.idle();
    expect(sender.active()).toBe(0);
    expect(existsSync(fx.stateFile)).toBe(false);
    expect(client.create).not.toHaveBeenCalled();
  });

  it('hashes, scans, creates with the caption as the reason, uploads every chunk and completes', async () => {
    const fx = fixture();
    const client = fakeClient();
    const scan = vi.fn(async () => ({ verdict: 'flagged', findings: [{ kind: 'aws_access_key', line: 3, value: 'never sent' }] }));
    const sender = createTransferSender({ client, scan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(scan).toHaveBeenCalledWith(fx.absPath);
    expect(client.create).toHaveBeenCalledWith({
      room_id: 'room-1', from_convo_id: 'convo-own', name: 'notes.txt', size: 16, sha256: sha(fx.bytes),
      content_type: 'text/plain', reason: 'build log for the bug',
      scan: { verdict: 'flagged', findings: [{ kind: 'aws_access_key', line: 3 }] },
    });
    expect(client.putChunk.mock.calls.map((c) => c[1])).toEqual([0, 1, 2, 3]);
    const [id, n, body, chunkSha] = client.putChunk.mock.calls[2];
    expect(id).toBe('tr-1');
    expect(n).toBe(2);
    expect(Buffer.from(body).toString()).toBe('cccc');
    expect(chunkSha).toBe(sha('cccc'));
    // The size lets the client wait long enough for the journal's hash.
    expect(client.complete).toHaveBeenCalledWith('tr-1', { size: 16 });
    // Still in state until the journal says how it ended.
    const st = readState(fx.stateFile);
    expect(Object.values(st.jobs)[0]).toMatchObject({ transferId: 'tr-1', sha256: sha(fx.bytes), roomId: 'room-1', fromConvoId: 'convo-own', uploaded: true });
  });

  it("persists the asking turn's causes and sends them on create; none, none sent", async () => {
    const fx = fixture();
    const client = fakeClient();
    const causes = [{ kind: 'item_tap', ref: 'item:7@2026-01-01T00:00:00.000Z', at: 5 }];
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    sender.start(startArgs(fx, { causes }));
    await sender.idle();
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ causes }));
    expect(Object.values(readState(fx.stateFile).jobs)[0].causes).toEqual(causes);

    const fx2 = fixture();
    const client2 = fakeClient();
    const sender2 = createTransferSender({ client: client2, scan: cleanScan, stateFile: fx2.stateFile, log: silent, chunkBytes: 4 });
    sender2.start(startArgs(fx2));
    await sender2.idle();
    expect(client2.create.mock.calls[0][0]).not.toHaveProperty('causes');
  });

  it('a job resumed before its create sends the causes it persisted', async () => {
    const fx = fixture();
    const causes = [{ kind: 'routine', ref: 'routine:daily-sweep@2026-01-01T08:00:00.000Z', at: 9 }];
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { 'job-1': {
      transferId: null, absPath: fx.absPath, size: fx.size, mtimeMs: fx.mtimeMs, sha256: null,
      roomId: 'room-1', fromConvoId: 'convo-own', sessionKey: '!s1', name: 'notes.txt', contentType: 'text/plain', caption: 'why', causes,
    } } }));
    const client = fakeClient();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    await sender.resumeAll();
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ from_convo_id: 'convo-own', causes }));
  });

  it('after a restart uploads only the chunks the journal does not have', async () => {
    const fx = fixture();
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { 'job-1': {
      transferId: 'tr-1', absPath: fx.absPath, size: fx.size, mtimeMs: fx.mtimeMs, sha256: sha(fx.bytes),
      roomId: 'room-1', fromConvoId: 'convo-own', sessionKey: '!s1', name: 'notes.txt', contentType: 'text/plain', chunkBytes: 4,
    } } }));
    const client = fakeClient({ received: [0, 1] });
    const scan = vi.fn(cleanScan);
    const sender = createTransferSender({ client, scan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    await sender.resumeAll();
    expect(client.create).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(client.status).toHaveBeenCalledWith('tr-1');
    expect(client.putChunk.mock.calls.map((c) => [c[1], Buffer.from(c[2]).toString()])).toEqual([[2, 'cccc'], [3, 'dddd']]);
    expect(client.complete).toHaveBeenCalledWith('tr-1', expect.anything());
  });

  it('a file whose mtime changed since start is cancelled and the session told', async () => {
    const fx = fixture();
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { 'job-1': {
      transferId: 'tr-1', absPath: fx.absPath, size: fx.size, mtimeMs: fx.mtimeMs - 60_000, sha256: sha(fx.bytes),
      roomId: 'room-1', fromConvoId: 'convo-own', sessionKey: '!s1', name: 'notes.txt', chunkBytes: 4,
    } } }));
    const client = fakeClient();
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    await sender.resumeAll();
    expect(client.putChunk).not.toHaveBeenCalled();
    expect(client.cancel).toHaveBeenCalledWith('tr-1');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: '!s1', roomId: 'room-1', text: expect.stringMatching(/^\[transfer of "notes\.txt" cancelled: .*changed/) }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('a file changed during hashing never reaches create', async () => {
    const fx = fixture();
    const client = fakeClient();
    const scan = vi.fn(async (p) => { const t = new Date(Date.now() + 120_000); utimesSync(p, t, t); return { verdict: 'clean', findings: [] }; });
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.create).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/cancelled/) }));
  });

  it('retries a failed chunk with 2/8/30 s backoff', async () => {
    const fx = fixture({ content: 'aaaa' });
    const client = fakeClient({ chunks: 1 });
    let calls = 0;
    client.putChunk = vi.fn(async () => (++calls < 4 ? { ok: false, status: 0, body: { error: 'journal unreachable' } } : { ok: true, status: 200, body: {} }));
    const sleep = vi.fn(async () => {});
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, sleep, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.putChunk).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 8000, 30000]);
    expect(client.complete).toHaveBeenCalled();
  });

  it('keeps the job for the next resume when the journal stays unreachable', async () => {
    const fx = fixture({ content: 'aaaa' });
    const client = fakeClient({ chunks: 1 });
    client.putChunk = vi.fn(async () => ({ ok: false, status: 0, body: { error: 'journal unreachable' } }));
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, sleep: async () => {}, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.complete).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ transferId: 'tr-1' });
  });

  it('a refused create is reported and dropped', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.create = vi.fn(async () => ({ ok: false, status: 413, body: { error: 'quota_exceeded' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: '[transfer of "notes.txt" failed: quota_exceeded]' }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('too many transfers awaiting the user: a clear "not started" line', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.create = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'too_many_awaiting' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx, { name: 'a"b]c.txt' }));
    await sender.idle();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      text: `[transfer of "a'b)c.txt" not started: too many files are already waiting for the user's approval; wait for those to be answered]`,
    }));
    expect(client.putChunk).not.toHaveBeenCalled();
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('no other session in the room: a clear "not started" line', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.create = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'no_recipients' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: '[transfer of "notes.txt" not started: no other session is in this room]' }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('more than one other session in the room: a clear "not started" line', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.create = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'multiple_recipients' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx, { name: 'x' }));
    await sender.idle();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      text: '[transfer of "x" not started: this room has more than one other session; files go to one session at a time]',
    }));
    expect(client.putChunk).not.toHaveBeenCalled();
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  const createdSender = (fx, body, extra = {}) => {
    const client = fakeClient();
    client.create = vi.fn(async () => ({ ok: true, status: 201, body: { transfer_id: 'tr-1', chunk_bytes: 4, chunks: 4, ...body } }));
    const notify = vi.fn();
    const onCreated = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, onCreated, chunkBytes: 4, ...extra });
    return { client, notify, onCreated, sender };
  };

  it('the session hears of the approval card only once the transfer and card exist', async () => {
    const fx = fixture();
    const client = fakeClient();
    let releaseCreate;
    client.create = vi.fn(() => new Promise((resolve) => {
      releaseCreate = () => resolve({ ok: true, status: 201, body: { transfer_id: 'tr-1', chunk_bytes: 4, chunks: 4, item_id: 'it_1' } });
    }));
    const notify = vi.fn();
    const onCreated = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, onCreated, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await vi.waitFor(() => expect(client.create).toHaveBeenCalledTimes(1));
    // The create is still in flight: nothing about a card yet.
    expect(onCreated).not.toHaveBeenCalled();
    releaseCreate();
    await sender.idle();
    expect(notify).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey: '!s1', roomId: 'room-1', text: expect.stringMatching(/^\[transfer of "notes\.txt" waiting for approval: the user has an approval card/),
    }));
  });

  it('item_id null alone: the card is reported as unconfirmed, never as not filed', async () => {
    // The journal answers null both while it holds the card for the
    // Coordinator and when filing failed; a bare null cannot tell them apart.
    const fx = fixture();
    const { onCreated, sender } = createdSender(fx, { item_id: null });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(onCreated).toHaveBeenCalledTimes(1);
    const text = onCreated.mock.calls[0][0].text;
    expect(text).toMatch(/did not confirm its approval card/);
    expect(text).toMatch(/held for the Coordinator/);
    expect(text).not.toMatch(/could not be filed/);
    expect(text).not.toMatch(/user has an approval card/);
  });

  it('card held: the notice says the card goes to the user after the Coordinator\'s hold', async () => {
    const fx = fixture();
    const { onCreated, sender } = createdSender(fx, { item_id: null, card: 'held' });
    sender.start(startArgs(fx));
    await sender.idle();
    const text = onCreated.mock.calls[0][0].text;
    expect(text).toMatch(/held its approval card for a few minutes so the Coordinator could answer it first/);
    expect(text).not.toMatch(/could not be filed|did not confirm/);
  });

  it('card failed: only a journal that says so gets "could not be filed"', async () => {
    const fx = fixture();
    const { onCreated, sender } = createdSender(fx, { item_id: null, card: 'failed' });
    sender.start(startArgs(fx));
    await sender.idle();
    const text = onCreated.mock.calls[0][0].text;
    expect(text).toMatch(/the journal says its approval card could not be filed/);
  });

  it('a "nocard" notice an older bridge saved is replayed as unconfirmed, not as not filed', async () => {
    const fx = fixture();
    const onCreated = vi.fn();
    // The state an older bridge left: created, the notice still owed.
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { j1: {
      transferId: 'tr-1', absPath: fx.absPath, size: fx.size, mtimeMs: fx.mtimeMs, sha256: sha(fx.bytes), roomId: 'room-1', fromConvoId: 'convo-own',
      sessionKey: '!s1', name: 'notes.txt', chunkBytes: 4, noticeKind: 'nocard', startedAt: 1, lastProgressAt: 1, stalls: 0,
    } } }));
    const resumed = createTransferSender({ client: fakeClient(), scan: cleanScan, stateFile: fx.stateFile, log: silent, onCreated, chunkBytes: 4 });
    await resumed.resumeAll();
    await resumed.idle();
    expect(onCreated).toHaveBeenCalledTimes(1);
    const text = onCreated.mock.calls[0][0].text;
    expect(text).toMatch(/did not confirm its approval card/);
    expect(text).not.toMatch(/could not be filed/);
  });

  it('a journal blip during the create (the card call): no notice until a create answers, then no false "not filed"', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fx = fixture();
      const client = fakeClient();
      // First go: the journal is unreachable mid-create. Second go (the
      // relaunch): it is back, created the transfer, and answers a bare null.
      client.create = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 0, body: null })
        .mockResolvedValueOnce({ ok: true, status: 201, body: { transfer_id: 'tr-1', chunk_bytes: 4, chunks: 4, item_id: null } });
      const notify = vi.fn();
      const onCreated = vi.fn();
      const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, onCreated, chunkBytes: 4 });
      sender.start(startArgs(fx));
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(1);
      // The blip: nothing said about a card, nothing ended.
      expect(onCreated).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(2);
      expect(onCreated).toHaveBeenCalledTimes(1);
      const text = onCreated.mock.calls[0][0].text;
      expect(text).toMatch(/did not confirm its approval card/);
      expect(text).not.toMatch(/could not be filed/);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('item_id absent (an older journal): softer wording, no claim that a card exists', async () => {
    const fx = fixture();
    const { onCreated, sender } = createdSender(fx, {});
    sender.start(startArgs(fx));
    await sender.idle();
    expect(onCreated).toHaveBeenCalledTimes(1);
    const text = onCreated.mock.calls[0][0].text;
    expect(text).toMatch(/filed an approval request/);
    expect(text).not.toMatch(/has an approval card/);
    expect(text).not.toMatch(/could not be filed/);
  });

  it('a notice lost to a crash or a failed tell is replayed on resume, then never again', async () => {
    const fx = fixture();
    const first = createdSender(fx, { item_id: 'it_1' }, {});
    first.onCreated.mockImplementation(() => { throw new Error('delivery failed'); });
    first.sender.start(startArgs(fx));
    await first.sender.idle();
    expect(first.onCreated).toHaveBeenCalledTimes(1);
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ transferId: 'tr-1' });
    expect(Object.values(readState(fx.stateFile).jobs)[0].createdNoticed).toBeFalsy();

    // A restart: a new sender reads the state file and replays the notice.
    const second = createdSender(fx, { item_id: 'it_1' }, {});
    await second.sender.resumeAll();
    expect(second.client.create).not.toHaveBeenCalled();
    expect(second.onCreated).toHaveBeenCalledTimes(1);
    expect(second.onCreated.mock.calls[0][0].text).toMatch(/user has an approval card/);
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ createdNoticed: true });

    // And not a third time.
    const third = createdSender(fx, { item_id: 'it_1' }, {});
    await third.sender.resumeAll();
    expect(third.onCreated).not.toHaveBeenCalled();
  });

  it('a notifier that answers false (no room binding yet) leaves the notice owed', async () => {
    const fx = fixture();
    const first = createdSender(fx, { item_id: 'it_1' });
    first.onCreated.mockReturnValue(false);
    first.sender.start(startArgs(fx));
    await first.sender.idle();
    expect(Object.values(readState(fx.stateFile).jobs)[0].createdNoticed).toBeFalsy();
  });

  it('a job saved by a bridge from before the notice existed is not given a notice on resume', async () => {
    const fx = fixture();
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { old: { transferId: 'tr-1', absPath: fx.absPath, size: fx.size, mtimeMs: fx.mtimeMs, sha256: 'x', roomId: 'room-1', fromConvoId: 'c', sessionKey: '!s1', name: 'notes.txt', startedAt: Date.now(), lastProgressAt: Date.now(), stalls: 0, uploaded: true } } }));
    const { onCreated, sender } = createdSender(fx, {});
    await sender.resumeAll();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('a refused create never claims an approval card', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.create = vi.fn(async () => ({ ok: false, status: 413, body: { error: 'quota_exceeded' } }));
    const notify = vi.fn();
    const onCreated = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, onCreated, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(onCreated).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].text).not.toMatch(/approval card/);
  });

  it('a non-transient refusal of the status read after create tells the session why, and drops the job', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.status = vi.fn(async () => ({ ok: false, status: 403, body: { error: 'forbidden' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.putChunk).not.toHaveBeenCalled();
    const texts = notify.mock.calls.map((c) => c[0].text);
    expect(texts).toContainEqual(expect.stringMatching(/^\[transfer of "notes\.txt" (failed|stopped): .*forbidden/));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('a 404 on the status read after create says the outcome is unknown rather than failed', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.status = vi.fn(async () => ({ ok: false, status: 404, body: { error: 'not_found' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    const texts = notify.mock.calls.map((c) => c[0].text);
    expect(texts).toContainEqual(expect.stringMatching(/^\[transfer of "notes\.txt" stopped: .*not_found.*unknown/));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('a resumed, already uploaded job whose status read is refused tells the session', async () => {
    const fx = fixture();
    const client = fakeClient();
    const notify = vi.fn();
    const first = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    first.start(startArgs(fx));
    await first.idle();
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ uploaded: true });
    notify.mockClear();
    client.status = vi.fn(async () => ({ ok: false, status: 404, body: { error: 'not_found' } }));
    const second = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    await second.resumeAll();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].text).toMatch(/^\[transfer of "notes\.txt" stopped: .*not_found/);
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('a declined outcome is told once, however many times the journal says so', async () => {
    const fx = fixture();
    const client = fakeClient();
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    client.status = vi.fn(async () => ({ ok: true, status: 200, body: { id: 'tr-1', phase: 'declined' } }));
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: 'not needed' });
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: 'not needed' });
    await sender.resumeAll();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('409 hashing on complete waits about 30 s, checks status and completes again; not a failure', async () => {
    const fx = fixture();
    const client = fakeClient();
    let completes = 0;
    client.complete = vi.fn(async () => (++completes === 1
      ? { ok: false, status: 409, body: { error: 'conflict', detail: 'hashing' } }
      : { ok: true, status: 200, body: { id: 'tr-1', phase: 'open', upload: 'uploaded' } }));
    const sleep = vi.fn(async () => {});
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, sleep, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(sleep).toHaveBeenCalledWith(30_000);
    // Once before the upload, once after the wait.
    expect(client.status).toHaveBeenCalledTimes(2);
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ uploaded: true, stalls: 0 });
  });

  it('409 hashing, then the status shows it uploaded: done without another complete', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.complete = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'hashing' } }));
    const open = client.status;
    let statuses = 0;
    client.status = vi.fn(async (id) => (++statuses === 1 ? open(id)
      : { ok: true, status: 200, body: { id: 'tr-1', phase: 'open', upload: 'uploaded', received: [0, 1, 2, 3] } }));
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, sleep: async () => {}, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ uploaded: true, stalls: 0 });
  });

  it('a refused status while waiting out hashing tells the session, as every unreadable status does', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.complete = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'hashing' } }));
    const open = client.status;
    let statuses = 0;
    client.status = vi.fn(async (id) => (++statuses === 1 ? open(id) : { ok: false, status: 404, body: { error: 'not_found' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, sleep: async () => {}, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].text).toMatch(/^\[transfer of "notes\.txt" stopped: not_found; .*outcome is unknown/);
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('a 403 on the status read while waiting out hashing says why, without claiming the outcome is unknown', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.complete = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'hashing' } }));
    const open = client.status;
    let statuses = 0;
    client.status = vi.fn(async (id) => (++statuses === 1 ? open(id) : { ok: false, status: 403, body: { error: 'forbidden' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, sleep: async () => {}, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].text).toBe('[transfer of "notes.txt" stopped: forbidden]');
  });

  it('a complete still hashing after every wait is tried again later, never cancelled', async () => {
    const fx = fixture();
    const client = fakeClient();
    client.complete = vi.fn(async () => ({ ok: false, status: 409, body: { error: 'conflict', detail: 'hashing' } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, sleep: async () => {}, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.complete.mock.calls.length).toBeGreaterThan(2);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    // Kept, with a relaunch scheduled.
    expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ transferId: 'tr-1', stalls: 1 });
    expect(Object.values(readState(fx.stateFile).jobs)[0].uploaded).toBeUndefined();
  });

  it('a file rewritten between the hash and the re-hash (same size and mtime) is cancelled as changed', async () => {
    const fx = fixture();
    // A whole-second mtime, so putting it back is exact.
    const T = 1_700_000_000;
    utimesSync(fx.absPath, T, T);
    fx.mtimeMs = T * 1000;
    const client = fakeClient();
    const notify = vi.fn();
    let hashes = 0;
    const hashFile = vi.fn(async (p) => {
      const digest = crypto.createHash('sha256').update(readFileSync(p)).digest('hex');
      if (++hashes === 1) {
        // Same length, mtime put back: only the bytes give it away.
        writeFileSync(p, 'zzzzbbbbccccdddd');
        utimesSync(p, T, T);
      }
      return digest;
    });
    const sender = createTransferSender({ client, scan: cleanScan, hashFile, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(hashFile).toHaveBeenCalledTimes(2);
    expect(cleanScan).toHaveBeenCalledWith(fx.absPath);
    expect(client.create).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/^\[transfer of "notes\.txt" cancelled: .*changed/) }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('hashes again after the scan; an unchanged file goes on with that digest', async () => {
    const fx = fixture();
    const client = fakeClient();
    const order = [];
    const hashFile = vi.fn(async (p) => { order.push('hash'); return crypto.createHash('sha256').update(readFileSync(p)).digest('hex'); });
    const scan = vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); order.push('scan'); return { verdict: 'clean', findings: [] }; });
    const sender = createTransferSender({ client, scan, hashFile, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(order).toEqual(['hash', 'scan', 'hash']);
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ sha256: sha(fx.bytes) }));
  });

  it('a scan that throws is not_scanned, and the error code is logged', async () => {
    const fx = fixture();
    const client = fakeClient();
    const log = { log() {}, warn: vi.fn(), error() {} };
    const scan = vi.fn(async () => { throw Object.assign(new Error('secret-looking text AKIA'), { code: 'EIO' }); });
    const sender = createTransferSender({ client, scan, stateFile: fx.stateFile, log, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ scan: { verdict: 'not_scanned', findings: [] } }));
    const warned = log.warn.mock.calls.map((c) => c[0]).join('\n');
    expect(warned).toMatch(/EIO/);
    expect(warned).not.toMatch(/AKIA/);
  });

  it('onFrame declined drops the job and tells the sending session', async () => {
    const fx = fixture();
    const client = fakeClient();
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: 'not needed' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: '!s1', roomId: 'room-1', text: '[transfer of "notes.txt" declined: not needed]' }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('escapes " and ] in the name inside the room line, the same way the receiver does', async () => {
    const fx = fixture();
    const client = fakeClient();
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx, { name: 'a"b]c.txt' }));
    await sender.idle();
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: 'not needed' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: `[transfer of "a'b)c.txt" declined: not needed]` }));
  });

  it('onFrame delivered drops the job quietly; unknown transfers are ignored', async () => {
    const fx = fixture();
    const client = fakeClient();
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    sender.onFrame({ kind: 'transfer', event: 'failed', transfer_id: 'tr-other', reason: 'sha256_mismatch' });
    expect(Object.keys(readState(fx.stateFile).jobs)).toHaveLength(1);
    sender.onFrame({ kind: 'transfer', event: 'delivered', transfer_id: 'tr-1' });
    expect(notify).not.toHaveBeenCalled();
    expect(readState(fx.stateFile).jobs).toEqual({});
    expect(sender.active()).toBe(0);
  });

  it('a decline mid-upload stops the chunk loop', async () => {
    const fx = fixture();
    const client = fakeClient();
    let sender;
    client.putChunk = vi.fn(async (id, n) => {
      if (n === 1) sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1' });
      return { ok: true, status: 200, body: {} };
    });
    sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify: () => {}, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.putChunk).toHaveBeenCalledTimes(2);
    expect(client.complete).not.toHaveBeenCalled();
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  it('resumeAll drops an uploaded job the journal has since ended, telling the session', async () => {
    const fx = fixture();
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { 'job-1': {
      transferId: 'tr-1', absPath: fx.absPath, size: fx.size, mtimeMs: fx.mtimeMs, sha256: sha(fx.bytes),
      roomId: 'room-1', fromConvoId: 'convo-own', sessionKey: '!s1', name: 'notes.txt', uploaded: true,
    } } }));
    const client = fakeClient();
    client.status = vi.fn(async () => ({ ok: true, status: 200, body: { id: 'tr-1', phase: 'expired', upload: 'uploaded', received: [] } }));
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    await sender.resumeAll();
    expect(client.putChunk).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/^\[transfer of "notes\.txt" expired/) }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  // POSIX file modes; Windows has none.
  it.skipIf(process.platform === 'win32')('writes its state file with mode 0600', async () => {
    const fx = fixture();
    const sender = createTransferSender({ client: fakeClient(), scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(statSync(fx.stateFile).mode & 0o777).toBe(0o600);
  });

  it('starts empty from a missing or corrupt state file', () => {
    const fx = fixture();
    writeFileSync(fx.stateFile, '{not json');
    const sender = createTransferSender({ client: fakeClient(), scan: cleanScan, stateFile: fx.stateFile, log: silent });
    expect(sender.active()).toBe(0);
    expect(existsSync(fx.stateFile)).toBe(true);
  });

  it('sends a short last chunk at its real length', async () => {
    const fx = fixture({ content: 'aaaabbbbcc' });
    const client = fakeClient({ chunks: 3 });
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.putChunk).toHaveBeenCalledTimes(3);
    const last = client.putChunk.mock.calls[2];
    expect(last[1]).toBe(2);
    expect(last[2].length).toBe(2);
    expect(Buffer.from(last[2]).toString()).toBe('cc');
    expect(last[3]).toBe(sha('cc'));
  });

  it('a journal on another chunk size is a failed create: cancelled and reported', async () => {
    const fx = fixture();
    const client = fakeClient({ chunkBytes: 8, chunks: 2 });
    const notify = vi.fn();
    const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, chunkBytes: 4 });
    sender.start(startArgs(fx));
    await sender.idle();
    expect(client.putChunk).not.toHaveBeenCalled();
    expect(client.cancel).toHaveBeenCalledWith('tr-1');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/^\[transfer of "notes\.txt" failed: .*chunk/) }));
    expect(readState(fx.stateFile).jobs).toEqual({});
  });

  describe('stalls', () => {
    afterEach(() => { vi.useRealTimers(); });
    const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    it('relaunches after a transient stop, backing off 1 min then 5 min', async () => {
      fakeTimers();
      const fx = fixture({ content: 'aaaa' });
      const client = fakeClient({ chunks: 1 });
      let fails = 2;
      client.create = vi.fn(async () => (fails-- > 0 ? { ok: false, status: 503, body: { error: 'HTTP 503' } } : { ok: true, status: 201, body: { transfer_id: 'tr-1', chunk_bytes: 4, chunks: 1 } }));
      const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
      sender.start(startArgs(fx));
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59_000);
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      await sender.idle();
      expect(client.create).toHaveBeenCalledTimes(3);
      expect(client.complete).toHaveBeenCalledWith('tr-1', expect.anything());
      expect(Object.values(readState(fx.stateFile).jobs)[0]).toMatchObject({ uploaded: true, stalls: 0 });
    });

    it('gives up after 20 stops in a row: cancels on the journal and tells the session', async () => {
      fakeTimers();
      const fx = fixture({ content: 'aaaa' });
      const client = fakeClient({ chunks: 1 });
      client.putChunk = vi.fn(async () => ({ ok: false, status: 0, body: { error: 'journal unreachable' } }));
      const notify = vi.fn();
      const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, sleep: async () => {}, chunkBytes: 4 });
      sender.start(startArgs(fx));
      await sender.idle();
      for (let i = 0; i < 19; i++) {
        expect(notify).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        await sender.idle();
      }
      expect(client.cancel).toHaveBeenCalledWith('tr-1');
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: '[transfer of "notes.txt" stopped: the journal could not be reached]' }));
      expect(readState(fx.stateFile).jobs).toEqual({});
    });

    it('gives up after 24 h with no progress', async () => {
      fakeTimers();
      const fx = fixture({ content: 'aaaa' });
      let clock = 1_000_000;
      const client = fakeClient({ chunks: 1 });
      client.putChunk = vi.fn(async () => ({ ok: false, status: 502, body: { error: 'HTTP 502' } }));
      const notify = vi.fn();
      const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, notify, now: () => clock, sleep: async () => {}, chunkBytes: 4 });
      sender.start(startArgs(fx));
      await sender.idle();
      expect(notify).not.toHaveBeenCalled();
      clock += 24 * 60 * 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      await sender.idle();
      expect(client.cancel).toHaveBeenCalledWith('tr-1');
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/stopped: the journal could not be reached/) }));
    });

    it('a throw is retried later; once the file is gone it is cancel-and-report', async () => {
      fakeTimers();
      const fx = fixture({ content: 'aaaa' });
      const client = fakeClient({ chunks: 1 });
      const ok = client.status;
      let calls = 0;
      client.status = vi.fn(async (id) => {
        calls++;
        if (calls === 1) throw new Error('boom');
        return ok(id);
      });
      const sender = createTransferSender({ client, scan: cleanScan, stateFile: fx.stateFile, log: silent, chunkBytes: 4 });
      sender.start(startArgs(fx));
      await sender.idle();
      expect(client.putChunk).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      await sender.idle();
      expect(client.complete).toHaveBeenCalledWith('tr-1', expect.anything());

      const fx2 = fixture({ content: 'aaaa' });
      const client2 = fakeClient({ chunks: 1 });
      client2.status = vi.fn(async () => { unlinkSync(fx2.absPath); throw new Error('ENOENT'); });
      const notify = vi.fn();
      const sender2 = createTransferSender({ client: client2, scan: cleanScan, stateFile: fx2.stateFile, log: silent, notify, chunkBytes: 4 });
      sender2.start(startArgs(fx2));
      await sender2.idle();
      expect(client2.cancel).toHaveBeenCalledWith('tr-1');
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/^\[transfer of "notes\.txt" cancelled/) }));
      expect(readState(fx2.stateFile).jobs).toEqual({});
    });
  });

  it('uploads at most 2 jobs at once; the third starts when a slot frees', async () => {
    const fxs = [fixture(), fixture(), fixture()];
    const dir = mkdtempSync(path.join(tmpdir(), 'transfer-sender-'));
    const stateFile = path.join(dir, 'transfers.json');
    const gates = [];
    let n = 0;
    const client = fakeClient();
    client.create = vi.fn(() => new Promise((resolve) => {
      const id = `tr-${++n}`;
      gates.push(() => resolve({ ok: true, status: 201, body: { transfer_id: id, chunk_bytes: 4, chunks: 4 } }));
    }));
    const sender = createTransferSender({ client, scan: cleanScan, stateFile, log: silent, chunkBytes: 4 });
    for (const fx of fxs) sender.start(startArgs(fx));
    const until = async (cond) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); };
    await until(() => client.create.mock.calls.length >= 2);
    await new Promise((r) => setTimeout(r, 50));
    expect(client.create).toHaveBeenCalledTimes(2);
    expect(Object.keys(readState(stateFile).jobs)).toHaveLength(3);
    gates[0]();
    await until(() => client.create.mock.calls.length >= 3);
    expect(client.create).toHaveBeenCalledTimes(3);
    gates[1]();
    gates[2]();
    await sender.idle();
    expect(client.complete).toHaveBeenCalledTimes(3);
  });
});

describe('saved transfer metadata is checked again at egress', () => {
  const value = 'fixture-only-value';
  const secret = `password=${value}`;
  const broken = () => { throw new Error(`unsafe diagnostic ${value}`); };
  function saved({ uploaded = false, fields = {} } = {}) {
    const fx = fixture();
    const job = { ...startArgs(fx, { name: `${secret}.txt`, caption: secret }),
      transferId: uploaded ? 'tr-1' : null, uploaded, sha256: sha(fx.bytes),
      noticeKind: uploaded ? 'card' : undefined, startedAt: Date.now(), lastProgressAt: Date.now(), stalls: 0, ...fields };
    writeFileSync(fx.stateFile, JSON.stringify({ jobs: { legacy: job } }));
    return fx;
  }
  it('keeps previously scrubbed transfers resumable in a fresh process', async () => {
    const fx = fixture();
    const firstClient = fakeClient();
    const first = createTransferSender({ client: firstClient, stateFile: fx.stateFile, scan: cleanScan, chunkBytes: 4, log: silent });
    const caption = `Session: the fix is done and all tests pass\n${secret}`;
    const { jobId } = first.start(startArgs(fx, { name: `${secret}.txt`, caption }));
    await first.idle();
    const before = readState(fx.stateFile).jobs[jobId];
    expect(before.caption).toContain('[REDACTED:');
    expect(before.caption).toContain('Session: the fix is done and all tests pass');
    for (let restart = 0; restart < 2; restart++) {
      const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { readFileSync } from 'node:fs';
        import { createTransferSender } from './lib/transfer-sender.js';
        import { createOutboundRedactor } from './lib/outbound-redaction.js';
        const { stateFile } = JSON.parse(readFileSync(0, 'utf8'));
        let statuses = 0;
        let cancelled = false;
        const sender = createTransferSender({ stateFile, redact: createOutboundRedactor({ env: {} }),
          client: {
            status: async () => { statuses++; return { ok: true, body: { phase: 'open' } }; },
            cancel: async () => { cancelled = true; return { ok: true }; },
          },
        });
        await sender.resumeAll();
        await sender.idle();
        process.stdout.write(JSON.stringify({ statuses, cancelled }));
      `], { input: JSON.stringify({ stateFile: fx.stateFile }), encoding: 'utf8' });
      expect(JSON.parse(result)).toEqual({ statuses: 1, cancelled: false });
      expect(readState(fx.stateFile).jobs[jobId]).toEqual(before);
    }
  });
  it('detects a new policy masking pre-existing marker-shaped text beside real masking', async () => {
    const fx = fixture();
    const existingMarker = '[REDACTED:fixture:12345678]';
    const first = createTransferSender({ client: fakeClient(), stateFile: fx.stateFile, scan: cleanScan, chunkBytes: 4, log: silent });
    first.start(startArgs(fx, { caption: `${secret}\nRaw ${existingMarker}` }));
    await first.idle();
    const client = fakeClient();
    const policy = createPublishRedactor({ env: {}, throwOnOversize: true, configPath: '/fixture-policy',
      readFileSyncFn: () => 'patterns:\n  - name: fixture\n    regex: "\\\\[REDACTED:fixture:12345678\\\\]"\n',
    });
    expect(policy(existingMarker)).not.toBe(existingMarker);
    const next = createTransferSender({ client, stateFile: fx.stateFile, log: silent, redact: policy });
    await next.resumeAll();
    expect(client.cancel).toHaveBeenCalledWith('tr-1');
  });
  it.each(['policy', 'metadata'])('still stops a checked transfer after its %s changes', async (changed) => {
    const fx = fixture();
    const first = createTransferSender({ client: fakeClient(), stateFile: fx.stateFile, scan: cleanScan, chunkBytes: 4, log: silent });
    const { jobId } = first.start(startArgs(fx, { name: `${secret}.txt`, caption: 'Fixture caption' }));
    await first.idle();
    if (changed === 'metadata') {
      const state = readState(fx.stateFile);
      state.jobs[jobId].caption = secret;
      writeFileSync(fx.stateFile, JSON.stringify(state));
    }
    const policy = createPublishRedactor({ env: {}, throwOnOversize: true });
    const client = fakeClient();
    const next = createTransferSender({ client, stateFile: fx.stateFile, log: silent,
      redact: changed === 'policy' ? (text) => policy(text).replace('Fixture caption', '[REDACTED:fixture]') : policy });
    await next.resumeAll();
    expect(client.cancel).toHaveBeenCalledWith('tr-1');
    expect(readState(fx.stateFile).jobs[jobId]).toBeUndefined();
  });
  it('does not trust marker-shaped metadata in an older job without a saved check', async () => {
    const fx = saved({ uploaded: true, fields: { name: 'notes.txt', caption: 'password=[REDACTED:fixture-only-value]' } });
    const client = fakeClient();
    const next = createTransferSender({ client, stateFile: fx.stateFile, log: silent });
    await next.resumeAll();
    expect(client.cancel).toHaveBeenCalledWith('tr-1');
  });
  it.each([false, true])('scrubs persisted names and captions before resume and notices (uploaded=%s)', async (uploaded) => {
    const fx = saved({ uploaded });
    const client = fakeClient();
    const notify = vi.fn();
    const onCreated = vi.fn();
    const sender = createTransferSender({ client, stateFile: fx.stateFile, notify, onCreated, log: silent, chunkBytes: 4 });
    await sender.resumeAll();
    await sender.idle();
    const sent = [client.create.mock.calls, notify.mock.calls, onCreated.mock.calls];
    expect(JSON.stringify(sent)).not.toContain(value);
    if (!uploaded) {
      expect(JSON.stringify(sent)).toContain('[REDACTED:');
      expect(notify.mock.calls.some(([n]) => /masked before sending/.test(n.text))).toBe(true);
      expect(onCreated.mock.calls[0][0].text).toContain('waiting for approval');
      expect(client.create).toHaveBeenCalledOnce();
      expect(client.create.mock.calls[0][0].reason).toContain('[REDACTED:');
    } else {
      expect(client.cancel).toHaveBeenCalledWith('tr-1');
      expect(client.status).toHaveBeenCalledWith('tr-1');
      expect(onCreated).not.toHaveBeenCalled();
      expect(notify.mock.calls.at(-1)[0].text).toContain('old transfer is closed');
    }
    // A second resume in this process does not re-mask the saved markers or
    // send the masking notification repeatedly.
    const count = notify.mock.calls.length;
    await sender.resumeAll();
    expect(notify).toHaveBeenCalledTimes(count);
  });
  it.each([false, true])('only cancels existing transfers on redaction failure (uploaded=%s)', async (uploaded) => {
    const fx = saved({ uploaded });
    const client = fakeClient();
    const notify = vi.fn();
    const onCreated = vi.fn();
    const sender = createTransferSender({ client, stateFile: fx.stateFile, notify, onCreated, redact: broken, log: silent });
    await sender.resumeAll();
    for (const [name, method] of Object.entries(client)) if (!['cancel', 'status'].includes(name)) expect(method).not.toHaveBeenCalled();
    expect(client.status).toHaveBeenCalledTimes(uploaded ? 1 : 0);
    expect(client.cancel).toHaveBeenCalledTimes(uploaded ? 1 : 0);
    expect(onCreated).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(uploaded ? 2 : 1);
    expect(notify.mock.calls[0][0]).toMatchObject({ name: 'file', text: expect.stringContaining('secret redaction is unavailable') });
    expect(JSON.stringify(notify.mock.calls)).not.toContain(value);
    expect(readState(fx.stateFile).jobs).toEqual({});
  });
  it.each([false, true])('checks a saved job when an outcome frame arrives before resume (failure=%s)', (fail) => {
    const fx = saved({ uploaded: true });
    const notify = vi.fn();
    const sender = createTransferSender({ client: fakeClient(), stateFile: fx.stateFile, notify, log: silent, ...(fail ? { redact: broken } : {}) });
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: secret });
    expect(JSON.stringify(notify.mock.calls)).not.toContain(value);
    expect(notify.mock.calls.at(-1)[0].text).toContain('declined');
  });

  it('keeps a failed cancellation durable and retries without uploading', async () => {
    const fx = saved({ uploaded: true });
    const client = fakeClient();
    client.cancel.mockResolvedValue({ ok: false, status: 503 });
    const sender = createTransferSender({ client, stateFile: fx.stateFile, log: silent, redact: broken });
    await sender.resumeAll();
    expect(readState(fx.stateFile).jobs.legacy.redactionBlocked).toBe(true);
    expect(JSON.stringify(readState(fx.stateFile))).not.toContain(value);
    // A fresh process loads the pending cancellation, even with a working
    // policy. It must not resume upload or replay the old approval card.
    const nextClient = fakeClient();
    const next = createTransferSender({ client: nextClient, stateFile: fx.stateFile, log: silent });
    await next.resumeAll();
    expect(nextClient.cancel).toHaveBeenCalledWith('tr-1');
    expect(nextClient.status).toHaveBeenCalledWith('tr-1');
    expect(nextClient.putChunk).not.toHaveBeenCalled();
    expect(readState(fx.stateFile).jobs).toEqual({});
    client.cancel.mockResolvedValue({ ok: true });
    await sender.resumeAll();
  });

  it('scrubs before capping a remote outcome reason', () => {
    const fx = saved({ uploaded: true, fields: { name: 'notes.txt', caption: null } });
    const notify = vi.fn();
    const sender = createTransferSender({ client: fakeClient(), stateFile: fx.stateFile, notify, log: silent });
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: `password=${'x'.repeat(300)}\n${'details '.repeat(100)}` });
    const text = notify.mock.calls.at(-1)[0].text;
    expect(text).not.toContain('x'.repeat(10));
    expect(text).toContain('masked before sending');
    expect(text.length).toBeLessThan(300);
  });

  it.each([400, 403, 409])('does not loop after a permanent cancellation refusal (%s)', async (code) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fx = saved({ uploaded: true });
      const client = fakeClient();
      client.cancel.mockResolvedValue({ ok: false, status: code });
      const notify = vi.fn();
      const sender = createTransferSender({ client, stateFile: fx.stateFile, notify, log: silent, redact: broken });
      await sender.resumeAll();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(client.cancel).toHaveBeenCalledOnce();
      expect(client.putChunk).not.toHaveBeenCalled();
      expect(readState(fx.stateFile).jobs.legacy.redactionBlocked).toBe(true);
      expect(notify.mock.calls.at(-1)[0].text).toContain('journal refused cancellation');
      // A reconnect checks the eventual result without sending the file.
      client.status.mockResolvedValue({ ok: true, body: { phase: 'expired' } });
      await sender.resumeAll();
      expect(client.cancel).toHaveBeenCalledOnce();
      expect(readState(fx.stateFile).jobs).toEqual({});
      expect(notify.mock.calls.at(-1)[0].text).toContain('Transfer expired');
    } finally { vi.useRealTimers(); }
  });

  it.each(['declined', 'failed', 'expired', 'cancelled', 'delivered'])('settles a saved terminal transfer before cancelling (%s)', async (phase) => {
    const fx = saved({ uploaded: true });
    const client = fakeClient();
    client.status.mockResolvedValue({ ok: true, body: { phase } });
    const notify = vi.fn();
    const sender = createTransferSender({ client, stateFile: fx.stateFile, notify, log: silent, redact: broken });
    await sender.resumeAll();
    expect(client.cancel).not.toHaveBeenCalled();
    expect(readState(fx.stateFile).jobs).toEqual({});
    expect(notify.mock.calls.at(-1)[0].text).toContain(`Transfer ${phase}`);
    expect(JSON.stringify(notify.mock.calls)).not.toContain(value);
  });

  it('keeps the known outcome when the reason exceeds the policy limit', () => {
    const fx = saved({ uploaded: true, fields: { name: 'notes.txt', caption: null } });
    const notify = vi.fn();
    const sender = createTransferSender({ client: fakeClient(), stateFile: fx.stateFile, notify, log: silent, redact: (text) => { if (text.length > 300) throw new Error(); return text; } });
    sender.onFrame({ kind: 'transfer', event: 'declined', transfer_id: 'tr-1', reason: 'x'.repeat(400) });
    expect(notify.mock.calls.at(-1)[0].text).toContain('Transfer declined;');
    expect(notify.mock.calls.at(-1)[0].text).not.toContain('Nothing sent');
  });
});
