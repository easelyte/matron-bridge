// Request body caps for the bridge's loopback API. Every POST body is
// buffered whole before it is parsed, so without a cap any local caller
// holding a token could make the bridge buffer an unbounded body. Each route
// gets the smallest cap that fits its largest legitimate body:
//
//   - /show-file takes a path and a caption: 64 KB.
//   - Routes that carry one tool call's whole input (the foreign-turn gate
//     sees every PreToolUse payload, a permission request or a foreign
//     action request carries the input it asks about, and a Write of a big
//     file puts that file in it): 64 MB.
//   - The secure-input form's submit (a key file pasted whole, up to 512 KB
//     before JSON escaping) and share_sensitive_data: 4 MB.
//   - A shared edit can carry 512 KiB of Markdown, doubled by JSON escaping.
//   - Everything else (tool routes whose bodies are a message, an item, a
//     memory): 1 MB.

export const API_BODY_MAX_BYTES = 1024 * 1024;
export const SHOW_FILE_BODY_MAX_BYTES = 64 * 1024;
export const SECRET_BODY_MAX_BYTES = 4 * 1024 * 1024;
export const TOOL_INPUT_BODY_MAX_BYTES = 64 * 1024 * 1024;

const TOOL_INPUT_ROUTES = new Set(['/foreign-check', '/people-chat-check', '/permission-request', '/foreign-action-request']);
const SECRET_ROUTES = new Set(['/share-sensitive']);

export function apiBodyLimit(pathname) {
  const p = String(pathname || '');
  if (p === '/show-file') return SHOW_FILE_BODY_MAX_BYTES;
  if (p === '/docs/shared-edit') return API_BODY_MAX_BYTES + 1024;
  if (TOOL_INPUT_ROUTES.has(p)) return TOOL_INPUT_BODY_MAX_BYTES;
  if (SECRET_ROUTES.has(p) || /^\/secret\/[^/]+\/submit$/.test(p)) return SECRET_BODY_MAX_BYTES;
  return API_BODY_MAX_BYTES;
}

// Counts a request's body bytes against `limit`. accept(chunk) is false once
// the body is over it: the first time, the 413 is written and onTooLarge
// runs. A declared Content-Length over the limit is refused before any byte
// is read (check()).
//
// Connection: close tears the socket down after the 413 flushes, so the
// client sees the status. The request is paused, not destroyed: destroying
// the socket can discard the just-written 413 before it is flushed, and the
// caller then sees a reset instead of "too large".
export function createApiBodyCap({ req, res, limit, onTooLarge = () => {} }) {
  let bytes = 0;
  let tooLarge = false;
  const refuse = () => {
    tooLarge = true;
    try { onTooLarge(); } catch { /* auditing must not break the reply */ }
    if (!res.headersSent) {
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'request body too large' }));
    }
    req.pause();
  };
  return {
    get tooLarge() { return tooLarge; },
    // false: refused on its declared length, nothing to read.
    check() {
      const declared = Number(req.headers?.['content-length']);
      if (Number.isFinite(declared) && declared > limit) { refuse(); return false; }
      return true;
    },
    accept(chunk) {
      if (tooLarge) return false;
      bytes += chunk.length;
      if (bytes > limit) { refuse(); return false; }
      return true;
    },
  };
}
