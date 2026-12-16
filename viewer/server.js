import crypto from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import { generateSignedUrl, verifyToken, scopeFromToken, readPageToken } from '../lib/viewer-tokens.js';
import { formatSecretContextHtml, secretConversationUrl } from '../lib/secret-context.js';
import { viewerApiKey, VIEWER_KEY_HEADER_NAME } from '../lib/api-auth.js';
import { validateAndOpen, FileLinkDenied, MAX_DOWNLOAD_BYTES, MAX_PAGE_BYTES, PAGE_HEADERS, isPageFile } from '../lib/file-link-guard.js';
import { createShortLinkReader, shortLinksFile } from '../lib/short-links.js';
import { PAGE_CSS, renderMessagePage as renderSharedMessagePage } from './page-style.js';
export { generateSignedUrl, verifyToken };

// Port resolution with a legacy-name fallback: the Matrix→Matron rename left
// old .envs setting MATRIX_VIEWER_PORT, and the silent default fallback bound
// the viewer on 9803 while the Cloudflare tunnel forwarded to the configured
// port — a 502 with both services "active" (2026-08-10). Honour the stale
// name so an un-migrated .env keeps working, but warn loudly so it gets fixed.
export function resolveViewerPort(env = process.env, warn = console.warn) {
  if (env.MATRON_VIEWER_PORT) return env.MATRON_VIEWER_PORT;
  if (env.MATRIX_VIEWER_PORT) {
    warn('[viewer] MATRIX_VIEWER_PORT is the stale pre-rename name — rename it to MATRON_VIEWER_PORT in .env. Using its value for now.');
    return env.MATRIX_VIEWER_PORT;
  }
  return 9803;
}

// Express's `trust proxy`, from MATRON_VIEWER_TRUST_PROXY. Behind a tunnel or
// reverse proxy every visitor arrives as the proxy's address, so the rate
// limits would be one shared budget; a proxied deployment therefore names the
// proxy it trusts: `loopback` for a tunnel daemon or proxy on this host
// (cloudflared, nginx), a hop count, or a comma-separated list of addresses or
// subnets. The rate limiters key on req.ip, which is then the client address
// the trusted proxy forwarded. There is deliberately no "trust everything"
// value: Express's `true` takes the left-most X-Forwarded-For entry, which the
// client writes, so anyone could pick their own address and step round the
// limits. `on`/`true`/`yes` therefore leave trust proxy off and say so.
//
// Unset, the default follows the viewer's own public URL. The viewer listens
// on 127.0.0.1 only, so when VIEWER_BASE_URL (or VIEWER_PAGE_BASE_URL) is a
// public https URL, whatever publishes it reaches the viewer over loopback:
// a tunnel daemon or reverse proxy on this host. The default is then
// `loopback`. Without such a URL nothing is published and trust proxy stays
// off, so X-Forwarded-For is ignored. There is no other signal for "a tunnel
// is configured": provisioning the tunnel is outside this repository. An
// explicit `off` always wins. If the proxy in front does not set
// X-Forwarded-For, a client could pick its own rate-limit key, which costs
// little: the limits that guard token checks count only failed checks, and a
// signed token cannot be guessed anyway.
export function resolveTrustProxy(env = process.env, warn = console.warn) {
  const raw = String(env.MATRON_VIEWER_TRUST_PROXY ?? '').trim();
  if (raw === '') return hasPublicBaseUrl(env) ? 'loopback' : false;
  if (['off', 'false', 'no', '0'].includes(raw.toLowerCase())) return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (['on', 'true', 'yes'].includes(raw.toLowerCase())) {
    warn(`[viewer] MATRON_VIEWER_TRUST_PROXY=${raw} would trust any client's X-Forwarded-For; ignoring it. Use loopback, a hop count or the proxy's addresses.`);
    return false;
  }
  return raw;
}

// An https URL on a host other than this machine's own names.
function hasPublicBaseUrl(env) {
  return [env.VIEWER_BASE_URL, env.VIEWER_PAGE_BASE_URL].some((value) => {
    let url;
    try { url = new URL(String(value ?? '').trim()); } catch { return false; }
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return !(host === 'localhost' || host.endsWith('.localhost') || host === '::1'
      || host === '0.0.0.0' || /^127\./.test(host));
  });
}

const PORT = resolveViewerPort();
const SECRET = process.env.HMAC_SECRET;
const secretCorsOrigins = new Set((process.env.MATRON_VIEWER_SECRET_CORS_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => /^https?:\/\//.test(origin) && !origin.includes('*')
    && URL.canParse(origin) && new URL(origin).origin === origin));

const app = express();
app.set('trust proxy', resolveTrustProxy());
const BASE_CSP = ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"];
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': BASE_CSP.join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  next();
});

