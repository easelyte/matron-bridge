import { it, expect } from 'vitest';
import { parseClaudeModelUsage, codexModelUsage } from '../lib/usage-tokens.js';
import { parseCodexTelemetry } from '../lib/codex-telemetry.js';

it('parses alternate Claude shapes without inventing invalid counts', () => {
  expect(parseClaudeModelUsage({ model_usage: { opus: { input: '12', output_tokens: 4, cacheRead: 5, costUsd: 0.2 }, bad: null } }))
    .toEqual([{ model: 'opus', inputTokens: 12, outputTokens: 4, cacheReadInputTokens: 5, cacheCreationInputTokens: 0, costUSD: 0.2 }]);
});
it('takes Codex cumulative deltas and excludes cached input from uncached input', () => {
  const token = (input, output, cache) => ({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cache },
  } } });
  const t = parseCodexTelemetry([token(100, 20, 50), { type: 'turn_context', payload: { model: 'gpt' } }, token(150, 30, 70)].map(x => JSON.stringify(x)).join('\n'));
  expect(codexModelUsage(t.model, t.turnUsage)).toEqual([{ model: 'gpt', inputTokens: 30, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 0 }]);
});

it('counts one turn from its own API messages, not the session-wide modelUsage', async () => {
  const { noteAssistantUsage, takeTurnUsage } = await import('../lib/usage-tokens.js');
  const session = {};
  const a = (id, model, usage) => ({ type: 'assistant', message: { id, model, usage } });
  // One message split over two content blocks repeats its usage: count it once.
  noteAssistantUsage(session, a('m1', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }));
  noteAssistantUsage(session, a('m1', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 100 }));
  noteAssistantUsage(session, a('m2', 'claude-opus-5-5', { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 40 }));
  noteAssistantUsage(session, a('s1', 'claude-sonnet-5-5', { input_tokens: 1, output_tokens: 1 }));
  noteAssistantUsage(session, a('x', '<synthetic>', { input_tokens: 9, output_tokens: 9 }));
  expect(takeTurnUsage(session)).toEqual([
    { model: 'claude-opus-5-5', inputTokens: 12, outputTokens: 10, cacheReadInputTokens: 100, cacheCreationInputTokens: 40 },
    { model: 'claude-sonnet-5-5', inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  ]);
  // The next turn starts from zero.
  expect(takeTurnUsage(session)).toEqual([]);
});

it('takes the cache writes of one turn from the rollout totals', () => {
  const token = (input, cache, write) => ({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: input, output_tokens: 1, cached_input_tokens: cache, cache_write_input_tokens: write },
  } } });
  const t = parseCodexTelemetry([token(100, 50, 20), { type: 'turn_context', payload: { model: 'gpt' } }, token(200, 80, 45)].map(x => JSON.stringify(x)).join('\n'));
  expect(codexModelUsage(t.model, t.turnUsage)[0]).toMatchObject({ inputTokens: 45, cacheReadInputTokens: 30, cacheCreationInputTokens: 25 });
});

it('takes Codex cache writes out of the input they are part of', () => {
  expect(codexModelUsage('gpt', { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 30, output_tokens: 5 }))
    .toEqual([{ model: 'gpt', inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 60, cacheCreationInputTokens: 30 }]);
  expect(codexModelUsage('gpt', { input_tokens: 100, cache_read: 80, cache_write: 30, output_tokens: 5 })[0])
    .toMatchObject({ inputTokens: 0, cacheReadInputTokens: 80, cacheCreationInputTokens: 20 });
});
