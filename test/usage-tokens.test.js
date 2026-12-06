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