// Check the original URL because short links re-enter the router at /secret.
// Set headers before parsing and rate limiting so their errors are readable.
app.use((req, res, next) => {
  const { method } = req;
  if (!secretCorsOrigins.size || req.originalUrl.split('?', 1)[0] !== '/secret'
    || !['GET', 'POST', 'OPTIONS'].includes(method)) return next();

  res.vary('Origin');
  const origin = req.get('Origin');
  if (!secretCorsOrigins.has(origin)) return next();

  if (method === 'OPTIONS') {
    res.vary('Access-Control-Request-Method');
    res.vary('Access-Control-Request-Headers');
    const requestedMethod = req.get('Access-Control-Request-Method');
    const requestedHeaders = req.get('Access-Control-Request-Headers');
    if (requestedMethod !== 'GET' && requestedMethod !== 'POST') return next();
    if (requestedHeaders && requestedHeaders.trim().toLowerCase() !== 'content-type') return next();
    res.set('Access-Control-Allow-Methods', requestedMethod);
    if (requestedHeaders) res.set('Access-Control-Allow-Headers', 'Content-Type');
  }

  res.set({
    'Access-Control-Allow-Origin': origin,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (method === 'OPTIONS') return res.status(204).end();
  next();
});

// App-wide urlencoded parsing keeps body-parser's 100 KB default — /sensitive
// /reveal accepts urlencoded bodies too, and nothing about a secure-input form
// should widen ITS ceiling. Only POST /secret gets the bigger parser, mounted
// on the route (secretFormParser, below): a multi-line credential is
// percent-encoded on the way (every newline costs six characters, every `+`
// or `/` in a base64 blob costs three), so 100 KB put the real ceiling on a
// pasted PEM or kubeconfig at ~32 KB in the worst case. Skipping the app-wide
// parser for that one route is what makes the route-mounted one reachable —
// whichever parser runs first wins, and a 413 from this one could not be
// undone downstream.
const appFormParser = express.urlencoded({ extended: false });
const appJsonParser = express.json();
// POST /secret also takes JSON (the Matron apps' native input), and the same
// ceiling argument applies: skip BOTH app-wide parsers there so the route's
// own, bigger ones are the ones that run.
// Express matches routes case-insensitively and ignores a trailing slash, so
// `/SECRET` and `/secret/` reach the same handler and must get the same
// parsers and error handling.
const routePath = (req) => String(req.path || '').toLowerCase().replace(/\/+$/, '');
const isSecretPost = (req) => req.method === 'POST' && (routePath(req) === '/secret' || routePath(req).startsWith('/l/'));
app.use((req, res, next) => (isSecretPost(req) ? next() : appFormParser(req, res, next)));
app.use((req, res, next) => (isSecretPost(req) ? next() : appJsonParser(req, res, next)));

// Rate limits. Behind a tunnel without a trusted proxy every request shares
// one address, so a limiter that counted every request would let anyone spend
// the budget with made-up tokens and lock the link's owner out. The limiters
// that guard a token check therefore count only FAILED checks: a request
// whose token verifies is skipped before it is counted, so it is never
// refused however many guesses came before it. Routes that read files also
// have a generous cap of their own on requests with a valid token, which
// bounds the disk reads a token holder can trigger; guesses never count
// toward it. In-memory store: one viewer process, and a restart resetting the
// counters is harmless.
function perMinute(limit, skip) {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: false,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    skip,
  });
}
const envLimit = (name, fallback) => parseInt(process.env[name] || fallback, 10);
const signedQueryToken = (req) => verifyToken(req.query?.token) !== null;
const signedBodyToken = (req) => verifyToken(req.body?.token) !== null;
// A token that verifies AND was minted for this route: one minted for
// another route counts as a failed check, never as a read.
const queryTokenFor = (accepts) => (req) => {
  const data = verifyToken(req.query?.token);
  return data !== null && accepts(data);
};
// Counts only requests whose token fails `isValid`.
const failedTokenLimiter = (limit, isValid) => perMinute(limit, isValid);
// Counts only requests whose token passes `isValid`.
const fileReadLimiter = (isValid) => perMinute(envLimit('FILE_READ_RATE_LIMIT', '300'), (req) => !isValid(req));

// Escape a value for interpolation into HTML text or attribute context.
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Browser-facing refusal for a missing, expired or unknown link: the same
// status and wording as before, in the shared page look.
function refuse(res, status, message) {
  return res.status(status).type('html').send(renderMessagePage(res, status === 404 ? 'Not found' : 'Link unavailable', message));
}

// Security headers. Every response gets a deny-all Content-Security-Policy,
// nosniff and a framing ban by default (an error string sent by res.send is
// text/html too). A page this server renders then replaces the policy with
// one naming exactly what that page loads, via pageSecurity(), and gets a
// fresh nonce for its own inline <style> and <script>. /page sets its own
// headers (PAGE_HEADERS in lib/file-link-guard.js) over these. The defaults
// themselves are set first thing, near the top of the file.

// Sets the policy for one rendered page and returns the nonce its inline
// <style> and <script> elements carry. `scripts` and `styles` are extra
// sources (exact URLs); `connect` allows fetch() to this origin; `form`
// allows a form to post to this origin.
function pageSecurity(res, { scripts = null, styles = [], connect = false, form = false } = {}) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const csp = [
    "default-src 'none'",
    ['style-src', `'nonce-${nonce}'`, ...styles].join(' '),
    scripts && ['script-src', `'nonce-${nonce}'`, ...scripts].join(' '),
    connect && "connect-src 'self'",
    "base-uri 'none'",
    `form-action ${form ? "'self'" : "'none'"}`,
    "frame-ancestors 'none'",
  ].filter(Boolean).join('; ');
  res.set('Content-Security-Policy', csp);
  return nonce;
}

