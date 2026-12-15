import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';

// The limiters that guard a token check count only FAILED checks. Behind a
// tunnel every request can arrive from one address, so a limiter that
// counted every request would let anyone spend the budget with made-up
// tokens and lock the link's owner out. Here the guesser spends each budget
// several times over, and every request with a valid token still goes
// through.
//
// Own file rather than a case in viewer-sensitive.test.js: the limits are
// read at module load, so they have to be in the environment before the
// viewer server is imported, and the caps here are far too small to run the
// rest of that suite under.

let server, port, apiServer, apiPort;

function sensitiveToken(payload, secret = 'test-secret') {
  const body = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 60,
    ...payload,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

beforeAll(async () => {
  apiServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ label: 'x', content: 'SECRET', filename: 'x.txt', pending: true }));
  });
  await new Promise(r => apiServer.listen(0, '127.0.0.1', r));
  apiPort = apiServer.address().port;

  process.env.HMAC_SECRET = 'test-secret';
  process.env.MATRON_BRIDGE_API_PORT = String(apiPort);
  process.env.DOWNLOAD_RATE_LIMIT = '2';
  process.env.REVEAL_RATE_LIMIT = '2';
  process.env.SECRET_RATE_LIMIT = '2';
  process.env.SECRET_READ_RATE_LIMIT = '2';
  const { startServer } = await import('../viewer/server.js');
  server = startServer(0);
  await new Promise(r => server.on('listening', r));
  port = server.address().port;
});

afterAll(() => {
  server?.close();
  apiServer?.close();
});

const base = () => `http://127.0.0.1:${port}`;
const good = () => sensitiveToken({ sensitiveId: 'abc', label: 'x' });
const forged = () => sensitiveToken({ sensitiveId: 'abc', label: 'x' }, 'wrong-secret');

const getShell = (token) => fetch(`${base()}/sensitive?token=${encodeURIComponent(token)}`);
const postReveal = (token) =>
  fetch(`${base()}/sensitive/reveal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
const postSecret = (token) =>
  fetch(`${base()}/secret`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, value: 'dummy' }).toString(),
  });
const getSecret = (token) => fetch(`${base()}/secret?token=${encodeURIComponent(token)}`);

describe('token-check rate limits count only failures', () => {
  it('a guesser on the shell GET is capped, and the owner still opens the link', async () => {
    expect((await getShell(forged())).status).toBe(403);
    expect((await getShell(forged())).status).toBe(403);
    expect((await getShell(forged())).status).toBe(429);
    // A valid token is never counted, so it is never refused.
    for (let i = 0; i < 5; i++) expect((await getShell(good())).status).toBe(200);
  });

  it('a guesser on the reveal POST is capped, and the owner still reveals', async () => {
    expect((await postReveal(forged())).status).toBe(403);
    expect((await postReveal(forged())).status).toBe(403);
    expect((await postReveal(forged())).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await postReveal(good())).status).toBe(200);
  });

  it('a guesser on the secure-input POST is capped, and the owner still submits', async () => {
    const secretToken = sensitiveToken({ secretId: 'abc', label: 'x' });
    const bad = sensitiveToken({ secretId: 'abc', label: 'x' }, 'wrong-secret');
    expect((await postSecret(bad)).status).toBe(403);
    expect((await postSecret(bad)).status).toBe(403);
    expect((await postSecret(bad)).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await postSecret(secretToken)).status).toBe(200);
  });

  it('a guesser on the secret form GET is capped, and the owner still opens the form', async () => {
    const secretToken = sensitiveToken({ secretId: 'abc', label: 'x' });
    expect((await getSecret('nope.nope')).status).toBe(403);
    expect((await getSecret('nope.nope')).status).toBe(403);
    expect((await getSecret('nope.nope')).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await getSecret(secretToken)).status).toBe(200);
  });
});
