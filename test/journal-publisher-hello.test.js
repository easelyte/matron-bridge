import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createJournalPublisher } from '../lib/journal-publisher.js';
import { createIntegrationsReporter, createIntegrationsReportStore } from '../lib/integrations-report.js';

class ControlledWebSocket extends EventEmitter {
  static instances = [];

  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.sent = [];
    ControlledWebSocket.instances.push(this);
    queueMicrotask(() => this.emit('open'));
  }

  send(data, callback) {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    if (frame.op === 'publish' && frame.idem_key === 'rejected-key') return;
    if (frame.op === 'publish' && frame.idem_key === 'next-key') {
      this.finishNextPublish = callback;
      return;
    }
    if (frame.op === 'integrations_report' && this.deferIntegrations) {
      this.finishIntegrations = callback;
      return;
    }
    callback?.();
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  terminate() {
    this.close();
  }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

describe('journal publisher hello extras', () => {
  const make = (extra) => createJournalPublisher({
    url: 'ws://journal.test/ws', token: 'test-token', log: { warn() {} },
    backoffBaseMs: 1, backoffCapMs: 1, keepaliveIntervalMs: 0, WebSocketImpl: ControlledWebSocket, ...extra,
  });
  const hello = async (i = 0) => {
    await waitFor(() => ControlledWebSocket.instances[i]?.sent.some((frame) => frame.op === 'hello'));
    return ControlledWebSocket.instances[i].sent.find((frame) => frame.op === 'hello');
  };

  it('advertises Docs, Google sharing and message limits alongside the required hello fields', async () => {
    ControlledWebSocket.instances.length = 0;
    const publisher = make({});
    expect(await hello()).toEqual({ op: 'hello', token: 'test-token', cursor: null, features: ['docs', 'message_limits', 'google_docs_share_v1', 'docs_edit_v1'] });
    publisher.close();
  });

  it('asks for the integration settings only when something handles them', async () => {
    for (const [extra, listed] of [[{ onIntegrationsSettingsFrame: () => {} }, true], [{}, false]]) {
      ControlledWebSocket.instances.length = 0;
      const publisher = make(extra);
      expect((await hello()).features.includes('integrations_settings_v1')).toBe(listed);
      publisher.close();
    }
  });

  it('drops a refused publish before reconnect can resend it and logs unmatched refusals', async () => {
    ControlledWebSocket.instances.length = 0;
    const errors = [];
    const warnings = [];
    const publisher = make({ onOpError: (error) => errors.push(error), log: { warn: (line) => warnings.push(line) } });
    try {
      await hello();
      const ws = ControlledWebSocket.instances[0];
      ws.emit('message', JSON.stringify({ op: 'hello_ok' }));
      publisher.publishText('room-test', { body: 'x'.repeat(16001) }, { idemKey: 'rejected-key' });
      expect(publisher.queueStats().queued).toBe(1);
      const detail = 'That message is too long: over 16,000 characters.';
      ws.emit('message', JSON.stringify({ kind: 'control', op: 'error', ref: 'publish', code: 'bad_request',
        detail, convo_id: 'room-test', idem_key: 'rejected-key' }));
      expect(errors).toEqual([{ ref: 'publish', code: 'bad_request', detail, roomId: null,
        convoId: 'room-test', idemKey: 'rejected-key' }]);
      expect(publisher.queueStats().queued).toBe(0);
      ws.emit('message', JSON.stringify({ kind: 'control', op: 'error', ref: 'publish', code: 'bad_request',
        detail, convo_id: 'room-test', idem_key: 'notice-key' }));
      expect(warnings.filter((line) => line.includes(detail))).toHaveLength(2);
      publisher.publishText('room-test', { body: 'A shorter message' }, { idemKey: 'next-key' });
      expect(ws.sent.at(-1)).toMatchObject({ op: 'publish', idem_key: 'next-key', payload: { body: 'A shorter message' } });
      const flush = publisher.flush({ timeoutMs: 100 });
      ws.finishNextPublish();
      await expect(flush).resolves.toEqual({ drained: true });
      ws.close();
      await hello(1);
      const next = ControlledWebSocket.instances[1];
      next.emit('message', JSON.stringify({ op: 'hello_ok' }));
      expect(next.sent.map((frame) => frame.op)).toEqual(['hello']);
    } finally {
      publisher.close();
    }
  });

  it('adds what helloExtras returns, read afresh on every connect, and never lets it replace the token', async () => {
    ControlledWebSocket.instances.length = 0;
    let locked = { on: true, until: null };
    const publisher = make({ helloExtras: () => ({ locked, token: 'other', op: 'nope' }) });
    expect(await hello(0)).toEqual({ op: 'hello', token: 'test-token', cursor: null, locked: { on: true, until: null }, features: ['docs', 'message_limits', 'google_docs_share_v1', 'docs_edit_v1'] });
    locked = { on: false, until: 123 };
    ControlledWebSocket.instances[0].close();
    expect((await hello(1)).locked).toEqual({ on: false, until: 123 });
    publisher.close();
  });

  it('sends the default hello when helloExtras throws or returns nothing', async () => {
    ControlledWebSocket.instances.length = 0;
    const a = make({ helloExtras: () => { throw new Error('boom'); } });
    expect(await hello(0)).toEqual({ op: 'hello', token: 'test-token', cursor: null, features: ['docs', 'message_limits', 'google_docs_share_v1', 'docs_edit_v1'] });
    a.close();
    ControlledWebSocket.instances.length = 0;
    const b = make({ helloExtras: () => null });
    expect(await hello(0)).toEqual({ op: 'hello', token: 'test-token', cursor: null, features: ['docs', 'message_limits', 'google_docs_share_v1', 'docs_edit_v1'] });
    b.close();
  });

  it('only uses Docs support from the current journal handshake', async () => {
    ControlledWebSocket.instances.length = 0;
    const publisher = make({ helloExtras: () => ({ features: ['integration_text'] }) });
    try {
      expect((await hello()).features).toEqual(['integration_text', 'docs', 'message_limits', 'google_docs_share_v1', 'docs_edit_v1']);
      const ws = ControlledWebSocket.instances[0];
      expect(publisher.docsSupported()).toBe(false);
      expect(publisher.googleDocsSupported()).toBe(false);
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { docs: true } }));
      expect(publisher.docsSupported()).toBe(true);
      expect(publisher.googleDocsSupported()).toBe(false);
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { docs: true, google_docs_share_v1: 'true' } }));
      expect(publisher.googleDocsSupported()).toBe(false);
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { docs: true, google_docs_share_v1: true } }));
      expect(publisher.googleDocsSupported()).toBe(true);
      ws.close();
      expect(publisher.docsSupported()).toBe(false);
      expect(publisher.googleDocsSupported()).toBe(false);
      expect((await hello(1)).features).toEqual(['integration_text', 'docs', 'message_limits', 'google_docs_share_v1', 'docs_edit_v1']);
      ControlledWebSocket.instances[1].emit('message', JSON.stringify({ op: 'hello_ok' }));
      expect(publisher.docsSupported()).toBe(false);
      expect(publisher.googleDocsSupported()).toBe(false);
    } finally {
      publisher.close();
    }
  });

  it('sends a full integrations report only after a hello_ok with the current feature flag', async () => {
    ControlledWebSocket.instances.length = 0;
    const report = { op: 'integrations_report', v: 1, services: [], tools: [] };
    const publisher = make({ onReconnect: () => publish({ reconnect: true }) });
    const store = createIntegrationsReportStore();
    const publish = createIntegrationsReporter({ publisher, build: () => store.build() });
    const reports = (socket) => socket.sent.filter((frame) => frame.op === report.op);
    try {
      await hello();
      const ws = ControlledWebSocket.instances[0];
      publish();
      expect(reports(ws)).toEqual([]);
      ws.emit('message', JSON.stringify({ op: 'hello_ok' }));
      expect(reports(ws)).toEqual([]);
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { integrations_v1: 'true' } }));
      expect(reports(ws)).toEqual([]);
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { integrations_v1: true } }));
      expect(reports(ws)).toEqual([report]);
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { integrations_v1: true } }));
      expect(reports(ws)).toEqual([report, report]);
      ws.close();
      await hello(1);
      const next = ControlledWebSocket.instances[1];
      publish();
      expect(reports(next)).toEqual([]);
      next.emit('message', JSON.stringify({ op: 'hello_ok' }));
      expect(reports(next)).toEqual([]);
    } finally {
      publisher.close();
    }
  });

  it('warns once for socket write failures and retries on the next integrations publish', async () => {
    ControlledWebSocket.instances.length = 0;
    const warnings = [];
    const publisher = make({ onReconnect: () => publish({ reconnect: true }) });
    const store = createIntegrationsReportStore();
    const publish = createIntegrationsReporter({ publisher, build: () => store.build(), warn: (line) => warnings.push(line) });
    try {
      await hello();
      const ws = ControlledWebSocket.instances[0];
      ws.deferIntegrations = true;
      ws.emit('message', JSON.stringify({ op: 'hello_ok', features: { integrations_v1: true } }));
      expect(publish()).toBe(false);
      ws.finishIntegrations(new Error('sample-private-detail'));
      expect(warnings).toEqual(['[integrations-report] send failed']);
      expect(publish()).toBe(true);
      ws.finishIntegrations(new Error('sample-private-detail'));
      expect(warnings).toHaveLength(1);
      ws.deferIntegrations = false;
      expect(publish()).toBe(true);
      expect(publish()).toBe(false);
    } finally {
      publisher.close();
    }
  });
});