// Pinned with Subresource Integrity: a changed file on the CDN is refused
// rather than run on a page that shows a token-gated file.
const HLJS_SCRIPT = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js';
const HLJS_SCRIPT_SRI = 'sha384-F/bZzf7p3Joyp5psL90p/p89AZJsndkSoGwRpXcZhleCWhd8SnRuoYo4d0yirjJp';
const HLJS_STYLE_LIGHT = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css';
const HLJS_STYLE_LIGHT_SRI = 'sha384-eFTL69TLRZTkNfYZOLM+G04821K1qZao/4QLJbet1pP4tcF+fdXq/9CdqAbWRl/L';
const HLJS_STYLE = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css';
const HLJS_STYLE_SRI = 'sha384-wH75j6z1lH97ZOpMOInqhgKzFkAInZPPSPlZpYKYTOqsaizPvhQZmAtLcPKXpLyH';

// A plain message page (refused links, errors on the secret form) in the
// shared page look, its inline style under this response's nonce.
function renderMessagePage(res, title, message) {
  return renderSharedMessagePage(title, message, pageSecurity(res));
}

// Syntax highlighting via highlight.js CDN
function renderHtml(filename, content, nonce) {
  const escaped = escapeHtml(content);

  // Only [A-Za-z0-9_-] extensions make sense as a highlight.js language
  // class; anything else is dropped rather than interpolated into HTML.
  const ext = path.extname(filename).slice(1).replace(/[^A-Za-z0-9_-]/g, '');
  const langClass = ext ? `language-${ext}` : '';
  const safeFilename = escapeHtml(filename);

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeFilename}</title>
  <link rel="stylesheet" href="${HLJS_STYLE_LIGHT}" integrity="${HLJS_STYLE_LIGHT_SRI}" crossorigin="anonymous" media="(prefers-color-scheme: light)">
  <link rel="stylesheet" href="${HLJS_STYLE}" integrity="${HLJS_STYLE_SRI}" crossorigin="anonymous" media="(prefers-color-scheme: dark)">
  <style nonce="${nonce}">${PAGE_CSS}
    .header { padding: 12px 20px; background: var(--card); border-bottom: 1px solid var(--line); font-size: 14px; }
    .filename { font-weight: 600; }
    pre { margin: 0; padding: 16px 20px; overflow-x: auto; }
    code { font-family: var(--mono); font-size: 13px; line-height: 1.5; }
    pre code.hljs { background: transparent; color: var(--text); }
  </style>
</head>
<body>
  <div class="header"><span class="filename">${safeFilename}</span></div>
  <pre><code class="${langClass}">${escaped}</code></pre>
  <script src="${HLJS_SCRIPT}" integrity="${HLJS_SCRIPT_SRI}" crossorigin="anonymous" nonce="${nonce}"></script>
  <script nonce="${nonce}">hljs.highlightAll();</script>
</body>
</html>`;
}

// Two shapes, chosen by the signed token. A masked single-line
// field is right for an API key and wrong for a PEM or a service-account JSON:
// the browser strips nothing, but a password input cannot hold a newline at
// all, so a multi-line credential pasted into one arrives mangled or truncated.
// `multiline` therefore travels in the link payload, signed like everything
// else — the holder of a single-line link cannot flip it.
//
// NOTE (HTML spec, "textarea wrapping transformation"): a browser normalises a
// textarea's submitted value to CRLF line endings, so what the user pasted is
// unrecoverable by the time it is posted. The value still travels from here to
// the bridge byte-for-byte — the CRLF→LF conversion happens once, on the
// bridge's submit path (lib/secret-requests.js normalizeLineEndings), so every
// client of that API writes the same bytes. The form says so below.
function renderSecretForm(nonce, label, token, multiline = false, context = '', convoId = null) {
  const origin = secretConversationUrl(convoId);
  const field = multiline
    ? '<textarea name="value" rows="12" spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Paste value here..." autofocus required></textarea>'
    : '<input type="password" name="value" placeholder="Paste secret here..." autocomplete="off" autofocus required>';
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Enter Secret</title>
  <style nonce="${nonce}">${PAGE_CSS}
    body { display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { padding: 28px; max-width: 544px; width: 100%; box-sizing: border-box; margin: 16px; }
    .card.wide { max-width: 760px; }
    h2 { margin: 0 0 8px; font-size: 18px; }
    .label { color: var(--text-2); margin-bottom: 20px; font-size: 14px; }
    .origin { margin-bottom: 20px; font-size: 14px; line-height: 1.5; }
    .origin .note { margin-top: 4px; }
    .context { margin-bottom: 20px; padding: 12px; border: 1px solid var(--line); border-radius: 10px; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
    .context-heading { font-weight: 600; }
    .context-text { margin-top: 8px; white-space: pre-wrap; }
    input[type="password"], textarea { width: 100%; padding: 10px 12px; background: var(--page); border: 1px solid var(--line); border-radius: 11px; color: var(--text); font-family: var(--mono); font-size: 14px; box-sizing: border-box; }
    input[type="password"]:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 28%, transparent); }
    textarea { resize: vertical; white-space: pre; overflow-wrap: normal; overflow-x: auto; }
    button { margin-top: 16px; padding: 10px 24px; width: 100%; }
    .note { margin-top: 12px; font-size: 12px; color: var(--text-2); }
  </style>
</head>
<body>
  <div class="card${multiline ? ' wide' : ''}">
    <h2>🔐 Enter Secret</h2>
    <div class="label">${escapeHtml(label)}</div>
    ${origin
      ? `<div class="origin"><a href="${origin}" rel="noreferrer">Open originating conversation</a><div class="note">Source supplied by the bridge. Review the request in Matron before sharing a credential.</div></div>`
      : '<div class="origin note">This older request has no conversation link. Check it in Matron before sharing a credential.</div>'}
    ${context ? `<div class="context"><div class="context-heading">Agent’s explanation</div><div class="note">The bridge has not verified these claims or permissions.</div><div class="context-text">${formatSecretContextHtml(context)}</div></div>` : ''}
    <form method="POST" action="/secret">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      ${field}
      <button type="submit">Submit</button>
    </form>
    <div class="note">This value will be written to a secure file and auto-deleted after 1 hour. It will not appear in chat.${multiline ? ' Line endings are saved as LF.' : ''}</div>
  </div>
</body>
</html>`;
}

