import { EventEmitter } from 'node:events';
import { mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createJournalPublisher } from '../lib/journal-publisher.js';
import { createToolStreamPump } from '../lib/tool-stream-pump.js';

const MIB = 1024 * 1024;

// A socket shaped like `ws`: send() always accepts, and what it has accepted
// but not written shows up in bufferedAmount. `drain` decides what happens to
// a frame: 'never' keeps every byte (a link that stopped moving without
// closing), 'now' writes it at once.
class BacklogSocket extends EventEmitter {
  static instances = [];
  static drain = 'never';

  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.bufferedAmount = 0;
    this.frames = [];
    this.pending = [];
    this.drain = BacklogSocket.drain;
    BacklogSocket.instances.push(this);
    queueMicrotask(() => this.emit('open'));
  }

  send(data, callback) {
    const frame = JSON.parse(data);
    if (frame.op === 'hello') {
      queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({ op: 'hello_ok' }))));
      return;
    }
    this.frames.push(frame);
    if (this.drain === 'now') { callback?.(); return; }
    this.bufferedAmount += Buffer.byteLength(data);
    this.pending.push({ bytes: Buffer.byteLength(data), callback });
  }

  // Write out the oldest `count` accepted frames.
  release(count = this.pending.length) {
    for (const p of this.pending.splice(0, count)) {
      this.bufferedAmount -= p.bytes;
      p.callback?.();
    }
  }

  terminate() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.terminated = true;
    queueMicrotask(() => this.emit('close'));
  }
}

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await tick(5);
  }
}

let pub = null;
let warnings = [];
function publisher(extra = {}) {
  BacklogSocket.instances.length = 0;
  warnings = [];
  pub = createJournalPublisher({
    url: 'ws://journal.test/ws', token: 'test-token',
    log: { warn: m => warnings.push(m) },
    keepaliveIntervalMs: 0, backoffBaseMs: 1, backoffCapMs: 1,
    sendBacklogLimitBytes: 8 * MIB, sendStallMs: 60_000, backlogCheckMs: 5,
    WebSocketImpl: BacklogSocket, ...extra,
  });
  return pub;
}

afterEach(() => {
  pub?.close();
  pub = null;
  BacklogSocket.drain = 'never';
});

