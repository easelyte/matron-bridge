import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';

// A Face ID share (token flag `ap`): a browser gets a page that says to use
// the Matron app, the apps get the details as JSON, and the value moves only
// when the reveal POST carries a signed approval, which the viewer passes to
// the bridge unchanged. The bridge API is stubbed.

let server, port, apiServer, apiPort;
let apiResponse;
let apiCalls;

function token(payload) {
  const body = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60, ...payload })).toString('base64url');
  const sig = crypto.createHmac('sha256', 'test-secret').update(body).digest('base64url');
  return `${body}.${sig}`;
}

beforeAll(async () => {
  apiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      apiCalls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      res.writeHead(apiResponse.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(apiResponse.body));
    });
  });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  apiPort = apiServer.address().port;
  process.env.HMAC_SECRET = 'test-secret';
  process.env.MATRON_BRIDGE_API_PORT = String(apiPort);
  const { startServer } = await import('../viewer/server.js');
  server = startServer(0);
  await new Promise((r) => server.on('listening', r));
  port = server.address().port;
});

afterAll(() => { server?.close(); apiServer?.close(); });
beforeEach(() => { apiCalls = []; apiResponse = { status: 200, body: { label: 'Demo key', content: 'dummy-value', filename: 'demo.txt' } }; });

const ap = { sensitiveId: 'sec-1', label: 'Demo key', ap: true };
const approval = { statement: '{"v":1}', signature: 'sig' };
const reveal = (payload, body) => fetch(`http://127.0.0.1:${port}/sensitive/reveal`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token(payload), ...body }),
});

describe('viewer: Face ID shares', () => {
  it('shows a browser a page that points to the app, with no button and no token', async () => {
    for (const [route, payload] of [['/sensitive', ap], ['/sensitive-download', { ...ap, dl: true }]]) {
      const t = token(payload);
      const res = await fetch(`http://127.0.0.1:${port}${route}?token=${encodeURIComponent(t)}`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain('opens only in the Matron app');
      expect(html).not.toContain(t);
    }
    expect(apiCalls).toHaveLength(0);
  });

  it('gives the apps the details as JSON', async () => {
    const t = token(ap);
    const res = await fetch(`http://127.0.0.1:${port}/sensitive?token=${encodeURIComponent(t)}`, { headers: { Accept: 'application/json' } });
    const body = await res.json();
    expect(body).toMatchObject({ token: t, label: 'Demo key', approval_required: true, one_time: true });
    expect(apiCalls).toHaveLength(0);
  });

  it('passes a reveal with no approval to the bridge, which refuses it', async () => {
    apiResponse = { status: 403, body: { error: 'This secret opens only in the Matron app, with Face ID or Touch ID', code: 'approval_required' } };
    const res = await reveal(ap, {});
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('approval_required');
    expect(apiCalls).toEqual([{ method: 'POST', url: '/sensitive/sec-1/reveal', body: { approval: null } }]);
  });

  it('passes the approval to the bridge and returns the value it releases', async () => {
    const res = await reveal(ap, { approval });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ label: 'Demo key', content: 'dummy-value' });
    expect(apiCalls).toEqual([{ method: 'POST', url: '/sensitive/sec-1/reveal', body: { approval } }]);
  });

  it('passes on the bridge refusing the approval', async () => {
    apiResponse = { status: 403, body: { error: 'The Face ID approval did not check out on this box', code: 'approval_refused' } };
    const res = await reveal(ap, { approval });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('approval_refused');
  });

  it('takes ordinary shares the same way, with no approval', async () => {
    const res = await reveal({ sensitiveId: 'sec-2', label: 'Old' }, {});
    expect(res.status).toBe(200);
    expect(apiCalls[0]).toMatchObject({ method: 'POST', url: '/sensitive/sec-2/reveal', body: { approval: null } });
  });
});