function renderSecretSuccess(nonce) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Secret Submitted</title>
  <style nonce="${nonce}">${PAGE_CSS}
    body { display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { text-align: center; padding: 40px; margin: 16px; }
    h2 { margin-top: 0; color: var(--ok); }
    p { margin-bottom: 0; color: var(--text-2); }
  </style>
</head>
<body>
  <div class="card">
    <h2>✅ Secret submitted</h2>
    <p>The secret has been securely saved. You can close this tab.</p>
  </div>
</body>
</html>`;
}

// Resolve the name the browser saves sensitive content under. Explicit
// filename wins; otherwise a filename-looking token in the label; otherwise
// a label slug. Always reduced to a safe basename (no separators, no leading
// dot) — the value comes from the bridge API but ends up in an <a download>
// attribute and on the user's disk.
export function sensitiveFilename(label, filename) {
  const sanitize = (name) =>
    String(name).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+/, '').slice(0, 128);
  if (filename) {
    const clean = sanitize(filename);
    if (clean) return clean;
  }
  const inLabel = String(label ?? '').match(/[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/);
  if (inLabel) {
    const clean = sanitize(inLabel[0]);
    if (clean) return clean;
  }
  const slug = String(label ?? '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || 'sensitive-data'}.txt`;
}

// Shell page for one-time sensitive data. Deliberately contains NO secret:
// browsers, Safe Browsing, and chat URL previewers all GET links before or
// as the user clicks them, and with a one-time store the prefetch used to BE
// the view ("already been viewed" before the user ever saw it). The secret
// only moves on POST /sensitive/reveal, which nothing automated sends —
// mode 'view' shows it in-page, mode 'download' saves it straight to a file.
function renderSensitiveShell(nonce, label, token, mode, oneTime = true) {
  const labelEscaped = escapeHtml(label);
  const tokenJson = scriptJsonString(token);
  const modeJson = scriptJsonString(mode);
  // Must agree with what the chat notification promised: a share created with
  // one_time:false stays usable until it expires, and telling the user it is
  // one-time makes them treat a live secret as spent.
  const warning = oneTime
    ? '⚠️ This is a one-time link.'
    : '⚠️ This link can be used more than once, until it expires.';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${labelEscaped}</title>
  <style nonce="${nonce}">${PAGE_CSS}
    body { padding: 20px; }
    .header { padding: 20px; margin-bottom: 20px; }
    .label { font-size: 18px; font-weight: 600; margin-bottom: 8px; }
    .warning { color: var(--danger); font-size: 13px; display: flex; align-items: center; gap: 8px; }
    .note { color: var(--text-2); font-size: 13px; margin-top: 8px; }
    .content { padding: 20px; position: relative; }
    .content pre { margin: 0; font-family: var(--mono); font-size: 14px; line-height: 1.6; white-space: pre-wrap; word-wrap: break-word; }
    .btns { position: absolute; top: 12px; right: 12px; display: flex; gap: 8px; }
    button { padding: 10px 24px; }
    .btns button { padding: 6px 12px; font-size: 12px; font-weight: 500; }
    .btns button.copied { background: var(--ok); color: var(--page); }
    .dl-btn { background: var(--sunken) !important; color: var(--text) !important; box-shadow: inset 0 0 0 1px var(--line); }
    .error { color: var(--danger); }
  </style>
</head>
<body>
  <div class="header card">
    <div class="label">🔐 ${labelEscaped}</div>
    <div class="warning">${warning}</div>
    <div class="note">Nothing has been revealed yet — the data is fetched only when you press the button below.</div>
  </div>
  <div class="content card" id="box">
    <button id="go"></button>
  </div>
  <script nonce="${nonce}">
    const TOKEN = ${tokenJson};
    const MODE = ${modeJson};
    const box = document.getElementById('box');
    const go = document.getElementById('go');
    go.textContent = MODE === 'download' ? 'Download' : 'Reveal';

    function saveBlob(content, filename) {
      const blob = new Blob([content], { type: 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(a.href);
    }

    function showRevealed(data) {
      box.textContent = '';
      const btns = document.createElement('div');
      btns.className = 'btns';
      const dl = document.createElement('button');
      dl.className = 'dl-btn';
      dl.textContent = 'Download';
      dl.onclick = () => saveBlob(data.content, data.filename);
      const cp = document.createElement('button');
      cp.className = 'copy-btn';
      cp.textContent = 'Copy';
      cp.onclick = () => navigator.clipboard.writeText(data.content).then(() => {
        cp.textContent = 'Copied!';
        cp.classList.add('copied');
        setTimeout(() => { cp.textContent = 'Copy'; cp.classList.remove('copied'); }, 2000);
      });
      btns.append(dl, cp);
      const pre = document.createElement('pre');
      pre.textContent = data.content;
      box.append(btns, pre);
    }

    go.onclick = async () => {
      go.disabled = true;
      try {
        const res = await fetch('/sensitive/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN }),
        });
        const data = await res.json();
        if (!res.ok) {
          box.textContent = '';
          const p = document.createElement('p');
          p.className = 'error';
          p.textContent = '⚠️ ' + (data.error || 'Failed to retrieve the data');
          box.append(p);
          return;
        }
        if (MODE === 'download') {
          saveBlob(data.content, data.filename);
          box.textContent = 'Saved as ' + data.filename + '. You can close this tab.';
        } else {
          showRevealed(data);
        }
      } catch (e) {
        go.disabled = false;
        alert('Failed to retrieve the data: ' + e.message);
      }
    };
  </script>
</body>
</html>`;
}

// /view had no limit of its own; a token guesser now spends a budget here
// too, apart from the download one.
const viewToken = queryTokenFor((d) => typeof d.path === 'string' && d.dl !== true && d.page !== true);
const viewLimiter = failedTokenLimiter(envLimit('DOWNLOAD_RATE_LIMIT', '30'), viewToken);
const viewReadLimiter = fileReadLimiter(viewToken);

app.get('/view', viewLimiter, viewReadLimiter, async (req, res) => {
  const { token } = req.query;
  if (!token) return refuse(res, 400, 'Missing token');

  const data = verifyToken(token);
  // Page and download tokens are minted for their own routes only.
  if (!data || data.dl === true || data.page === true) return refuse(res, 403, 'Invalid or expired token');

  try {
    // Serve-time boundary (lib/file-link-guard.js): fd-pinned symlink,
    // sensitivity, workdir-containment, and size checks. Legacy tokens
    // without a workdir still get everything but containment. Every
    // rejection — denied, missing, oversize — is a uniform 404 so the
    // response leaks nothing about why.
    const { content, realPath } = await validateAndOpen(data.path, scopeFromToken(data));
    const nonce = pageSecurity(res, { scripts: [HLJS_SCRIPT], styles: [HLJS_STYLE_LIGHT, HLJS_STYLE] });
    res.type('html').send(renderHtml(path.basename(realPath), content.toString('utf-8'), nonce));
  } catch (err) {
    if (!(err instanceof FileLinkDenied)) console.error('Error reading file:', err);
    refuse(res, 404, 'File not found');
  }
});

// Failed token checks on /download, and on the sensitive-link shell pages
// (sensitiveShellLimiter, below), each on a counter of its own.
const downloadToken = queryTokenFor((d) => typeof d.path === 'string' && d.dl === true);
const downloadLimiter = failedTokenLimiter(envLimit('DOWNLOAD_RATE_LIMIT', '30'), downloadToken);
const downloadReadLimiter = fileReadLimiter(downloadToken);

app.get('/download', downloadLimiter, downloadReadLimiter, async (req, res) => {
  const { token } = req.query;
  if (!token) return refuse(res, 400, 'Missing token');

  const data = verifyToken(token);
  // dl is the route discriminator — a /view token must not turn into a raw
  // download with the larger size budget just by switching the path.
  if (!data || data.dl !== true) return refuse(res, 403, 'Invalid or expired token');

  try {
    const { content, realPath } = await validateAndOpen(data.path, {
      ...scopeFromToken(data),
      maxBytes: MAX_DOWNLOAD_BYTES,
    });
    // Keep the header a plain quoted ASCII token: strip anything that could
    // splice the header or escape the quotes.
    const name = path.basename(realPath).replace(/[^A-Za-z0-9._ -]/g, '_');
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${name}"`);
    res.send(content);
  } catch (err) {
    if (!(err instanceof FileLinkDenied)) console.error('Error reading file:', err);
    refuse(res, 404, 'File not found');
  }
});

