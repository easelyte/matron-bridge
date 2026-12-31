import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createJournalPublisher, FLUSH_TIMEOUT_MS } from '../lib/journal-publisher.js';
import { createQueuedReleaseRetry, RELEASE_RETRY_MS } from '../lib/queued-release-retry.js';

// A socket whose send-confirmation is caller-controlled: send() records the
// frame + its callback but does NOT auto-confirm unless `autoConfirm` is set.
// Lets a test hold frames in the outbound queue (hasQueuedIdem / flush timeout)
// and then release them (onSendCapacity / flush drain).
class ManualSocket extends EventEmitter {
  static instances = [];
  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.sent = [];
    this.pending = [];
    this.autoConfirm = false;
    ManualSocket.instances.push(this);
    queueMicrotask(() => this.emit('open'));
  }
  send(data, callback) {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    if (this.autoConfirm) { callback?.(); return; }
    this.pending.push({ frame, callback });
  }
  confirmAll() {
    const batch = this.pending.splice(0);
    for (const { callback } of batch) callback?.();
  }
  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
  terminate() { this.close(); }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise(r => setTimeout(r, 1));
  }
}

function makePublisher(extra = {}) {
  ManualSocket.instances.length = 0;
  const publisher = createJournalPublisher({
    url: 'ws://journal.test/ws',
    token: 't',
    log: { warn() {} },
    backoffBaseMs: 1,
    backoffCapMs: 1,
    keepaliveIntervalMs: 0,
    WebSocketImpl: ManualSocket,
    ...extra,
  });
  return publisher;
}

async function connected() {
  await waitFor(() => ManualSocket.instances[0]?.sent.some(f => f.op === 'hello'));
  ManualSocket.instances[0].emit('message', JSON.stringify({ op: 'hello_ok' }));
  return ManualSocket.instances[0];
}

