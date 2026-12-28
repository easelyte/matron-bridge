import { createPublishRedactor, PublishRedactionLimitError } from './redact.js';

// Static imports run before the entry point loads .env. Resolve the same
// policy as the session guard on the first send and retain its failure latch.
let publishRedact;
export function checkOutboundText(value) {
  publishRedact ??= createPublishRedactor({ throwOnOversize: true, prose: true });
  return publishRedact(value);
}

export function sendCheckError(error) {
  if (error instanceof PublishRedactionLimitError) {
    return { status: 413, body: { error: `The message is too long to check for secrets (limit ${error.limit} UTF-8 bytes after built-in masking). Nothing was sent. Shorten it and try again.` } };
  }
  return { status: 503, body: { error: 'The message was not sent because the secret check failed.' } };
}

// A peer title can become available only after reading the roster. Carry
// that check back through the same refusal and sender-notice path.
class SendCheckFailure extends Error {}

function mapText(value, scrub) {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(entry => mapText(entry, scrub));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, mapText(field, scrub)]));
  }
  return value;
}

// Check the full text before any title/preview cut, local state change or
// network hop. Only copy the fields destined for readers. IDs and routing
// arguments must reach the handler exactly as supplied.
export function guardSend(fields, send, { redact = checkOutboundText, exact = [], compact = false, validate = null } = {}) {
  return async function guarded(...args) {
    // Foreign-turn handlers also receive the session before the tool data.
    const data = args.pop();
    const safe = { ...data };
    let masked = false;
    const scrub = (text, bounded = compact === true) => {
      if (typeof text !== 'string') return text;
      try {
        const result = redact(text);
        if (typeof result !== 'string') throw new TypeError('Expected checked text');
        if (result === text) return text;
        masked = true;
        // Cards and labels have tight character limits. Keep the full
        // correlating marker in messages and in ordinary session output.
        return bounded ? result.replace(/\[REDACTED:[^\]\r\n]+:[a-f0-9]{8}\]/g, '[masked]') : result;
      } catch (cause) {
        throw new SendCheckFailure('Secret check failed', { cause });
      }
    };
    try {
      // An approval must describe exactly what would run. Check both the
      // structured JSON (secret-named properties) and each unescaped string.
      for (const field of exact) {
        if (safe[field] === undefined) continue;
        mapText(safe[field], scrub);
        scrub(JSON.stringify(safe[field]));
        if (masked) {
          return { status: 422, body: { error: 'The message was not sent because the approval details contain a possible secret. Remove it and ask again.' } };
        }
      }
      for (const field of fields) {
        if (safe[field] === undefined) continue;
        const bounded = compact === true || (Array.isArray(compact) && compact.includes(field));
        safe[field] = mapText(safe[field], text => scrub(text, bounded));
      }
      if (validate) {
        const problem = await validate(safe, data);
        if (problem) return problem;
      }
      const result = await send.call(this, ...args, safe, scrub);
      if (!masked) return result;
      const { body } = result;
      if (compact === true && result.status === 400 && /characters|too large to (?:show|record)/.test(body.error)) {
        return { ...result, body: { ...body, error: `Too long after masking. ${body.error}` } };
      }
      return { ...result, body: { ...body, masked: 'A value that looked like a secret was masked.' } };
    } catch (error) {
      if (error instanceof SendCheckFailure) return sendCheckError(error.cause);
      throw error;
    }
  };
}