// Own budgets: a page link lives for days and is opened during screen
// shares, so a burst of shell or download traffic must not 429 it (and vice
// versa).
const signedPageToken = (req) => readPageToken(req.query?.token) !== null;
const pageLimiter = failedTokenLimiter(envLimit('PAGE_RATE_LIMIT', '60'), signedPageToken);
const pageReadLimiter = fileReadLimiter(signedPageToken);

// Renders an agent-written HTML file as a web page. The file is served
// verbatim, so everything rests on PAGE_HEADERS (lib/file-link-guard.js):
// the CSP sandbox puts the page in an opaque origin of its own, away from
// the secret and sensitive-data routes this origin also serves. The usual
// serve-time guards run on every open, so the link always shows the current
// file and never anything outside the workdir or sensitive-named.
app.get('/page', pageLimiter, pageReadLimiter, async (req, res) => {
  const { token } = req.query;
  if (!token) return refuse(res, 400, 'Missing token');

  // The path and workdir are sealed inside the token (lib/viewer-tokens.js).
  const data = readPageToken(token);
  if (!data) return refuse(res, 403, 'Invalid or expired token');

  try {
    if (!isPageFile(data.path)) throw new FileLinkDenied('not-html');
    const { content } = await validateAndOpen(data.path, {
      ...scopeFromToken(data),
      maxBytes: MAX_PAGE_BYTES,
    });
    res.set(PAGE_HEADERS);
    res.send(content);
  } catch (err) {
    if (!(err instanceof FileLinkDenied)) console.error('Error reading page:', err);
    refuse(res, 404, 'File not found');
  }
});

