const number = (...values) => {
  for (const value of values) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
};

const tokenCount = (...values) => number(...values.filter(v =>
  (typeof v === 'number' || typeof v === 'string') && Number.isSafeInteger(Number(v))));

export function parseClaudeModelUsage(event) {
  const usage = event.modelUsage ?? event.model_usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return [];
  return Object.entries(usage).flatMap(([model, u]) => {
    if (!model || !u || typeof u !== 'object') return [];
    const inputTokens = tokenCount(u.inputTokens, u.input_tokens, u.input);
    const outputTokens = tokenCount(u.outputTokens, u.output_tokens, u.output);
    const cacheReadInputTokens = tokenCount(u.cacheReadInputTokens, u.cache_read_input_tokens, u.cacheRead, u.cache_read, u.cacheReadTokens);
    const cacheCreationInputTokens = tokenCount(u.cacheCreationInputTokens, u.cache_creation_input_tokens, u.cacheCreation, u.cache_create, u.cacheCreationTokens);
    if ([inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens].every(n => n === undefined)) return [];
    const costUSD = number(u.costUSD, u.costUsd, u.cost_usd);
    return [{ model, inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0,
      cacheReadInputTokens: cacheReadInputTokens ?? 0, cacheCreationInputTokens: cacheCreationInputTokens ?? 0,
      ...(costUSD === undefined ? {} : { costUSD }) }];
  });
}

export function codexModelUsage(model, usage) {
  if (!model || !usage) return [];
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  if (input === undefined || output === undefined) return [];
  const cached = Math.min(input, tokenCount(usage.cached_input_tokens, usage.cache_read) ?? 0);
  return [{ model, inputTokens: input - cached, outputTokens: output,
    cacheReadInputTokens: cached, cacheCreationInputTokens: 0 }];
}
