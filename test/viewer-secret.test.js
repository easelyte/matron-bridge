import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';

// The secure-input form. Two shapes now: the masked single-line
// field, and a textarea for `multiline: true` requests (a PEM, a service
// account JSON). The value is the whole point of the page, so the only thing
// asserted about it is that it reaches the bridge API byte-for-byte —
// newlines included. Stubs the bridge API and drives the real viewer server,
// mirroring test/viewer-sensitive.test.js.
//
// No real secret appears anywhere here: DUMMY is a fixed non-secret string.
const DUMMY = 'dummy-value-not-a-secret';
const WEB_ORIGIN = 'https://app.example.com';
const PREVIEW_ORIGIN = 'https://preview.example.com:8443';

let server, port, corsServer, corsUrl, apiServer, apiPort;
let apiResponse; // set per-test: { status, body }
let stateResponse; // what the bridge says to /secret/:id/state
let apiRequests; // [{ url, body }] — what the viewer forwarded

function secretToken(payload, { secret = 'test-secret', expIn = 60 } = {}) {
  const body = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + expIn,
    ...payload,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

beforeAll(async () => {
  apiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      apiRequests.push({ url: req.url, body: raw, viewerKey: req.headers['x-matron-viewer-key'] ?? null });
      const reply = req.url.endsWith('/state') ? stateResponse : apiResponse;
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise(r => apiServer.listen(0, '127.0.0.1', r));
  apiPort = apiServer.address().port;

  process.env.HMAC_SECRET = 'test-secret';
  process.env.MATRON_BRIDGE_API_PORT = String(apiPort);
  server = await startViewer();
  port = server.address().port;
  corsServer = await startViewer(` ${WEB_ORIGIN}, ${PREVIEW_ORIGIN}, *, null, https://*.example.com`);
  corsUrl = `http://${corsServer.address().address}:${corsServer.address().port}/secret`;
});

async function startViewer(origins) {
  vi.resetModules();
  vi.stubEnv('MATRON_VIEWER_SECRET_CORS_ORIGINS', origins);
  try {
    const { startServer } = await import('../viewer/server.js');
    const viewer = startServer(0);
    await new Promise(r => viewer.on('listening', r));
    return viewer;
  } finally {
    vi.unstubAllEnvs();
  }
}

afterAll(() => {
  server?.close();
  corsServer?.close();
  apiServer?.close();
});

beforeEach(() => {
  apiRequests = [];
  apiResponse = { status: 200, body: { ok: true, path: '/home/u/.secrets/sec-1.txt' } };
  stateResponse = { status: 200, body: { pending: true } };
});

function preflight(url, origin, method = 'POST', headers = 'content-type') {
  return fetch(url, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': method,
      ...(headers ? { 'Access-Control-Request-Headers': headers } : {}),
    },
  });
}

function expectCors(res, origin) {
  expect(res.headers.get('access-control-allow-origin')).toBe(origin);
  expect(res.headers.get('vary')).toMatch(/\bOrigin\b/i);
  expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
}

function expectNoCors(res) {
  expect([...res.headers.keys()].filter((name) => name.startsWith('access-control-'))).toEqual([]);
}

