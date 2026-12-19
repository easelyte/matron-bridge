import { describe, it, expect } from 'vitest';
import { createTitleSummary } from '../lib/title-summary.js';

// The summary pass skips the Coordinator conversation: no model call, no
// publishSummary, no roster upsert. Every other conversation is unchanged.
// Collaborators are stubbed, as in test/title-once-wiring.test.js.

function harness(opts = {}) {
  const calls = { models: 0, nags: 0, published: [], upserts: [] };
  const answer = 'TITLE: export fix\nNEW: Fixed the export.\nROSTER: Fixing the nightly export.';
  const pass = createTitleSummary({
    applyFallbackTitle: () => {}, SERVER_LABEL: 'bridge', updateRoomName: () => {},
    summaryModel: {
      model: 'test-model',
      generate: async () => { calls.models += 1; return answer; },
      generateWithModel: async () => { calls.models += 1; return { text: answer, model: 'test-model' }; },
    },
    summaryModelNag: { maybeFile: () => { calls.nags += 1; }, noteFailure: () => {}, noteSuccess: () => {} },
    journalConvoIdFor: (s) => s.convoId || 'convo', debug: () => {},
    getPersistedSession: () => null,
    journalUpsertConvo: (_s, o) => calls.upserts.push(o),
    persistSession: () => {},
    journalPublish: (_s, method) => calls.published.push(method),
    ...opts,
  });
  return { calls, pass };
}

function session(extra = {}) {
  return {
    roomId: 'room', claudeSessionId: 'ab12', workdir: '/tmp/w',
    chatHistory: [{ role: 'user', text: 'Fix the export.' }, { role: 'assistant', text: 'Fixed.' }],
    pinnedSummaryText: '', lastSummaryMsgCount: 0, lastRosterText: '',
    ...extra,
  };
}

describe('summary pass and the Coordinator conversation', () => {
  it('skips the pass for a session flagged coordinator: no model call, no publishSummary', async () => {
    const { calls, pass } = harness();
    await pass.maybeUpdatePinnedSummary(session({ coordinator: true }));
    expect(calls.models).toBe(0);
    expect(calls.published).toEqual([]);
    expect(calls.upserts).toEqual([]);
    expect(calls.nags).toBe(0);
  });

  it('skips the pass when the journal names the conversation as the Coordinator', async () => {
    const { calls, pass } = harness({ isCoordinator: (_s, convoId) => convoId === 'coord-convo' });
    const s = session({ convoId: 'coord-convo' });
    pass.maybeSummarizeAtTurnEnd(s);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.models).toBe(0);
    expect(calls.published).toEqual([]);
  });

  it('still summarizes an ordinary conversation', async () => {
    const { calls, pass } = harness();
    await pass.maybeUpdatePinnedSummary(session());
    expect(calls.models).toBe(1);
    expect(calls.published).toEqual(['publishSummary']);
    expect(calls.upserts).toContainEqual({ summary: 'Fixing the nightly export.' });
  });
});
