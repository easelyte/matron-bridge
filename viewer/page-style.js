// Shared look for the standalone pages this server renders (secret form,
// sensitive-data shell, file viewer, link errors): the Matron palette and
// system type, light by default and dark under prefers-color-scheme. Pages
// add only their own layout on top and read colours from the custom
// properties below. Inline <style> only, no font or stylesheet fetches.
export const PAGE_CSS = `
:root { color-scheme: light dark; --page: #f7f5f0; --card: #ffffff; --sunken: #e6e4de; --text: #1b1815; --text-2: #5c574f; --line: #d8d1c5; --accent: #0a606d; --on-accent: #ffffff; --link: #0a606d; --danger: #a71c1c; --ok: #19642b; --shadow: 0 1px 3px rgba(30,28,20,.05), 0 6px 18px rgba(30,28,20,.07); --font: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; --mono: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; }
@media (prefers-color-scheme: dark) {
  :root { --page: #141a24; --card: #1c2431; --sunken: #0f141c; --text: #e6eaf1; --text-2: #afb8c6; --line: #2c3646; --accent: #6ecddc; --on-accent: #16181a; --link: #6ecddc; --danger: #ef9f9f; --ok: #74dd8d; --shadow: 0 1px 3px rgba(0,0,0,.25), 0 6px 18px rgba(0,0,0,.3); }
}
body { margin: 0; background: var(--page); color: var(--text); font-family: var(--font); line-height: 1.5; }
a { color: var(--link); }
.card { background: var(--card); border-radius: 16px; box-shadow: inset 0 0 0 1px var(--line), var(--shadow); }
.centered { display: flex; align-items: center; justify-content: center; min-height: 100vh; }
button { font: inherit; font-size: 14px; font-weight: 600; border: 0; border-radius: 11px; background: var(--accent); color: var(--on-accent); cursor: pointer; }
button:disabled { cursor: default; opacity: .5; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.danger { color: var(--danger); }
`;

const escapeText = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// A small card for a refused or expired link. `title` and `message` are
// escaped here, so callers pass plain text. `nonce` is the response's CSP
// nonce for the inline style (the viewer sends a deny-all policy otherwise).
export function renderMessagePage(title, message, nonce = null) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(title)}</title>
  <style${nonce ? ` nonce="${escapeText(nonce)}"` : ''}>${PAGE_CSS}
    .card { max-width: 420px; margin: 16px; padding: 28px; box-sizing: border-box; }
    h2 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; color: var(--text-2); font-size: 14px; overflow-wrap: anywhere; }
  </style>
</head>
<body class="centered">
  <div class="card"><h2>${escapeText(title)}</h2><p>${escapeText(message)}</p></div>
</body>
</html>`;
}
