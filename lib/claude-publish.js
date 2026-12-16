import { createPublishRedactor, PublishRedactionLimitError } from './redact.js';
import { formatSubagentToolBody, subagentToolStep } from './subagent-tool-format.js';

export const PENDING_REDACTION_TEXT = 'Output will appear when complete, after checking for secrets.';
const WITHHELD = '[Output withheld: secret redaction unavailable]';
const INCOMPLETE = '[Output withheld: the complete log was not available for secret redaction]';
const OVERSIZE = '[Output withheld: record exceeds the configured secret-pattern processing limit]';

// Keep the original event/tool inputs for execution and accounting. Only the
// copies destined for publication pass through this boundary. Redact BEFORE
// splitting or truncating: otherwise a PEM block, quoted value or operator
// pattern can cross the cut and lose the context that identifies it.
export function createClaudePublishGuard({ redact = createPublishRedactor({ throwOnOversize: true }) } = {}) {
  const text = value => {
    try {
      return redact(String(value));
    }
    catch (error) { return error instanceof PublishRedactionLimitError ? OVERSIZE : WITHHELD; }
  };
  const diffSource = value => {
    // A substitute marker is useful for text/log output, but diffing it
    // would invent changes and line counts. Suppress that optional card.
    return redact(value);
  };
  const fields = value => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(fields);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, fields(field)]));
    }
    return value;
  };
  return {
    text,
    diffSource,
    fields,
    tool(toolName, input) {
      const safeInput = fields(input);
      return { body: formatSubagentToolBody(text(toolName), safeInput), step: subagentToolStep(text(toolName), safeInput) };
    },
    log(bytes, { complete = true } = {}) {
      if (!complete) return INCOMPLETE;
      return text(bytes.toString('utf8'));
    },
  };
}