describe('journal-publisher — queued-release durability hooks', () => {
  it('publishPromptReply threads a deterministic idem_key onto the enqueued frame', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    publisher.publishPromptReply('convo-1', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send' }, { idemKey: 'qr\0pr_1\0send' });
    await waitFor(() => sock.sent.some(f => f.type === 'prompt_reply'));
    const frame = sock.sent.find(f => f.type === 'prompt_reply');
    expect(frame.idem_key).toBe('qr\0pr_1\0send');
  });

  it('publishPromptReply without options keeps a random idem_key (backward compatible)', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    publisher.publishPromptReply('convo-1', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send' });
    await waitFor(() => sock.sent.some(f => f.type === 'prompt_reply'));
    const frame = sock.sent.find(f => f.type === 'prompt_reply');
    expect(typeof frame.idem_key).toBe('string');
    expect(frame.idem_key).not.toBe('qr\0pr_1\0send');
  });

  it('hasQueuedIdem reports a frame still sitting in the outbound queue, false once confirmed', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    publisher.publishPromptReply('convo-1', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send' }, { idemKey: 'qr\0pr_1\0send' });
    await waitFor(() => sock.sent.some(f => f.type === 'prompt_reply'));
    expect(publisher.hasQueuedIdem('qr\0pr_1\0send')).toBe(true);
    expect(publisher.hasQueuedIdem('qr\0other\0send')).toBe(false);
    sock.confirmAll();
    await waitFor(() => publisher.hasQueuedIdem('qr\0pr_1\0send') === false);
    expect(publisher.hasQueuedIdem('qr\0pr_1\0send')).toBe(false);
  });

  it('onSendCapacity fires when pump confirms a send and the queue has headroom (send-completion trigger)', async () => {
    const onSendCapacity = vi.fn();
    const publisher = makePublisher({ onSendCapacity });
    const sock = await connected();
    publisher.publishPromptReply('convo-1', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send' }, { idemKey: 'qr\0pr_1\0send' });
    await waitFor(() => sock.sent.some(f => f.type === 'prompt_reply'));
    expect(onSendCapacity).not.toHaveBeenCalled(); // not yet confirmed
    sock.confirmAll();
    await waitFor(() => onSendCapacity.mock.calls.length > 0);
    expect(onSendCapacity).toHaveBeenCalled();
  });

  it('flush() resolves drained:true once the queue drains', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    publisher.publishPromptReply('convo-1', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send' }, { idemKey: 'qr\0pr_1\0send' });
    await waitFor(() => sock.sent.some(f => f.type === 'prompt_reply'));
    const flushed = publisher.flush({ timeoutMs: 500 });
    sock.confirmAll();
    await expect(flushed).resolves.toEqual({ drained: true });
  });

  it('flush() resolves drained:false on a dead socket within the timeout (does not hang)', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    publisher.publishPromptReply('convo-1', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send' }, { idemKey: 'qr\0pr_1\0send' });
    await waitFor(() => sock.sent.some(f => f.type === 'prompt_reply'));
    // never confirm -> the frame stays queued
    await expect(publisher.flush({ timeoutMs: 30 })).resolves.toEqual({ drained: false });
  });

  it('flush() on an empty queue resolves drained:true immediately', async () => {
    const publisher = makePublisher();
    await connected();
    await expect(publisher.flush({ timeoutMs: 5 })).resolves.toEqual({ drained: true });
  });

  // Direct room-op sends (box_status at gracefulShutdown is the one that
  // matters) bypass the queue, so flush() must wait for the socket to
  // confirm them too — otherwise process.exit(0) races the write on an idle
  // box whose durable queue is already empty.
  it('flush() waits for an unconfirmed sendRoomOp write before resolving drained:true', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    expect(publisher.sendRoomOp({ op: 'box_status', disk: { free_bytes: 1 } })).toBe(true);
    expect(sock.pending.some(p => p.frame.op === 'box_status')).toBe(true);
    let settled = false;
    const flushed = publisher.flush({ timeoutMs: 500 }).then((r) => { settled = true; return r; });
    await new Promise(r => setTimeout(r, 20));
    expect(settled).toBe(false); // still on its way to the socket
    sock.confirmAll();
    await expect(flushed).resolves.toEqual({ drained: true });
  });

  it('flush() resolves drained:false when a sendRoomOp write is never confirmed (bounded)', async () => {
    const publisher = makePublisher();
    await connected();
    expect(publisher.sendRoomOp({ op: 'box_status', disk: { free_bytes: 1 } })).toBe(true);
    await expect(publisher.flush({ timeoutMs: 30 })).resolves.toEqual({ drained: false });
  });

  it('flush() does not wait on a sendRoomOp write the socket reported as failed', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    expect(publisher.sendRoomOp({ op: 'box_status', disk: { free_bytes: 1 } })).toBe(true);
    const flushed = publisher.flush({ timeoutMs: 500 });
    for (const { callback } of sock.pending.splice(0)) callback?.(new Error('EPIPE'));
    // A failed direct write is lost (room ops are never retried); flush must
    // still settle promptly and honestly rather than wait out the timeout.
    await expect(flushed).resolves.toEqual({ drained: false });
  });

  it('flush() settles drained:false promptly when the socket dies with a sendRoomOp write unconfirmed', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    expect(publisher.sendRoomOp({ op: 'box_status', disk: { free_bytes: 1 } })).toBe(true);
    const flushed = publisher.flush({ timeoutMs: 500 });
    const started = Date.now();
    sock.close(); // markDown writes the in-flight room op off
    await expect(flushed).resolves.toEqual({ drained: false });
    expect(Date.now() - started).toBeLessThan(200);
    // A late error callback from the dead socket must not poison a later flush.
    for (const { callback } of sock.pending.splice(0)) callback?.(new Error('ECONNRESET'));
    await expect(publisher.flush({ timeoutMs: 5 })).resolves.toEqual({ drained: true });
  });

  it('flush() after a synchronously-confirmed sendRoomOp resolves drained:true immediately', async () => {
    const publisher = makePublisher();
    const sock = await connected();
    sock.autoConfirm = true;
    expect(publisher.sendRoomOp({ op: 'box_status', disk: { free_bytes: 1 } })).toBe(true);
    await expect(publisher.flush({ timeoutMs: 5 })).resolves.toEqual({ drained: true });
  });

  it('exports a sane FLUSH_TIMEOUT_MS default', () => {
    expect(FLUSH_TIMEOUT_MS).toBe(2000);
  });
});

