import { describe, expect, it } from 'vitest';
import { messageModel, sessionMessageModel, withMessageModel } from '../lib/message-model.js';
import { modelFromEvent } from '../lib/model-aliases.js';

describe('message model metadata', () => {
  it('uses the configured Claude model until init or an assistant record reports the actual model', () => {
    const session = { agent: 'claude', currentModel: 'opus', _effort: { level: 'high' } };
    expect(sessionMessageModel(session)).toEqual({ model: 'opus', effort: 'high' });
    session.currentModel = modelFromEvent({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
    const earlier = sessionMessageModel(session);
    session.currentModel = modelFromEvent({ type: 'assistant', message: { model: 'claude-sonnet-5' } });
    expect(earlier).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
    expect(sessionMessageModel(session)).toEqual({ model: 'claude-sonnet-5', effort: 'high' });
  });

  it('uses the Codex reported model or the configured pick after a switch', () => {
    const session = { agent: 'codex', codex: {}, _codexObservedModel: 'gpt-5-codex', _codexObservedEffort: 'medium' };
    expect(sessionMessageModel(session)).toEqual({ model: 'gpt-5-codex', effort: 'medium' });
    session.codex = { model: 'gpt-5.6-sol', effort: 'high' };
    expect(sessionMessageModel(session)).toEqual({ model: 'gpt-5.6-sol', effort: 'high' });
    expect(sessionMessageModel({ agent: 'codex', _codexMetadata: { model: 'gpt-5-codex' } })).toEqual({ model: 'gpt-5-codex' });
  });

  it('omits unknown, synthetic, malformed or oversized values', () => {
    for (const model of [null, undefined, '', 'default', '<synthetic>', {}, 'a'.repeat(129), 'opus\nsonnet']) {
      expect(messageModel(model, 'high')).toEqual({});
    }
    expect(messageModel('opus[1m]', 'a'.repeat(17))).toEqual({ model: 'opus[1m]' });
    expect(sessionMessageModel({})).toEqual({});
  });

  it('scopes the captured metadata to every chunk of the reply, not subsequent notices', () => {
    const session = { currentModel: 'opus' };
    const stamp = sessionMessageModel(session);
    session.currentModel = 'sonnet';
    const chunks = [];
    withMessageModel(session, stamp, () => {
      for (const body of ['first', 'second']) chunks.push({ body, ...session._journalMessageModel });
    });
    expect(chunks).toEqual([{ body: 'first', model: 'opus' }, { body: 'second', model: 'opus' }]);
    expect(session._journalMessageModel).toBeUndefined();
    expect(() => withMessageModel(session, stamp, () => { throw new Error('failed'); })).toThrow('failed');
    expect(session._journalMessageModel).toBeUndefined();
  });
});
