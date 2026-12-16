// Viewer links are bearer capabilities, even when they look like ordinary
// prose. Agent read routes must not hand another session a reveal/submit link.
// Match by route rather than hostname: other sessions may use other viewers.
export const HIDDEN_VIEWER_LINK = '[private viewer link hidden]';

function privateRoute(url) {
  let decoded = url.replace(/[\t\r\n]/g, '');
  // Read results can contain serialized JSON inside a JSON string, or a
  // viewer link nested in another URL's query/fragment. Inspect the whole
  // token, not just the outer URL's pathname. Normalization is detection
  // only: unrelated prose is returned byte-for-byte.
  for (let i = 0; i < 4; i++) {
    const next = decoded.replace(/\\u00([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/[\t\r\n]/g, '');
    if (next === decoded) break;
    decoded = next;
  }
  // WHATWG URL parsing removes these ASCII controls before resolving paths.
  decoded = decoded.replace(/[\t\r\n]/g, '').replace(/\\/g, '/');
  return /\/(?:l|secret|sensitive(?:-download)?)(?:[/?#]|$)/i.test(decoded);
}

export function redactViewerLinks(text) {
  // JSON is decoded before this function runs; Markdown, HTML, quoted URLs
  // and scheme-relative links are all ordinary strings at this boundary.
  // Tabs/newlines/CR can occur inside a browser-usable URL: keep them in the
  // candidate until canonicalization, so they cannot split off its token.
  // This deliberately withholds adjacent newline/tab-separated words too:
  // without a hard delimiter they may be part of that same capability.
  return text.replace(/(?:[^\s<>"'`]|[\t\r\n])+/g,
    url => privateRoute(url) ? HIDDEN_VIEWER_LINK : url);
}

export function redactViewerLinkFields(value) {
  if (typeof value === 'string') return redactViewerLinks(value);
  if (Array.isArray(value)) return value.map(redactViewerLinkFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [redactViewerLinks(key), redactViewerLinkFields(item)]));
  }
  return value;
}

// Reject non-JSON instead of forwarding an unchecked HTML/error body. Preserve
// unchanged JSON byte-for-byte for the framing layer and existing clients.
export function redactViewerLinksInJson(raw) {
  const parsed = JSON.parse(raw);
  const safe = redactViewerLinkFields(parsed);
  return JSON.stringify(parsed) === JSON.stringify(safe) ? raw : JSON.stringify(safe);
}
