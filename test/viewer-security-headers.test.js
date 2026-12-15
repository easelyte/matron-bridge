import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Every page the viewer renders carries a Content-Security-Policy that names
// exactly what it loads, with a per-response nonce on its own inline <style>
// and <script>, plus nosniff and a framing ban. Error responses get a
// deny-all policy.

const SECRET = 'test-secret';
let server, base, apiServer, tmpDir;

function signed(payload) {
  const body = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, ...payload })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}

beforeAll(async () => {
  apiServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  tmpDir = mkdtempSync(path.join(tmpdir(), 'viewer-headers-'));
  process.env.HMAC_SECRET = SECRET;
  process.env.MATRON_BRIDGE_API_PORT = String(apiServer.address().port);
  const { startServer } = await import('../viewer/server.js');
  server = startServer(0);
  await new Promise((r) => server.on('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server?.close();
  apiServer?.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function policy(res) {
  const map = new Map();
  for (const part of String(res.headers.get('content-security-policy') || '').split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) map.set(name, values);
  }
  return map;
}

// Asserts the shared headers and that every inline element carries the
// response's nonce, and that no inline style attribute needs 'unsafe-inline'.
async function checkPage(res) {
  expect(res.status).toBe(200);
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  const csp = policy(res);
  expect(csp.get('default-src')).toEqual(["'none'"]);
  expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
  expect(csp.get('base-uri')).toEqual(["'none'"]);
  const nonceSource = csp.get('style-src').find((v) => v.startsWith("'nonce-"));
  expect(nonceSource).toBeTruthy();
  const nonce = nonceSource.slice("'nonce-".length, -1);
  const html = await res.text();
  const tags = html.match(/<(script|style)\b[^>]*>/gi) || [];
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) expect(tag).toContain(`nonce="${nonce}"`);
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toMatch(/\son[a-z]+="/);
  for (const values of csp.values()) expect(values).not.toContain("'unsafe-inline'");
  return { csp, html, nonce };
}

describe('viewer security headers', () => {
  it('/view pins highlight.js with SRI and allows only it and its stylesheet', async () => {
    const { generateSignedUrl } = await import('../viewer/server.js');
    const filePath = path.join(tmpDir, 'a.js');
    writeFileSync(filePath, 'const a = 1;\n');
    const res = await fetch(generateSignedUrl(base, filePath, undefined, 60));
    const { csp, html, nonce } = await checkPage(res);
    const script = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js';
    // The fork loads a light and a dark stylesheet, each under its media query.
    const light = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css';
    const style = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css';
    expect(csp.get('script-src')).toEqual([`'nonce-${nonce}'`, script]);
    expect(csp.get('style-src')).toEqual([`'nonce-${nonce}'`, light, style]);
    expect(csp.get('form-action')).toEqual(["'none'"]);
    expect(csp.has('connect-src')).toBe(false);
    const scriptTag = html.match(/<script src="([^"]+)" integrity="(sha384-[A-Za-z0-9+/=]{64})" crossorigin="anonymous"/);
    expect(scriptTag?.[1]).toBe(script);
    const styleTags = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)" integrity="(sha384-[A-Za-z0-9+/=]{64})" crossorigin="anonymous" media="[^"]+">/g)];
    expect(styleTags.map((m) => m[1])).toEqual([light, style]);
  });

  it('a fresh nonce on every response', async () => {
    const url = `${base}/secret?token=${encodeURIComponent(signed({ secretId: 's', label: 'k' }))}`;
    const a = policy(await fetch(url)).get('style-src');
    const b = policy(await fetch(url)).get('style-src');
    expect(a).not.toEqual(b);
  });

  it('the secret form may post to this origin and runs no script', async () => {
    const res = await fetch(`${base}/secret?token=${encodeURIComponent(signed({ secretId: 's', label: 'k' }))}`);
    const { csp, html } = await checkPage(res);
    expect(csp.get('form-action')).toEqual(["'self'"]);
    expect(csp.has('script-src')).toBe(false);
    expect(html).toContain('<form method="POST" action="/secret">');
  });

  it('the secret success page', async () => {
    const res = await fetch(`${base}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: signed({ secretId: 's', label: 'k' }), value: 'v' }).toString(),
    });
    const { csp } = await checkPage(res);
    expect(csp.get('form-action')).toEqual(["'none'"]);
  });

  for (const [route, extra] of [['sensitive', {}], ['sensitive-download', { dl: true }]]) {
    it(`/${route} shell may fetch this origin and runs only its own nonce'd script`, async () => {
      const res = await fetch(`${base}/${route}?token=${encodeURIComponent(signed({ sensitiveId: 's', label: 'k', ...extra }))}`);
      const { csp, nonce } = await checkPage(res);
      expect(csp.get('script-src')).toEqual([`'nonce-${nonce}'`]);
      expect(csp.get('connect-src')).toEqual(["'self'"]);
      expect(csp.get('form-action')).toEqual(["'none'"]);
    });

    it(`/${route} app-only page runs no script`, async () => {
      const res = await fetch(`${base}/${route}?token=${encodeURIComponent(signed({ sensitiveId: 's', label: 'k', ap: true, ...extra }))}`);
      const { csp } = await checkPage(res);
      expect(csp.has('script-src')).toBe(false);
      expect(csp.has('connect-src')).toBe(false);
    });
  }

  it('error responses get the deny-all policy', async () => {
    for (const url of [`${base}/view?token=x.y`, `${base}/secret`, `${base}/sensitive?token=x.y`, `${base}/download`]) {
      const res = await fetch(url);
      expect(res.status).toBeGreaterThanOrEqual(400);
      // The fork renders refusals as a styled page, so its policy adds one
      // nonce for that page's inline style and nothing else.
      expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'none'; style-src 'nonce-[A-Za-z0-9+/=]+'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
  });
});