describe('journal publisher account lock frames', () => {
  it('hands hello_ok\'s panic (or its absence) and each live panic frame to onPanic', async () => {
    ControlledWebSocket.instances.length = 0;
    const seen = [];
    const order = [];
    const publisher = createJournalPublisher({
      url: 'ws://journal.test/ws', token: 'test-token', log: { warn() {} },
      backoffBaseMs: 1, backoffCapMs: 1, keepaliveIntervalMs: 0, WebSocketImpl: ControlledWebSocket,
      onPanic: (state, meta) => { seen.push([state, meta]); order.push('panic'); },
      onReconnect: () => order.push('reconnect'),
    });
    await waitFor(() => ControlledWebSocket.instances[0]?.sent.some((frame) => frame.op === 'hello'));
    const ws = ControlledWebSocket.instances[0];
    ws.emit('message', JSON.stringify({ op: 'hello_ok', device_id: 9, name: 'box-a', panic: { on: true, since: 5, source: null } }));
    expect(seen[0]).toEqual([{ on: true, since: 5, source: null }, { hello: true }]);
    expect(order).toEqual(['panic', 'reconnect']);
    ws.emit('message', JSON.stringify({ kind: 'panic', on: false }));
    expect(seen[1]).toEqual([{ kind: 'panic', on: false }, { hello: false }]);
    ws.emit('message', JSON.stringify({ kind: 'panic', on: true, since: 7, source: 'sentinel' }));
    expect(seen[2][0]).toMatchObject({ on: true, since: 7, source: 'sentinel' });
    ws.close();
    await waitFor(() => ControlledWebSocket.instances[1]?.sent.some((frame) => frame.op === 'hello'));
    ControlledWebSocket.instances[1].emit('message', JSON.stringify({ op: 'hello_ok', device_id: 9, name: 'box-a' }));
    expect(seen[3]).toEqual([null, { hello: true }]);
    publisher.close();
  });
});
