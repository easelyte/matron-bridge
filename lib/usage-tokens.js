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
  // Both are part of the input count, and priced differently from the rest of it.
  const cached = Math.min(input, tokenCount(usage.cached_input_tokens, usage.cache_read) ?? 0);
  const written = Math.min(input - cached, tokenCount(usage.cache_write_input_tokens, usage.cache_write) ?? 0);
  return [{ model, inputTokens: input - cached - written, outputTokens: output,
    cacheReadInputTokens: cached, cacheCreationInputTokens: written }];
}

// The usage of one Claude API message, or null for a synthetic placeholder
// record and one that names no usage.
export function claudeUsageEntry(message) {
  const usage = message?.usage;
  if (!usage || typeof usage !== 'object' || typeof message.model !== 'string' || !message.model) return null;
  if (message.model.startsWith('<')) return null;
  return parseClaudeModelUsage({ modelUsage: { [message.model]: usage } })[0] ?? null;
}

// One turn's Claude token use by model. Each API message can arrive as
// several assistant events (one per content block) carrying the same id
// and usage, so the last usage per message id wins; the turn total is the
// sum over messages. A sub-agent's messages never get here; its own log is
// counted (lib/cli-usage.js).
export function noteAssistantUsage(session, event) {
  const message = event?.message;
  const entry = claudeUsageEntry(message);
  if (!entry) return;
  const key = typeof message.id === 'string' && message.id ? message.id : `anon-${(session._turnTokensSeq = (session._turnTokensSeq || 0) + 1)}`;
  (session._turnTokens ||= new Map()).set(key, entry);
}

export function takeTurnUsage(session) {
  const messages = session._turnTokens;
  session._turnTokens = new Map();
  if (!messages?.size) return [];
  const byModel = new Map();
  for (const e of messages.values()) {
    const sum = byModel.get(e.model) || { model: e.model, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    for (const k of ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']) sum[k] += e[k];
    byModel.set(e.model, sum);
  }
  return [...byModel.values()];
}