// The retry driver on the real publisher, wired as index.js wires it: every
// confirmed send offers the pending releases again.
describe('queued-release retry on a live socket', () => {
  function setup({ queueLimit } = {}) {
    const records = [];
    const clock = { now: 1_000_000 };
    let retry;
    const publisher = makePublisher({
      onSendCapacity: () => retry.republishPendingReleases(),
      onReconnect: () => retry.republishPendingReleases({ reconnected: true }),
      ...(queueLimit ? { queueLimit } : {}),
    });
    retry = createQueuedReleaseRetry({
      releaseOutbox: {
        put: (key, rec) => { records.push({ key, ...rec }); return true; },
        list: () => records,
        pendingCount: () => records.filter(r => r.status === 'pending').length,
      },
      journalPublisher: publisher,
      now: () => clock.now,
    });
    const release = () => retry.emitRelease('convo-1', { promptId: 'pr_1', action: 'send', releasedIds: ['it_1'] });
    return { publisher, retry, records, clock, release };
  }
  const releases = (sock) => sock.sent.filter(f => f.payload?.kind === 'queued_release');
  // Confirms every send a moment after it was made, as a real socket does.
  async function confirmFor(sock, turns) {
    for (let i = 0; i < turns; i++) {
      sock.confirmAll();
      await new Promise(r => setImmediate(r));
    }
  }

  it('sends a release once while its echo is on the way, however many sends complete', async () => {
    const { publisher, release } = setup();
    const sock = await connected();
    release();
    await confirmFor(sock, 20);
    publisher.publishText('convo-1', { body: 'other traffic' });
    await confirmFor(sock, 20);
    expect(releases(sock)).toHaveLength(1);
  });

  it('sends a release again when no echo has come for the retry time, once', async () => {
    const { publisher, clock, release } = setup();
    const sock = await connected();
    release();
    await confirmFor(sock, 5);
    clock.now += RELEASE_RETRY_MS;
    publisher.publishText('convo-1', { body: 'other traffic' });
    await confirmFor(sock, 20);
    expect(releases(sock)).toHaveLength(2);
    expect(new Set(releases(sock).map(f => f.idem_key)).size).toBe(1);
  });

  it('sends a release again at the next chance when the full queue dropped it', async () => {
    const { publisher, release } = setup({ queueLimit: 1 });
    const sock = await connected();
    sock.readyState = WebSocket.CONNECTING; // nothing leaves the queue
    release();
    publisher.publishText('convo-1', { body: 'pushes the release out' });
    expect(publisher.hasQueuedIdem('qr\0pr_1\0it_1\0send')).toBe(false);
    sock.readyState = WebSocket.OPEN;
    publisher.publishText('convo-1', { body: 'other traffic' });
    await confirmFor(sock, 20);
    expect(releases(sock)).toHaveLength(1);
  });

  it('counts the wait from when the frame left the queue, not from when it was queued', async () => {
    const { clock, release } = setup();
    const sock = await connected();
    release();
    clock.now += RELEASE_RETRY_MS * 2; // the socket is slow to take it
    await confirmFor(sock, 20);
    expect(releases(sock)).toHaveLength(1);
  });

  it('sends a release made while disconnected once when the connection comes up', async () => {
    const { release } = setup();
    release();
    const sock = await connected();
    await confirmFor(sock, 20);
    expect(releases(sock)).toHaveLength(1);
  });

  it('sends a release again on a new connection without waiting', async () => {
    const { retry, release } = setup();
    const sock = await connected();
    release();
    await confirmFor(sock, 5);
    retry.republishPendingReleases({ reconnected: true });
    await confirmFor(sock, 20);
    expect(releases(sock)).toHaveLength(2);
  });
});
