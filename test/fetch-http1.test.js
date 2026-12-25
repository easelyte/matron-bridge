import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { keepFetchOnHttp1 } from '../lib/fetch-http1.js';

const SYM = Symbol.for('undici.globalDispatcher.2');
const LIB = pathToFileURL(path.resolve('lib/fetch-http1.js')).href;

describe('keepFetchOnHttp1', () => {
  it('keeps the dispatcher in use and asks it not to use HTTP/2 on every request', () => {
    const seen = [];
    const inUse = {
      dispatch: (opts, handler) => { seen.push([opts, handler]); return true; },
      compose(interceptor) { return { dispatch: interceptor(this.dispatch) }; },
    };
    const g = {};
    // As in Node: the symbol exists only once undici has been loaded.
    g.Headers = class { constructor() { g[SYM] ??= inUse; } };
    expect(keepFetchOnHttp1(g)).toBe('set');
    expect(g[SYM].dispatch({ path: '/x', allowH2: true }, 'h')).toBe(true);
    expect(seen).toEqual([[{ path: '/x', allowH2: false }, 'h']]);
  });

  it('leaves a Node whose fetch has no HTTP/2 alone', () => {
    const g = { Headers: class {} };
    expect(keepFetchOnHttp1(g)).toBe('not-needed');
    expect(SYM in g).toBe(false);
  });

  // The real fetch against a real server that offers both. Runs wherever fetch
  // would pick HTTP/2 (Node 26 and later).
  // The bridge switches before its first request; a preload may have made one.
  it.skipIf(parseInt(process.versions.undici, 10) < 8).each([
    ['before any request, as at startup', false, { result: 'set', after: '1.1' }],
    ['after a request that used HTTP/2', true, { before: '2.0', result: 'set', after: '1.1' }],
  ])('makes the real fetch use HTTP/1.1 when switched %s', (_when, fetchFirst, expected) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-http1-'));
    try {
      const [key, cert] = [path.join(dir, 'k.pem'), path.join(dir, 'c.pem')];
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
      const script = path.join(dir, 'run.mjs');
      fs.writeFileSync(script, `
        import http2 from 'node:http2';
        import fs from 'node:fs';
        import { keepFetchOnHttp1 } from ${JSON.stringify(LIB)};
        const srv = http2.createSecureServer({ allowHTTP1: true, key: fs.readFileSync(${JSON.stringify(key)}), cert: fs.readFileSync(${JSON.stringify(cert)}) }, (q, s) => s.end(q.httpVersion));
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const get = async () => (await fetch('https://127.0.0.1:' + srv.address().port)).text();
        const before = ${fetchFirst} ? await get() : undefined;
        const result = keepFetchOnHttp1();
        console.log(JSON.stringify({ before, result, after: await get() }));
        process.exit(0);
      `);
      const out = execFileSync(process.execPath, ['--no-warnings', script], { env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, encoding: 'utf8', timeout: 20_000 });
      expect(JSON.parse(out)).toEqual(expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // index.js cannot be imported in-process, so its call is pinned by source.
  it('is called at startup before plugins load and the journal connects', () => {
    const index = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const at = index.indexOf('\n  if (keepFetchOnHttp1() ===');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(index.indexOf('await loadBridgePlugins('));
    expect(at).toBeLessThan(index.indexOf('createJournalPublisher({'));
  });
});
