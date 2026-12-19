import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createJournalPublisher } from '../lib/journal-publisher.js';

class FakeWebSocket extends EventEmitter {
  static instances = [];

  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.frames = [];
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit('open'));
  }

  send(data, callback) {
    const frame = JSON.parse(data);
    if (frame.op === 'hello') {
      queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({ op: 'hello_ok' }))));
    } else {
      this.frames.push(frame);
    }
    callback?.();
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  terminate() {
    this.close();
  }
}

async function nextTurn() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('journal publisher session outcome', () => {
  it('forwards a defined outcome and omits the key when absent', async () => {
    FakeWebSocket.instances.length = 0;
    const pub = createJournalPublisher({
      url: 'ws://journal.test/ws',
      token: 'test-token',
      log: { warn() {} },
      keepaliveIntervalMs: 0,
      WebSocketImpl: FakeWebSocket,
    });

    await nextTurn();
    pub.upsertConvo('parent:codex:run-1', {
      sessionState: 'done',
      sessionOutcome: 'interrupted',
    });
    pub.upsertConvo('parent:sub:agent-1', { title: 'x' });
    await nextTurn();

    const [terminal, unchangedSubagent] = FakeWebSocket.instances[0].frames;
    expect(terminal).toMatchObject({
      op: 'convo_upsert',
      convo_id: 'parent:codex:run-1',
      session_state: 'done',
      session_outcome: 'interrupted',
    });
    expect(unchangedSubagent).toMatchObject({
      op: 'convo_upsert',
      convo_id: 'parent:sub:agent-1',
      title: 'x',
    });
    expect('session_outcome' in unchangedSubagent).toBe(false);

    pub.close();
  });
});

describe('journal publisher agent kind', () => {
  it('forwards a defined agent_kind and omits the key when absent', async () => {
    FakeWebSocket.instances.length = 0;
    const pub = createJournalPublisher({
      url: 'ws://journal.test/ws',
      token: 'test-token',
      log: { warn() {} },
      keepaliveIntervalMs: 0,
      WebSocketImpl: FakeWebSocket,
    });

    await nextTurn();
    // A top-level codex-backed conversation stamps its backend kind...
    pub.upsertConvo('codex-top-1', { sessionState: 'running', agentKind: 'codex' });
    // ...while an upsert that omits it leaves the key off the frame entirely, so
    // the server COALESCEs and any recorded kind survives.
    pub.upsertConvo('claude-top-1', { title: 'x' });
    await nextTurn();

    const [codexFrame, plainFrame] = FakeWebSocket.instances[0].frames;
    expect(codexFrame).toMatchObject({
      op: 'convo_upsert',
      convo_id: 'codex-top-1',
      session_state: 'running',
      agent_kind: 'codex',
    });
    expect(plainFrame).toMatchObject({ op: 'convo_upsert', convo_id: 'claude-top-1', title: 'x' });
    expect('agent_kind' in plainFrame).toBe(false);

    pub.close();
  });
});

describe('journal publisher repo', () => {
  it('carries a passed repo and omits the key otherwise, so the stored value is never cleared', async () => {
    FakeWebSocket.instances.length = 0;
    const pub = createJournalPublisher({
      url: 'ws://journal.test/ws',
      token: 'test-token',
      log: { warn() {} },
      keepaliveIntervalMs: 0,
      WebSocketImpl: FakeWebSocket,
    });

    await nextTurn();
    pub.upsertConvo('convo-a', { title: 't', repo: 'github.com/acme/app' });
    pub.upsertConvo('convo-b', { sessionState: 'running' });
    await nextTurn();

    const [withRepo, without] = FakeWebSocket.instances[0].frames;
    expect(withRepo).toMatchObject({ op: 'convo_upsert', convo_id: 'convo-a', title: 't', repo: 'github.com/acme/app' });
    expect('repo' in without).toBe(false);

    pub.close();
  });
});

describe('journal publisher background lease', () => {
  it('carries background_until on a waiting frame only, silent with a state only', async () => {
    FakeWebSocket.instances.length = 0;
    const pub = createJournalPublisher({
      url: 'ws://journal.test/ws',
      token: 'test-token',
      log: { warn() {} },
      keepaliveIntervalMs: 0,
      WebSocketImpl: FakeWebSocket,
    });

    await nextTurn();
    pub.upsertConvo('c-bg', { sessionState: 'waiting', backgroundUntil: 1_800_000_000_000, silent: true });
    pub.upsertConvo('c-plain', { sessionState: 'waiting' });
    // Only 'waiting' carries a lease, and only a positive integer is one.
    pub.upsertConvo('c-run', { sessionState: 'running', backgroundUntil: 1_800_000_000_000 });
    pub.upsertConvo('c-bad', { sessionState: 'waiting', backgroundUntil: '1800000000000' });
    // Silence needs a state to ride on.
    pub.upsertConvo('c-title', { title: 'x', silent: true });
    await nextTurn();

    const [bg, plain, run, bad, title] = FakeWebSocket.instances[0].frames;
    expect(bg).toEqual({ op: 'convo_upsert', convo_id: 'c-bg', session_state: 'waiting', background_until: 1_800_000_000_000, silent: true });
    expect(plain).toEqual({ op: 'convo_upsert', convo_id: 'c-plain', session_state: 'waiting' });
    expect('background_until' in run).toBe(false);
    expect('background_until' in bad).toBe(false);
    expect('silent' in title).toBe(false);

    pub.close();
  });
});