const BRIDGE_API_PORT = process.env.MATRON_BRIDGE_API_PORT || 9802;
// The bridge's loopback API takes the viewer by a key derived from the HMAC
// secret both services share (lib/api-auth.js).
const bridgeAuth = () => {
  const key = viewerApiKey(SECRET || '');
  return key ? { [VIEWER_KEY_HEADER_NAME]: key } : {};
};

// The Matron apps answer a secret request with a native input instead of this
// page. They ask for JSON (`Accept: application/json`) on the same routes, the
// short link included, so every check on the token applies unchanged. A
// browser never sends that header first, so the form is untouched.
const wantsJson = (req) => /^application\/json\b/i.test(String(req.get('accept') || ''));

function secretJsonError(res, status, code, error) {
  return res.status(status).json({ code, error });
}

// Is the request still open on the bridge? true / false, or null when the
// bridge cannot be asked (the app then lets the user try, and the submit
// gives the definite answer).
async function secretStillPending(secretId) {
  try {
    const resp = await fetch(`http://127.0.0.1:${BRIDGE_API_PORT}/secret/${encodeURIComponent(String(secretId))}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bridgeAuth() },
      body: '{}',
    });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    return typeof body?.pending === 'boolean' ? body.pending : null;
  } catch {
    return null;
  }
}

// Opening the request (the form, or its JSON for the apps) has its own
// failure budget, apart from the submit's.
const secretReadLimiter = failedTokenLimiter(envLimit('SECRET_READ_RATE_LIMIT', '60'), signedQueryToken);

app.get('/secret', secretReadLimiter, async (req, res) => {
  const json = wantsJson(req);
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const { token } = req.query;
  if (!token) return json ? secretJsonError(res, 400, 'missing_token', 'Missing token') : refuse(res, 400, 'Missing token');

  const data = verifyToken(token);
  if (!data) return json ? secretJsonError(res, 403, 'expired', 'This link has expired or is not valid') : refuse(res, 403, 'Invalid or expired token');
  if (!data.secretId || !data.label) return json ? secretJsonError(res, 400, 'invalid_token', 'Invalid secret token') : refuse(res, 400, 'Invalid secret token');

  if (json) {
    // Already answered (here, in a browser, or on another device): say so
    // before the user types anything.
    if (await secretStillPending(data.secretId) === false) {
      return secretJsonError(res, 409, 'answered', 'This secret has already been submitted');
    }
    // The token is what the app posts back. The HTML form carries it in its
    // body the same way: whoever can read this response already holds the
    // link, and the link grants exactly what the token does.
    return res.json({
      token,
      label: data.label,
      multiline: data.multiline === true,
      context: typeof data.context === 'string' ? data.context : null,
      conversation_url: secretConversationUrl(data.convoId) || null,
      expires_at: Number.isFinite(data.exp) ? data.exp * 1000 : null,
    });
  }
  res.type('html').send(renderSecretForm(pageSecurity(res, { form: true }), data.label, token, data.multiline === true, data.context, data.convoId));
});

// The secure-input POST's own failure budget and its own parser. A secret
// link lives 24 h rather than 15 min, so a token guesser has a long window
// here, and the budget must not be one a guesser can spend for the user:
// the parsers run first so the limiter can see the token and count only
// submissions whose token fails to verify.
const secretLimiter = failedTokenLimiter(envLimit('SECRET_RATE_LIMIT', '30'), signedBodyToken);
const secretFormParser = express.urlencoded({ extended: false, limit: '512kb' });
const secretJsonParser = express.json({ limit: '512kb' });

// What to tell the user when the bridge refuses a submission. A client
// error's reason is passed on (the page escapes it). A server error's message
// is the bridge's own exception text, which can name where secrets are kept,
// so it gets a fixed message instead.
async function submitFailureReason(resp) {
  const reason = resp.status < 500
    ? await resp.json().then((b) => (typeof b?.error === 'string' ? b.error : null)).catch(() => null)
    : null;
  return reason || 'The bridge could not save the secret. Try again.';
}

app.post('/secret', secretFormParser, secretJsonParser, secretLimiter, async (req, res) => {
  const json = wantsJson(req);
  const { token, value } = req.body || {};
  // An empty submission is the only rejected value: everything else — leading
  // spaces, a trailing newline, CRLF — is forwarded byte-for-byte, because a
  // credential is not text to be tidied up.
  if (!token || typeof value !== 'string' || value === '') {
    return json ? secretJsonError(res, 400, 'missing_value', 'Missing token or value') : refuse(res, 400, 'Missing token or value');
  }

  const data = verifyToken(token);
  if (!data) return json ? secretJsonError(res, 403, 'expired', 'This link has expired or is not valid') : refuse(res, 403, 'Invalid or expired token');
  if (!data.secretId) return json ? secretJsonError(res, 400, 'invalid_token', 'Invalid secret token') : refuse(res, 400, 'Invalid secret token');

  try {
    const resp = await fetch(`http://127.0.0.1:${BRIDGE_API_PORT}/secret/${encodeURIComponent(String(data.secretId))}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bridgeAuth() },
      body: JSON.stringify({ value }),
    });

    if (json) {
      // Never forward the bridge's body: on success it names the file the
      // value was written to, which the app has no use for.
      if (resp.ok) return res.json({ ok: true });
      // 404 from the bridge: not pending any more. The token is valid (checked
      // above), so it was answered already, here or on another device.
      if (resp.status === 404) return secretJsonError(res, 409, 'answered', 'This secret has already been submitted');
      return secretJsonError(res, resp.status >= 400 && resp.status < 600 ? resp.status : 502, 'failed', await submitFailureReason(resp));
    }

    if (!resp.ok) {
      return res.status(resp.status).type('html').send(renderMessagePage(res, 'Submission failed', await submitFailureReason(resp)));
    }

    res.type('html').send(renderSecretSuccess(pageSecurity(res)));
  } catch {
    console.error('[viewer] secret submission failed: bridge API error');
    if (json) return secretJsonError(res, 502, 'unreachable', 'Failed to reach bridge API');
    refuse(res, 500, 'Failed to reach bridge API');
  }
});

