import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createJournalPublisher } from '../lib/journal-publisher.js';
import { createSilentNotices, NOTICE_KINDS } from '../lib/system-notice.js';

// The user's display mode reaches noticeSilent() through the publisher's
// onSettings: hello_ok's settings on every (re)connect, and every live
// {kind:'control', op:'settings'} frame.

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
    this.sent.push(JSON.parse(data));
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

const silentKinds = (silent) => NOTICE_KINDS.filter((kind) => silent.isSilent({ kind })).sort();

describe('display mode wiring', () => {
  it('hello_ok sets the mode, a live settings frame changes it, and a hello_ok without it clears it', async () => {
    ControlledWebSocket.instances.length = 0;
    const silent = createSilentNotices({});
    const publisher = createJournalPublisher({
      url: 'ws://journal.test/ws',
      token: 'test-token',
      log: { warn() {} },
      backoffBaseMs: 1,
      backoffCapMs: 1,
      keepaliveIntervalMs: 0,
      WebSocketImpl: ControlledWebSocket,
      onSettings: (settings, { hello }) => { silent.onSettings(settings, { hello }); },
    });

    await waitFor(() => ControlledWebSocket.instances[0]?.sent.some(frame => frame.op === 'hello'));
    const ws = ControlledWebSocket.instances[0];
    expect(silentKinds(silent)).toEqual([]);

    ws.emit('message', JSON.stringify({ op: 'hello_ok', settings: { notices: true, display_mode: 'quiet' } }));
    expect(silent.mode()).toBe('quiet');
    expect(silentKinds(silent)).toEqual(['control', 'invite', 'queue', 'room', 'routine', 'spawn', 'unseen']);

    ws.emit('message', JSON.stringify({ kind: 'control', op: 'settings', settings: { notices: true, display_mode: 'standard' } }));
    expect(silentKinds(silent)).toEqual(['queue', 'routine']);

    ws.emit('message', JSON.stringify({ kind: 'control', op: 'settings', settings: { notices: true, display_mode: 'developer' } }));
    expect(silentKinds(silent)).toEqual([]);

    // A reconnect re-reads the mode from its hello_ok.
    ws.emit('message', JSON.stringify({ op: 'hello_ok', settings: { notices: true, display_mode: 'standard' } }));
    expect(silentKinds(silent)).toEqual(['queue', 'routine']);

    // An older journal: hello_ok without settings, or settings without the field.
    ws.emit('message', JSON.stringify({ op: 'hello_ok' }));
    expect(silent.mode()).toBeNull();
    expect(silentKinds(silent)).toEqual([]);

    publisher.close();
  });

  it('index.js feeds the publisher\'s onSettings into the silent-notice setting, next to the user settings', () => {
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const start = index.indexOf('  onSettings: (settings, { hello }) => {');
    expect(start).toBeGreaterThan(-1);
    const body = index.slice(start, index.indexOf('\n  },\n', start));
    expect(body).toMatch(/if \(hello\) userSettings\.onHello\(settings\); else userSettings\.apply\(settings\);/);
    expect(body).toMatch(/silentNotices\.onSettings\(settings, \{ hello \}\)/);
    // Built once, before the publisher, from the env override.
    expect(index.indexOf('const silentNotices = createSilentNotices(')).toBeLessThan(start);
  });
});
