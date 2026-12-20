import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createJournalPublisher } from '../lib/journal-publisher.js';
import { createSilentNotices, NOTICE_KINDS } from '../lib/system-notice.js';

// With MATRON_DISPLAY_MODE_NOTICES on, the user's display mode reaches
// noticeSilent() through the publisher's onSettings: hello_ok's settings on
// every (re)connect, and every live {kind:'control', op:'settings'} frame.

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

async function connect(silent) {
  ControlledWebSocket.instances.length = 0;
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
  return { publisher, ws: ControlledWebSocket.instances[0] };
}

describe('display mode wiring', () => {
  it('hello_ok sets the mode, a live settings frame changes it, a hello_ok without it reads as quiet', async () => {
    const silent = createSilentNotices({ displayModeNotices: true });
    const { publisher, ws } = await connect(silent);

    ws.emit('message', JSON.stringify({ op: 'hello_ok', settings: { notices: true, display_mode: 'developer' } }));
    expect(silent.mode()).toBe('developer');
    expect(silentKinds(silent)).toEqual([]);

    ws.emit('message', JSON.stringify({ kind: 'control', op: 'settings', settings: { notices: true, display_mode: 'standard' } }));
    expect(silentKinds(silent)).toEqual(['queue', 'routine']);

    ws.emit('message', JSON.stringify({ kind: 'control', op: 'settings', settings: { notices: true, display_mode: 'quiet' } }));
    expect(silentKinds(silent)).toEqual(['control', 'invite', 'queue', 'room', 'routine', 'spawn']);

    // A reconnect re-reads the mode from its hello_ok.
    ws.emit('message', JSON.stringify({ op: 'hello_ok', settings: { notices: true, display_mode: 'standard' } }));
    expect(silentKinds(silent)).toEqual(['queue', 'routine']);

    // A hello_ok without the field reads as quiet.
    ws.emit('message', JSON.stringify({ op: 'hello_ok' }));
    expect(silent.mode()).toBe('quiet');
    expect(silentKinds(silent)).toEqual(['control', 'invite', 'queue', 'room', 'routine', 'spawn']);

    publisher.close();
  });

  it('flag off: settings frames change nothing', async () => {
    const silent = createSilentNotices({});
    const { publisher, ws } = await connect(silent);
    ws.emit('message', JSON.stringify({ op: 'hello_ok', settings: { display_mode: 'quiet' } }));
    ws.emit('message', JSON.stringify({ kind: 'control', op: 'settings', settings: { display_mode: 'standard' } }));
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
    expect(index.indexOf('const silentNotices = createSilentNotices(')).toBeLessThan(start);
    expect(index).toMatch(/displayModeNotices: displayModeNoticesEnabled\(process\.env\.MATRON_DISPLAY_MODE_NOTICES\)/);
  });

  it('every control failure call site and the spawn failure path pass the failed flag', () => {
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const failedSites = index.match(/postControlNotice\([^\n]*\{ error: [^\n]*controlNoticeKind\(params\.action\), \{ failed: true \}\);/g) || [];
    // planSessionControl error, applyControlSteps !ok (immediate), and both drain-time failures.
    expect(failedSites).toHaveLength(4);
    // No control-error notice goes out without the flag.
    const errorSites = index.match(/postControlNotice\([^\n]*\{ error: [^\n]*\n?/g) || [];
    for (const site of errorSites) expect(site).toMatch(/\{ failed: true \}/);
    // postControlNotice carries it to both of its publish paths.
    const post = index.slice(index.indexOf('function postControlNotice('), index.indexOf('function persistControlState('));
    expect(post).toMatch(/noticeMeta\(kind, claudePublish\.text\(text\), \{ failed, resumeEvent \}\)/);
    expect(post).toMatch(/sendToRoom\(session\.roomId, text, \{ notice: meta, failed, silenceKind \}\)/);
    expect(post).toMatch(/journalPublishNotice\(journalConvoIdFor\(session\), text, meta, \{ failed, silenceKind \}\)/);
    // The Coordinator-control result path: failed results and a missing result are loud.
    expect(index).toMatch(/notify: \(convoId, text, \{ failed = false \} = \{\}\) => journalPublishNotice\(convoId, text, noticeMeta\('control', claudePublish\.text\(text\), \{ failed \}\), \{ failed \}\)/);
    const client = readFileSync(new URL('../lib/session-control-client.js', import.meta.url), 'utf8');
    expect(client).toMatch(/notify\(ctx\.convoId, text, \{ failed: frame\.ok !== true \}\)/);
    expect(client).toMatch(/\{ action: ctx\.action \}\), \{ failed: true \}\)/);
    // Spawn: every outcome but 'started' is loud.
    expect(index).toMatch(/notifyParent: \(\{ session, convoId, text, requestId, outcome \}\) => \{[\s\S]*?const failed = outcome !== 'started';[\s\S]*?noticeMeta\('spawn', claudePublish\.text\(text\), \{ failed \}\), \{ failed \}\)/);
    const spawn = readFileSync(new URL('../lib/agent-spawn.js', import.meta.url), 'utf8');
    expect(spawn.match(/outcome: frame\.outcome \}/g)).toHaveLength(2);
  });
});
