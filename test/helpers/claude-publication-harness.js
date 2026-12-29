import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createClaudePublishGuard } from '../../lib/claude-publish.js';
import { armReplyRef, settleReplyRef } from '../../lib/journal-stream.js';
import { sessionMessageModel, withMessageModel } from '../../lib/message-model.js';

const currentSource = readFileSync(new URL('../../index.js', import.meta.url), 'utf8');
const names = ['handleClaudeEvent', 'flushResponse', 'extractTextContent'];
const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'new']);

// Exercise the real event handler and publication boundary without starting a
// bridge, native agent, or journal connection. Also used by the fixture preview.
export function publicationHarness({ interactive = false, source = currentSource, context: overrides = {} } = {}) {
  const lifted = names.map(name => {
    const start = source.indexOf(`\nfunction ${name}(`) + 1;
    if (!start) throw new Error(`Missing function: ${name}`);
    return source.slice(start, source.indexOf('\n}\n', start) + 2);
  }).join('\n');
  const messages = [];
  const history = [];
  const streams = [];
  const session = {
    agent: 'claude', alive: true, busy: true, responseBuffer: '', toolCalls: [],
    turnCount: 0, totalUsage: {}, sendCallback: text => messages.push(text),
    ...(interactive ? { iv: { detector: { reset() {} } } } : {}),
  };
  const context = {
    console: { log() {}, warn() {} }, Boolean,
    claudePublish: createClaudePublishGuard(), armReplyRef, settleReplyRef, sessionMessageModel, withMessageModel,
    AGENT_CODEX: 'codex', SERVER_LABEL: 'fixture', JOURNAL_ENABLED: false,
    inflightMarker: { touch() {}, noteTurnEnd() {} },
    claudeLogin: { ok() {}, fail() {} }, foreignSessions: { end() {} },
    liveOutputStore: { get() {} },
    recordConversationMessage: (_session, role, text) => history.push({ role, text }),
    updateRoomName() {}, commitSteeredMessage() {}, settleDroppedSteers() {},
    splitMessage: text => [text], takeTurnUsage: () => [],
    journalStream: (_session, _id, text) => streams.push(text),
    ...overrides,
  };
  // Stub external collaborators, leaving the three functions above real.
  for (const [, name] of lifted.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!keywords.has(name) && !names.includes(name) && !(name in context)) context[name] = () => {};
  }
  vm.createContext(context);
  vm.runInContext(lifted, context);
  return { session, messages, history, streams,
    event: event => context.handleClaudeEvent(session, event),
    flush: () => context.flushResponse(session),
  };
}

export function assistant(text, id = 'message-a', stopReason = null) {
  return { type: 'assistant', message: { id, stop_reason: stopReason, content: [{ type: 'text', text }] } };
}