describe('cross-origin secret requests', () => {
  it('preflights and answers JSON GET and POST on the same long link', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'Deploy key' });
    const url = `${corsUrl}?token=${encodeURIComponent(token)}`;
    const options = await preflight(url, WEB_ORIGIN);
    expect(options.status).toBe(204);
    expectCors(options, WEB_ORIGIN);
    expect(options.headers.get('access-control-allow-methods')).toBe('POST');
    expect(options.headers.get('access-control-allow-headers')).toBe('Content-Type');
    expect(apiRequests).toEqual([]);

    const getOptions = await preflight(url, PREVIEW_ORIGIN, 'GET', '');
    expect(getOptions.status).toBe(204);
    expectCors(getOptions, PREVIEW_ORIGIN);
    expect(getOptions.headers.get('access-control-allow-methods')).toBe('GET');
    expect(getOptions.headers.get('access-control-allow-headers')).toBeNull();

    const headers = { Accept: 'application/json', Origin: WEB_ORIGIN };
    const metadata = await fetch(url, { headers });
    expect(metadata.status).toBe(200);
    expectCors(metadata, WEB_ORIGIN);
    expect(await metadata.json()).toMatchObject({ token, label: 'Deploy key' });

    const submit = () => fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, value: DUMMY }),
    });
    const res = await submit();
    expect(res.status).toBe(200);
    expectCors(res, WEB_ORIGIN);
    expect(await res.json()).toEqual({ ok: true });
    expect(JSON.parse(apiRequests[1].body)).toEqual({ value: DUMMY });

    apiResponse = { status: 404, body: {} };
    const again = await submit();
    expect(again.status).toBe(409);
    expectCors(again, WEB_ORIGIN);
    expect(await again.json()).toMatchObject({ code: 'answered' });
  });

  it.each(['https://app.example.com:8443', 'https://app.example.com.example.org', 'null', 'https://*.example.com'])(
    'leaves regular HTTP behavior intact for unlisted origin %s', async (origin) => {
      const token = secretToken({ secretId: 'sec-1', label: 'Deploy key' });
      const url = `${corsUrl}?token=${encodeURIComponent(token)}`;
      const options = await preflight(url, origin);
      expect(options.status).toBe(200);
      expectNoCors(options);
      const headers = { Accept: 'application/json', Origin: origin };
      const metadata = await fetch(url, { headers });
      expect(metadata.status).toBe(200);
      expectNoCors(metadata);
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, value: DUMMY }),
      });
      expect(res.status).toBe(200);
      expectNoCors(res);
    },
  );

  it('grants no unsupported methods, headers or other routes', async () => {
    expectNoCors(await preflight(corsUrl, WEB_ORIGIN, 'PUT'));
    expectNoCors(await preflight(corsUrl, WEB_ORIGIN, 'POST', 'content-type, authorization'));
    const url = new URL('/health', corsUrl);
    expectNoCors(await preflight(url, WEB_ORIGIN));
    expectNoCors(await fetch(url, { headers: { Origin: WEB_ORIGIN } }));
  });

  it('keeps the existing behavior when the setting is unset', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'Deploy key' });
    const url = `http://${server.address().address}:${port}/secret?token=${encodeURIComponent(token)}`;
    const headers = { Accept: 'application/json', Origin: WEB_ORIGIN };
    const options = await preflight(url, WEB_ORIGIN);
    expect(options.status).toBe(200);
    expectNoCors(options);
    expect(options.headers.get('vary')).toBeNull();
    const metadata = await fetch(url, { headers });
    expect(metadata.status).toBe(200);
    expectNoCors(metadata);
    expect(metadata.headers.get('vary')).toBeNull();
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, value: DUMMY }),
    });
    expect(res.status).toBe(200);
    expectNoCors(res);
  });

  it('makes parser errors readable and keeps the submitted value out of logs', async () => {
    const logged = [];
    const spies = ['error', 'warn', 'log'].map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => logged.push(args.map(String).join(' '))));
    try {
      const submit = (body) => fetch(corsUrl, {
        method: 'POST',
        headers: { Accept: 'application/json', Origin: WEB_ORIGIN, 'Content-Type': 'application/json' },
        body,
      });
      const token = secretToken({ secretId: 'sec-1', label: 'Deploy key' });
      const res = await submit(JSON.stringify({ token, value: DUMMY }));
      expect(res.status).toBe(200);
      const malformed = await submit(`{"token":"x","value":"${DUMMY}`);
      expect(malformed.status).toBe(400);
      expectCors(malformed, WEB_ORIGIN);
      expect(await malformed.text()).not.toContain(DUMMY);
      const oversized = await submit(JSON.stringify({ token, value: DUMMY.repeat(24_000) }));
      expect(oversized.status).toBe(413);
      expectCors(oversized, WEB_ORIGIN);
      expect(await oversized.json()).toMatchObject({ code: 'too_large' });

      const expiredToken = secretToken({ secretId: 'sec-1', label: 'Deploy key' }, { expIn: -10 });
      const expired = await submit(JSON.stringify({ token: expiredToken, value: DUMMY }));
      expect(expired.status).toBe(403);
      expectCors(expired, WEB_ORIGIN);
      expect(await expired.json()).toMatchObject({ code: 'expired' });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    expect(logged.join('\n')).not.toContain(DUMMY);
    expect(apiRequests).toHaveLength(1);
  });
});