// A submission past the body-parser ceiling would otherwise render Express's
// default error page — a stack trace, and no hint that the value was simply
// too big. Scoped to /secret so no other route's error handling changes.
// The error carries no part of the body, so nothing sensitive is logged.
app.use((err, req, res, next) => {
  if (!isSecretPost(req)) return next(err);
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    console.warn('[viewer] secret submission rejected: body too large');
    if (wantsJson(req)) return secretJsonError(res, 413, 'too_large', 'That value is bigger than the bridge accepts');
    return res.status(413).type('html').send(renderMessagePage(res, 'Too large',
      'That value is bigger than this form accepts. Go back and submit a smaller one, or hand the agent a file path instead.'));
  }
  // Malformed JSON. Node's parse error quotes the start of the body, and the
  // body is the secret, so this must never reach Express's default handler
  // (which logs the error) or the response.
  if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
    console.warn('[viewer] secret submission rejected: unreadable body');
    if (wantsJson(req)) return secretJsonError(res, 400, 'bad_body', 'The submission could not be read');
    return refuse(res, 400, 'Missing token or value');
  }
  return next(err);
});

// Both sensitive GET routes serve only the no-secret shell page — the GET
// must be safe to repeat (prefetchers, Safe Browsing, URL previewers), so the
// one-time consumption happens exclusively in POST /sensitive/reveal below.
// They still answer "is this token valid?" though, so they stay rate-limited
// on the same failure budget size as /download: a guesser must not get
// unlimited probes just because this particular reply is only a shell page.
// A valid token is never counted.
const sensitiveShellLimiter = failedTokenLimiter(
  envLimit('DOWNLOAD_RATE_LIMIT', '30'),
  queryTokenFor((d) => Boolean(d.sensitiveId && d.label)),
);

app.get('/sensitive', sensitiveShellLimiter, (req, res) => {
  const { token } = req.query;
  if (!token) return refuse(res, 400, 'Missing token');

  const data = verifyToken(token);
  const json = wantsJson(req);
  if (!data) return json ? secretJsonError(res, 403, 'expired', 'This link has expired or is not valid') : refuse(res, 403, 'Invalid or expired token');
  if (!data.sensitiveId || !data.label) return json ? secretJsonError(res, 400, 'invalid_token', 'Invalid sensitive data token') : refuse(res, 400, 'Invalid sensitive data token');

  // The Matron apps read a Face ID share's details as JSON, then post a
  // signed View tap to /sensitive/reveal. Nothing secret is in this answer:
  // whoever can read it already holds the link.
  if (json) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return res.json({
      token,
      label: data.label,
      approval_required: data.ap === true,
      one_time: data.ot !== false,
      expires_at: Number.isFinite(data.exp) ? data.exp * 1000 : null,
    });
  }
  if (data.ap === true) return res.type('html').send(renderAppOnlyPage(pageSecurity(res), data.label));
  res.type('html').send(renderSensitiveShell(pageSecurity(res, { scripts: [], connect: true }), data.label, token, 'view', data.ot !== false));
});