describe('journal publisher send backlog', () => {
  it('stops feeding live tool output to a socket that never drains', async () => {
    publisher();
    await tick();
    const [socket] = BacklogSocket.instances;
    const chunk = 'x'.repeat(64 * 1024);
    let accepted = 0;
    // 4 GiB offered: with no cap this is what filled the heap.
    for (let i = 0; i < 65536; i++) {
      if (pub.streamAppend('c1', 'tu1', i * chunk.length, chunk)) accepted += 1;
    }
    expect(socket.bufferedAmount).toBeLessThanOrEqual(8 * MIB + 2 * chunk.length);
    expect(accepted).toBe(socket.frames.length);
    expect(accepted).toBeLessThan(200);
    expect(pub.streamAppend('c1', 'tu1', 0, 'more')).toBe(false);
    expect(pub.queueStats().unsentBytes).toBe(socket.bufferedAmount);
  });

  it('holds back every other frame that may be lost, too', async () => {
    publisher();
    await tick();
    const [socket] = BacklogSocket.instances;
    while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(MIB))) { /* fill to the cap */ }
    const sent = socket.frames.length;
    expect(pub.publishStatus('c1', { model: 'm' })).toBe(false);
    pub.stream('c1', 'ref', 'text so far');
    pub.respondRpc({ requestId: 'r1', toDeviceId: 2, ok: true, result: {} });
    expect(socket.frames.length).toBe(sent);
  });

  it('still sends an activity change and the frame that closes a streaming overlay', async () => {
    publisher();
    await tick();
    const [socket] = BacklogSocket.instances;
    while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(MIB))) { /* fill to the cap */ }
    pub.publishActivity('c1', 'idle');
    pub.endStream('c1', 'ref', { clear: true });
    expect(socket.frames.slice(-2)).toEqual([
      { op: 'activity', convo_id: 'c1', state: 'idle' },
      { op: 'stream', convo_id: 'c1', message_ref: 'ref', replace_text: '' },
    ]);
  });

  it('ends a stuck socket when the frame that crossed the cap was the last one offered', async () => {
    publisher({ sendStallMs: 30, sendBacklogLimitBytes: 512 * 1024 });
    await tick();
    const [stuck] = BacklogSocket.instances;
    // One durable frame and one live frame, each over the cap by itself, and
    // nothing offered afterwards.
    pub.publishText('c1', { body: 'd'.repeat(600 * 1024) }, { idemKey: 'only' });
    BacklogSocket.drain = 'now';
    await until(() => BacklogSocket.instances.length === 2 && pub.queueStats().queued === 0);
    expect(stuck.terminated).toBe(true);
    expect(BacklogSocket.instances[1].frames.map(f => f.idem_key)).toEqual(['only']);

    const second = BacklogSocket.instances[1];
    second.drain = 'never';
    BacklogSocket.drain = 'now';
    expect(pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(600 * 1024))).toBe(true);
    await until(() => BacklogSocket.instances.length === 3);
    expect(second.terminated).toBe(true);
  });

  it('keeps durable frames queued rather than dropping them, and sends them when the socket drains', async () => {
    publisher();
    await tick();
    const [socket] = BacklogSocket.instances;
    const body = 'y'.repeat(MIB);
    for (let i = 0; i < 40; i++) pub.publishText('c1', { body: `${i}:${body}` });
    // Only about a cap's worth was copied into the socket; the rest waits in
    // the bounded queue.
    expect(socket.frames.length).toBeLessThan(12);
    expect(socket.bufferedAmount).toBeLessThanOrEqual(10 * MIB);
    expect(pub.queueStats().queued).toBe(40);

    socket.drain = 'now';
    socket.release();
    await until(() => pub.queueStats().queued === 0);
    const order = socket.frames.map(f => Number(f.payload.body.split(':')[0]));
    expect(order).toEqual([...Array(40).keys()]);
  });

  it('restarts the durable queue when only live frames were in the way', async () => {
    publisher();
    await tick();
    const [socket] = BacklogSocket.instances;
    while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(MIB))) { /* fill to the cap */ }
    pub.publishText('c1', { body: 'must arrive' });
    expect(socket.frames.some(f => f.op === 'publish')).toBe(false);
    // Live frames have no send callback, so nothing but the backlog watch can
    // notice the socket draining.
    socket.drain = 'now';
    socket.release();
    await until(() => socket.frames.some(f => f.op === 'publish'));
    expect(pub.queueStats().queued).toBe(0);
    expect(warnings.some(w => w.includes('back under 8 MiB'))).toBe(true);
  });

  it('ends a socket whose backlog does not move, reconnects, and re-sends what was never confirmed', async () => {
    publisher({ sendStallMs: 40 });
    await tick();
    const [stuck] = BacklogSocket.instances;
    const body = 'z'.repeat(MIB);
    for (let i = 0; i < 20; i++) pub.publishText('c1', { body: `${i}:${body}` }, { idemKey: `k${i}` });
    while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(MIB))) { /* live output on top */ }

    BacklogSocket.drain = 'now'; // the next connection is healthy
    await until(() => BacklogSocket.instances.length === 2 && pub.queueStats().queued === 0);
    expect(stuck.terminated).toBe(true);
    expect(warnings.some(w => w.includes('send backlog stuck'))).toBe(true);
    const fresh = BacklogSocket.instances[1];
    expect(fresh.frames.map(f => f.idem_key)).toEqual([...Array(20).keys()].map(i => `k${i}`));
    expect(pub.streamAppend('c1', 'tu1', 0, 'again')).toBe(true);
  });

  it('leaves a slow socket alone while it is still draining', async () => {
    publisher({ sendStallMs: 40 });
    await tick();
    const [socket] = BacklogSocket.instances;
    while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(64 * 1024))) { /* fill to the cap */ }
    // One frame leaves every 10 ms: far past the stall deadline in total,
    // but never 40 ms without movement.
    for (let i = 0; i < 12; i++) {
      await tick(10);
      socket.release(1);
      while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(64 * 1024))) { /* refill */ }
    }
    expect(socket.terminated).toBeUndefined();
    expect(BacklogSocket.instances.length).toBe(1);
  });

  it('logs the backlog once each time it doubles', async () => {
    publisher();
    await tick();
    while (pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(256 * 1024))) { /* fill to the cap */ }
    const passed = warnings.filter(w => w.includes('send backlog passed')).map(w => w.match(/passed (\d+) MiB/)[1]);
    expect(passed).toEqual(['1', '2', '4', '8']);
  });

  it('a limit of 0 turns the cap off', async () => {
    publisher({ sendBacklogLimitBytes: 0 });
    await tick();
    for (let i = 0; i < 20; i++) expect(pub.streamAppend('c1', 'tu1', 0, 'x'.repeat(MIB))).toBe(true);
  });
});

describe('tool stream pump against a publisher that cannot take the frame', () => {
  it('does not advance past bytes that were not sent, and offers them again', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pump-backlog-'));
    const logPath = path.join(dir, 'cmd.log');
    appendFileSync(logPath, 'aaaabbbbcccc');
    const calls = [];
    let accept = 1; // take the first chunk, refuse after that
    const pump = createToolStreamPump({
      logPath, convoId: 'c1', messageRef: 'tu1', meta: { command: 'x' },
      streamAppend: (c, r, offset, chunk) => {
        calls.push([offset, chunk]);
        if (accept <= 0) return false;
        accept -= 1;
        return true;
      },
      throttleMs: 1, chunkBytes: 4, blockedRetryMs: 5,
    });
    try {
      pump.start();
      await tick(30);
      // 'aaaa' went out; 'bbbb' was refused again and again, 'cccc' never
      // offered ahead of it.
      expect(calls[0]).toEqual([0, 'aaaa']);
      expect(calls.length).toBeGreaterThan(2);
      expect(calls.slice(1).every(([offset, chunk]) => offset === 4 && chunk === 'bbbb')).toBe(true);

      accept = Infinity;
      await until(() => calls.at(-1)[1] === 'cccc');
      const sent = calls.filter(([offset], i) => i === 0 || offset !== 4 || i === calls.findLastIndex(c => c[0] === 4));
      expect(sent.map(c => c[1]).join('')).toBe('aaaabbbbcccc');
    } finally {
      pump.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