const getForm = (payload, opts) =>
  fetch(`http://127.0.0.1:${port}/secret?token=${encodeURIComponent(secretToken(payload, opts))}`);

function postValue(token, value) {
  const body = new URLSearchParams();
  body.set('token', token);
  body.set('value', value);
  return fetch(`http://127.0.0.1:${port}/secret`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
}

describe('GET /secret', () => {
  it('separates the bridge source from unverified context and keeps agent links literal', async () => {
    const context = 'For [the release](https://example.com/tasks/release).\nScope: staging only. <img src=x onerror=1> [unsafe](javascript:alert(1))';
    const res = await getForm({ secretId: 'sec-1', label: 'Deployment token', context, convoId: 'source-conversation' });
    expect(res.status).toBe(200);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('<a href="matron://convo/source-conversation" rel="noreferrer">Open originating conversation</a>');
    expect(html).toContain('Source supplied by the bridge.');
    expect(html).toContain('Agent’s explanation');
    expect(html).toContain('The bridge has not verified these claims or permissions.');
    expect(html).toContain('[the release](https://example.com/tasks/release)');
    expect(html).not.toContain('href="https://example.com');
    expect(html).toContain('Scope: staging only. &lt;img src=x onerror=1&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('href="javascript:');
    expect(html.indexOf('class="context"')).toBeLessThan(html.indexOf('<input type="password"'));
    expect(html.indexOf('class="origin"')).toBeLessThan(html.indexOf('class="context"'));
  });

  it.each(['https://untrusted.example', 'x" onclick="evil', '../another'])('never turns an invalid signed conversation id into a source link: %s', async (convoId) => {
    const html = await (await getForm({ secretId: 'sec-1', label: 'token', convoId })).text();
    expect(html).not.toContain('href=');
    expect(html).toContain('no conversation link');
  });

  it('rejects a substituted conversation id with the original signature', async () => {
    const [payload, signature] = secretToken({ secretId: 'sec-1', label: 'token', convoId: 'original-conversation' }).split('.');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    data.convoId = 'substituted-conversation';
    const altered = `${Buffer.from(JSON.stringify(data)).toString('base64url')}.${signature}`;
    const res = await fetch(`http://127.0.0.1:${port}/secret?token=${encodeURIComponent(altered)}`);
    expect(res.status).toBe(403);
  });

  it('rejects altered context unless the token is signed again', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'token', context: 'Staging only' });
    const [payload, signature] = token.split('.');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    data.context = 'Production admin';
    const altered = `${Buffer.from(JSON.stringify(data)).toString('base64url')}.${signature}`;
    const res = await fetch(`http://127.0.0.1:${port}/secret?token=${encodeURIComponent(altered)}`);
    expect(res.status).toBe(403);
  });

  it('renders a masked single-line field by default', async () => {
    const res = await getForm({ secretId: 'sec-1', label: 'AWS access key' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<input type="password" name="value"');
    expect(html).not.toContain('<textarea');
    expect(html).toContain('AWS access key');
    expect(html).toContain('This older request has no conversation link.');
  });

  it('renders a textarea when the token says the request is multiline', async () => {
    const res = await getForm({ secretId: 'sec-1', label: 'deploy key', multiline: true });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<textarea name="value"');
    expect(html).toContain('rows="12"');
    expect(html).toContain('spellcheck="false"');
    expect(html).toContain('autocomplete="off"');
    expect(html).not.toContain('<input type="password"');
  });

  it('still promises the 1 h auto-delete on both shapes', async () => {
    for (const multiline of [false, true]) {
      const html = await (await getForm({ secretId: 'sec-1', label: 'k', multiline })).text();
      expect(html).toContain('auto-deleted after 1 hour');
    }
  });

  it('promises LF line endings on the multiline form only', async () => {
    const multi = await (await getForm({ secretId: 'sec-1', label: 'k', multiline: true })).text();
    expect(multi).toContain('Line endings are saved as LF.');
    const single = await (await getForm({ secretId: 'sec-1', label: 'k' })).text();
    expect(single).not.toContain('Line endings are saved as LF.');
  });

  it('escapes the label', async () => {
    const html = await (await getForm({ secretId: 'sec-1', label: '<img src=x onerror=1>' })).text();
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
  });

  it('rejects an expired token with 403', async () => {
    const res = await getForm({ secretId: 'sec-1', label: 'k' }, { expIn: -10 });
    expect(res.status).toBe(403);
  });

  it('rejects a token signed with the wrong key with 403', async () => {
    const res = await getForm({ secretId: 'sec-1', label: 'k' }, { secret: 'not-the-secret' });
    expect(res.status).toBe(403);
  });

  it('rejects a token that is not a secret token with 400', async () => {
    const res = await getForm({ label: 'no id' });
    expect(res.status).toBe(400);
  });
});

describe('POST /secret', () => {
  it('forwards the value to the bridge API byte-for-byte, newlines included', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'deploy key', multiline: true });
    const value = `-----BEGIN KEY-----\r\nline one\nline two\n  indented  \n\n-----END KEY-----\n`;
    const res = await postValue(token, value);
    expect(res.status).toBe(200);
    expect(apiRequests.length).toBe(1);
    expect(apiRequests[0].url).toBe('/secret/sec-1/submit');
    expect(JSON.parse(apiRequests[0].body).value).toBe(value);
  });

  it('round-trips a 16 KB value without truncation', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'json key', multiline: true });
    const value = `${'x'.repeat(16 * 1024)}\n`;
    const res = await postValue(token, value);
    expect(res.status).toBe(200);
    expect(JSON.parse(apiRequests[0].body).value).toBe(value);
  });

  it('does not trim leading or trailing whitespace', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'k' });
    const value = `  ${DUMMY}  \n`;
    await postValue(token, value);
    expect(JSON.parse(apiRequests[0].body).value).toBe(value);
  });

  it('shows the success page when the bridge accepts it', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'k' });
    const html = await (await postValue(token, DUMMY)).text();
    expect(html).toContain('Secret submitted');
    expect(html).not.toContain(DUMMY);
  });

  it('surfaces a bridge rejection instead of claiming success', async () => {
    apiResponse = { status: 404, body: { error: 'Secret request not found or already submitted' } };
    const token = secretToken({ secretId: 'sec-1', label: 'k' });
    const res = await postValue(token, DUMMY);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('already submitted');
  });

  it('escapes a client error\'s reason from the bridge', async () => {
    apiResponse = { status: 400, body: { error: 'Value <b>rejected</b>' } };
    const res = await postValue(secretToken({ secretId: 'sec-1', label: 'k' }), DUMMY);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Value &lt;b&gt;rejected&lt;/b&gt;');
    expect(html).not.toContain('{"error"');
  });

  it('shows a fixed message for a bridge server error, never its internal text', async () => {
    apiResponse = { status: 500, body: { error: 'Failed to write secret: EACCES /home/u/.secrets/sec-1.txt' } };
    const res = await postValue(secretToken({ secretId: 'sec-1', label: 'k' }), DUMMY);
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('Submission failed');
    expect(html).toContain('The bridge could not save the secret. Try again.');
    expect(html).not.toContain('.secrets');
    expect(html).not.toContain('EACCES');
  });

  it('rejects an expired token with 403 and forwards nothing', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'k' }, { expIn: -10 });
    const res = await postValue(token, DUMMY);
    expect(res.status).toBe(403);
    expect(apiRequests.length).toBe(0);
  });

  it('leaves the app-wide 100 KB urlencoded ceiling in place for other routes', async () => {
    // The bigger parser is mounted on THIS route only. /sensitive/reveal also
    // accepts urlencoded bodies, and nothing about a secure-input form should
    // widen its ceiling.
    const body = new URLSearchParams();
    body.set('token', 'x');
    body.set('junk', 'y'.repeat(150 * 1024));
    const res = await fetch(`http://127.0.0.1:${port}/sensitive/reveal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    expect(res.status).toBe(413);
  });

  it('accepts a 64 KB multi-line value, and explains a rejection past the ceiling', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'kubeconfig', multiline: true });
    const big = `${'k'.repeat(64 * 1024)}\r\n`;
    expect((await postValue(token, big)).status).toBe(200);
    expect(JSON.parse(apiRequests[0].body).value).toBe(big);

    apiRequests = [];
    const tooBig = '%'.repeat(256 * 1024); // percent-encodes to 3x
    const res = await postValue(token, tooBig);
    expect(res.status).toBe(413);
    expect(await res.text()).toContain('Too large');
    expect(apiRequests.length).toBe(0);
  });

  it('rejects a missing value with 400 and forwards nothing', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'k' });
    const res = await postValue(token, '');
    expect(res.status).toBe(400);
    expect(apiRequests.length).toBe(0);
  });
});

// The Matron apps' native input: the same two routes, asked for JSON.
const JSON_HEADERS = { Accept: 'application/json' };

const getJson = (token) =>
  fetch(`http://127.0.0.1:${port}/secret?token=${encodeURIComponent(token)}`, { headers: JSON_HEADERS });

const postJson = (body, raw = false) => fetch(`http://127.0.0.1:${port}/secret`, {
  method: 'POST',
  headers: { ...JSON_HEADERS, 'Content-Type': 'application/json' },
  body: raw ? body : JSON.stringify(body),
});

describe('GET /secret as JSON', () => {
  it('describes the request for a native input, and keeps the no-store headers', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'Deploy key', multiline: true, context: 'Scope: staging only.', convoId: 'source-conversation' });
    const res = await getJson(token);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ token, label: 'Deploy key', multiline: true, context: 'Scope: staging only.', conversation_url: 'matron://convo/source-conversation' });
    expect(body.expires_at).toBeGreaterThan(Date.now());
    // It asked the bridge whether the request is still open, as the viewer.
    expect(apiRequests.map((r) => r.url)).toEqual(['/secret/sec-1/state']);
    expect(apiRequests[0].viewerKey).toBeTruthy();
  });

  it('says a request that was already answered is answered', async () => {
    stateResponse = { status: 200, body: { pending: false } };
    const res = await getJson(secretToken({ secretId: 'sec-1', label: 'k' }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('answered');
  });

  it('still answers when the bridge cannot be asked; the submit decides', async () => {
    stateResponse = { status: 500, body: {} };
    const res = await getJson(secretToken({ secretId: 'sec-1', label: 'k' }));
    expect(res.status).toBe(200);
    expect((await res.json()).multiline).toBe(false);
  });

  it('answers an expired or forged token in JSON, without asking the bridge', async () => {
    const res = await getJson(secretToken({ secretId: 'sec-1', label: 'k' }, { expIn: -10 }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('expired');
    const forged = await getJson(secretToken({ secretId: 'sec-1', label: 'k' }, { secret: 'wrong' }));
    expect(forged.status).toBe(403);
    expect(apiRequests.length).toBe(0);
  });

  it('still serves the HTML form to a browser', async () => {
    const res = await getForm({ secretId: 'sec-1', label: 'k' });
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(apiRequests.length).toBe(0);
  });
});

describe('POST /secret as JSON', () => {
  it('forwards the value byte-for-byte and answers ok without the file path', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'deploy key', multiline: true });
    const value = `-----BEGIN KEY-----\nline one\n  ${DUMMY}  \n-----END KEY-----\n`;
    const res = await postJson({ token, value });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(text).not.toContain('.secrets');
    expect(apiRequests[0].url).toBe('/secret/sec-1/submit');
    expect(JSON.parse(apiRequests[0].body).value).toBe(value);
  });

  it('takes the post at the long link the apps hold, query string and all', async () => {
    // The apps post back to the link in the item, /secret?token=…; the
    // token in the body is the one that counts.
    const token = secretToken({ secretId: 'sec-1', label: 'k' });
    const res = await fetch(`http://127.0.0.1:${port}/secret?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, value: DUMMY }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(apiRequests[0].url).toBe('/secret/sec-1/submit');
  });

  it('tells the second device the secret was already submitted', async () => {
    apiResponse = { status: 404, body: { error: 'Secret request not found or already submitted' } };
    const res = await postJson({ token: secretToken({ secretId: 'sec-1', label: 'k' }), value: DUMMY });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('answered');
  });

  it('reports a bridge failure without claiming success, and without its internal message', async () => {
    apiResponse = { status: 500, body: { error: 'Failed to write secret: EACCES /home/u/.secrets/sec-1.txt' } };
    const res = await postJson({ token: secretToken({ secretId: 'sec-1', label: 'k' }), value: DUMMY });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.code).toBe('failed');
    expect(body.error).not.toContain('.secrets');
  });

  it('treats other spellings of the route the same: bigger body, no body in the logs', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'kubeconfig', multiline: true });
    const big = 'k'.repeat(200 * 1024);
    for (const path of ['/secret/', '/SECRET']) {
      apiRequests = [];
      const ok = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST', headers: { ...JSON_HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify({ token, value: big }),
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(apiRequests[0].body).value).toBe(big);
    }
    const logged = [];
    const spies = ['error', 'warn', 'log'].map((m) => vi.spyOn(console, m).mockImplementation((...a) => logged.push(a.map(String).join(' '))));
    try {
      const bad = await fetch(`http://127.0.0.1:${port}/L/AAAAAAAAAAAA`, {
        method: 'POST', headers: { ...JSON_HEADERS, 'Content-Type': 'application/json' }, body: `{"token":"x","value":"${DUMMY}`,
      });
      expect(bad.status).toBe(403);
      expect(await bad.text()).not.toContain(DUMMY);
      const bad2 = await fetch(`http://127.0.0.1:${port}/SECRET/`, {
        method: 'POST', headers: { ...JSON_HEADERS, 'Content-Type': 'application/json' }, body: `{"token":"x","value":"${DUMMY}`,
      });
      expect(bad2.status).toBe(400);
      expect(await bad2.text()).not.toContain(DUMMY);
    } finally {
      spies.forEach((sp) => sp.mockRestore());
    }
    expect(logged.join('\n')).not.toContain(DUMMY);
  });

  it('rejects an expired token or an empty value and forwards nothing', async () => {
    const expired = await postJson({ token: secretToken({ secretId: 'sec-1', label: 'k' }, { expIn: -10 }), value: DUMMY });
    expect(expired.status).toBe(403);
    expect((await expired.json()).code).toBe('expired');
    const empty = await postJson({ token: secretToken({ secretId: 'sec-1', label: 'k' }), value: '' });
    expect(empty.status).toBe(400);
    const notString = await postJson({ token: secretToken({ secretId: 'sec-1', label: 'k' }), value: 12345 });
    expect(notString.status).toBe(400);
    expect(apiRequests.length).toBe(0);
  });

  it('accepts a JSON body past the app-wide 100 KB ceiling', async () => {
    const token = secretToken({ secretId: 'sec-1', label: 'kubeconfig', multiline: true });
    const big = 'k'.repeat(200 * 1024);
    expect((await postJson({ token, value: big })).status).toBe(200);
    expect(JSON.parse(apiRequests[0].body).value).toBe(big);
  });

  it('answers a body past the ceiling with a JSON 413', async () => {
    const res = await postJson({ token: 'x', value: 'k'.repeat(600 * 1024) });
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe('too_large');
    expect(apiRequests.length).toBe(0);
  });

  it('never echoes or logs any part of a malformed body', async () => {
    const errors = [];
    const spies = ['error', 'warn', 'log'].map((m) => vi.spyOn(console, m).mockImplementation((...a) => errors.push(a.map(String).join(' '))));
    try {
      const res = await postJson(`{"token":"x","value":"${DUMMY}`, true);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(DUMMY);
      expect(JSON.parse(text).code).toBe('bad_body');
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(errors.join('\n')).not.toContain(DUMMY);
    expect(apiRequests.length).toBe(0);
  });
});