// A Face ID share in a browser: there is nothing to press here.
function renderAppOnlyPage(nonce, label) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Open in the Matron app</title>
  <style nonce="${nonce}">
    body { margin: 0; background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .box { max-width: 420px; padding: 24px; }
    h2 { margin-top: 0; }
  </style>
</head>
<body>
  <div class="box">
    <h2>🔐 ${escapeHtml(label)}</h2>
    <p>This secret opens only in the Matron app, with Face ID or Touch ID.</p>
    <p>Open its <strong>View secret</strong> card in the tracker on your iPhone or Mac.</p>
  </div>
</body>
</html>`;
}

// Direct-download variant: same shell, but the click saves straight to a file
// instead of rendering the content. Requires dl:true in the token (same
// discriminator pattern as /view vs /download) so the two link flavours stay
// distinct in chat even though both now land on a click-through page.
app.get('/sensitive-download', sensitiveShellLimiter, (req, res) => {
  const { token } = req.query;
  if (!token) return refuse(res, 400, 'Missing token');

  const data = verifyToken(token);
  if (!data || data.dl !== true || !data.sensitiveId || !data.label) {
    return refuse(res, 403, 'Invalid or expired token');
  }

  if (data.ap === true) return res.type('html').send(renderAppOnlyPage(pageSecurity(res), data.label));
  res.type('html').send(renderSensitiveShell(pageSecurity(res, { scripts: [], connect: true }), data.label, token, 'download', data.ot !== false));
});

// Own failure budget, apart from the shell GETs'.
const revealLimiter = failedTokenLimiter(envLimit('REVEAL_RATE_LIMIT', '30'), signedBodyToken);

// The only place the secret actually moves. POST-only so nothing automated
// triggers it (link previewers and browser prefetch send GETs); called by the
// shell page's button handler. Accepts both token flavours. Responds JSON —
// the shell renders content/errors client-side via textContent.
app.post('/sensitive/reveal', revealLimiter, async (req, res) => {
  const { token } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Missing token' });

  const data = verifyToken(token);
  if (!data || !data.sensitiveId) {
    return res.status(403).json({ error: 'Invalid or expired token', code: 'expired' });
  }

  // One way to the bridge for every share. The bridge decides whether this
  // share needs a signed View tap from the Matron app (a Face ID share) and
  // checks it; the viewer passes `approval` on and decides nothing.
  const { approval } = req.body || {};
  try {
    const resp = await fetch(`http://127.0.0.1:${BRIDGE_API_PORT}/sensitive/${encodeURIComponent(String(data.sensitiveId))}/reveal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bridgeAuth() },
      body: JSON.stringify({ approval: approval ?? null }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return res.status(resp.status).json({ error: typeof body.error === 'string' ? body.error : 'Unknown error', ...(typeof body.code === 'string' ? { code: body.code } : {}) });
    }
    // sensitiveFilename output is [A-Za-z0-9._-] only — safe for the client
    // to hand to the browser's download attribute.
    res.json({ label: body.label, content: body.content, filename: sensitiveFilename(body.label, body.filename) });
  } catch (err) {
    console.error('Sensitive data fetch error:', err?.message ?? err);
    res.status(502).json({ error: 'Failed to reach bridge API', code: 'unreachable' });
  }
});

function scriptJsonString(value) {
  return JSON.stringify(String(value)).replace(/[<>&\u2028\u2029]/g, char => {
    switch (char) {
      case '<': return '\\u003c';
      case '>': return '\\u003e';
      case '&': return '\\u0026';
      case '\u2028': return '\\u2028';
      case '\u2029': return '\\u2029';
      default: return char;
    }
  });
}

// Short links (lib/short-links.js): /l/<code>, minted by the bridge for page,
// sensitive-data and secret-request links. The code is looked up in the store
// the bridge writes, and the request is then dispatched, in this process, to
// the route the code was minted for with its token, exactly as if the long
// link had been opened. Nothing is redirected, so the long token never
// reaches the address bar, the history or a Referer; every check on the token
// (signature, expiry, route flag, the bridge's one-time consumption) and the
// route's own rate limit apply unchanged. The secret form and the sensitive
// shell carry the token in their page body as they always have; a code and
// its token grant exactly the same access, so that body tells the code's
// holder nothing new. An unknown, malformed, expired or pruned code gets the
// expired-token answer, so a reply never tells whether a code ever existed.
// Failed lookups have their own budget on top of the route's: it is the one
// a code guesser spends. A code that resolves is never counted.
const shortLinks = createShortLinkReader({ file: shortLinksFile() });
const shortLinkLimiter = failedTokenLimiter(
  envLimit('SHORT_LINK_RATE_LIMIT', '120'),
  (req) => shortLinks.resolve(req.params?.code) !== null,
);

app.get('/l/:code', shortLinkLimiter, (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const entry = shortLinks.resolve(req.params.code);
  if (!entry) {
    // The apps ask for JSON, and the long link answers them in JSON.
    if (wantsJson(req)) return secretJsonError(res, 403, 'expired', 'This link has expired or is not valid');
    return refuse(res, 403, 'Invalid or expired token');
  }
  req.url = `/${entry.route}?token=${encodeURIComponent(entry.token)}`;
  return app.router.handle(req, res, next);
});

// The Matron apps post a secret back to the link they opened, short or long.
// Only a secret-request code takes a POST; anything else gets the same
// answer as an unknown code. The route then checks the token in the body
// exactly as it does for the long link.
app.post('/l/:code', shortLinkLimiter, (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const entry = shortLinks.resolve(req.params.code);
  if (!entry || entry.route !== 'secret') {
    if (wantsJson(req)) return secretJsonError(res, 403, 'expired', 'This link has expired or is not valid');
    return refuse(res, 403, 'Invalid or expired token');
  }
  req.url = '/secret';
  return app.router.handle(req, res, next);
});

app.get('/health', (req, res) => res.send('ok'));

export { app };
export function startServer(port = PORT) {
  if (!SECRET) {
    console.error('HMAC_SECRET env var is required');
    process.exit(1);
  }
  const httpServer = app.listen(port, '127.0.0.1', () => {
    const addr = httpServer.address();
    const actualPort = addr && typeof addr === 'object' ? addr.port : port;
    console.log(`Code file viewer listening on 127.0.0.1:${actualPort}`);
  });
  return httpServer;
}
