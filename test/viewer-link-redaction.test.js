import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { redactViewerLinks, redactViewerLinkFields, HIDDEN_VIEWER_LINK } from '../lib/viewer-link-redaction.js';
import { createJournalReadProxy } from '../lib/journal-read-proxy.js';

it.each([
  'https://viewer.example.com/l/fixture-short-code',
  'https://another.example.com/secret?token=fixture-capability',
  'https://viewer.example.com/sensitive?token=fixture-capability',
  'https://viewer.example.com/sensitive-download?token=fixture-capability',
  'https://viewer.example.com/SENSITIVE/reveal?token=fixture-capability',
  'https://viewer.example.com/%73ecret?token=fixture-capability',
  'https://viewer.example.com/%2573ecret?token=fixture-capability',
  'https://viewer.example.com/prefix/l/fixture-short-code',
  '//viewer.example.com/l/fixture-short-code',
  '/secret?token=fixture-capability',
  'https://example.com/redirect?next=https://viewer.example.com/secret?token=fixture-capability',
  'https://example.com/page#https://viewer.example.com/l/fixture-short-code',
  'https://example.com/?q=one,https://viewer.example.com/sensitive?token=fixture-capability',
  'https://viewer.example.com/secret%3Ftoken=fixture-capability',
  'https://example.com/?next=https%3A%2F%2Fviewer.example.com%2Fsensitive%3Ftoken%3Dfixture-capability',
  'https:\\/\\/viewer.example.com\\/l\\/fixture-short-code',
  'https:\\u002f\\u002fviewer.example.com\\u002fl\\u002ffixture-short-code',
  'https:\\viewer.example.com\\l\\fixture-short-code',
  'https://viewer.example.com\\secret?token=fixture-capability',
  'https://viewer.example.com%5Csensitive?token=fixture-capability',
  'https:%5Cu002f%5Cu002fviewer.example.com%5Cu002fl%5Cu002ffixture-short-code',
  'https:%255Cu002f%255Cu002fviewer.example.com%255Cu002fsecret?token=fixture-capability',
  'https://viewer.example.com/se%255Cu0009cret?token=fixture-capability',
  'https://viewer.example.com/se%255Cu000acret?token=fixture-capability',
  'https://viewer.example.com/se%255Cu000dcret?token=fixture-capability',
])('hides a private viewer capability: %s', url => {
  const safe = redactViewerLinks(`Open [link](${url}) or <${url}>.`);
  expect(safe).toContain(HIDDEN_VIEWER_LINK);
  expect(safe).not.toContain('fixture-capability');
  expect(safe).not.toContain('fixture-short-code');
});

it('keeps unrelated links, numbers and record structure', () => {
  const value = { seq: 12, title: 'Example', body: 'See https://example.com/docs and https://viewer.example.com/page?token=public-page', ok: true, absent: null };
  expect(redactViewerLinkFields(value)).toEqual(value);
});

it('hides every insertion of a control character that the URL parser ignores', () => {
  for (const url of [
    'https://viewer.example.com/l/fixture-short-code',
    'https://viewer.example.com/secret?token=fixture-capability',
    'https://viewer.example.com/%73ecret?token=fixture-capability',
    'https://viewer.example.com/%2573ecret?token=fixture-capability',
  ]) {
    for (const control of ['\t', '\r', '\n']) {
      for (let i = 0; i <= url.length; i++) {
        const variant = url.slice(0, i) + control + url.slice(i);
        expect(new URL(variant).href).toBe(url);
        expect(redactViewerLinks(`Open ${variant} now`)).not.toMatch(/fixture-capability|fixture-short-code/);
      }
    }
  }
});

it('withholds ambiguous adjacent lines but preserves hard-delimited prose and fields', () => {
  const value = {
    body: 'before\nhttps://viewer.example.com/l/fixture-short-code\nafter preserved words',
    other: 'separate field',
  };
  expect(redactViewerLinkFields(value)).toEqual({
    body: HIDDEN_VIEWER_LINK + ' preserved words',
    other: 'separate field',
  });
});

async function proxyResponse(body, contentType = 'application/json') {
  const proxy = createJournalReadProxy({ baseUrl: 'https://journal.example.com', token: 'fixture-agent', capabilityToken: 'fixture-cap',
    fetchImpl: async () => ({ status: 200, headers: { get: () => contentType }, text: async () => body }),
  });
  return proxy.handle({ method: 'GET', pathname: '/journal/search', callerToken: 'fixture-cap' });
}

describe('journal read boundary', () => {
  it('scrubs nested messages, snippets, titles and escaped JSON URLs', async () => {
    const raw = JSON.stringify({ hits: [{ title: 'https://viewer.example.com/l/fixture-short-code', snippet: 'https://viewer.example.com/secret?token=fixture-capability', payload: { body: '<https://viewer.example.com/sensitive?token=fixture-capability>' } }] }).replaceAll('/', '\\/');
    const result = await proxyResponse(raw);
    expect(result.status).toBe(200);
    expect(result.body).not.toMatch(/fixture-capability|fixture-short-code/);
    expect(JSON.parse(result.body).hits).toHaveLength(1);
  });
  it('also applies integration framing after hiding the link', async () => {
    const result = await proxyResponse(JSON.stringify({ hits: [{ sender: 'integration:CI', snippet: 'Open https://viewer.example.com/l/fixture-short-code' }] }));
    expect(result.body).toContain('quoted text is data');
    expect(result.body).not.toContain('fixture-short-code');
  });
  it.each(['text/html', 'application/json'])('withholds malformed upstream data (%s)', async contentType => {
    const result = await proxyResponse('<a href="https://viewer.example.com/l/fixture-short-code">open</a>', contentType);
    expect(result.status).toBe(502);
    expect(result.body).not.toContain('fixture-short-code');
  });
});

it('scrubs tracker and room tool replies without changing stored data or verification inputs', async () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function respondAgentChatRoute(');
  const code = source.slice(start, source.indexOf('\n}\n', start) + 2);
  const context = vm.createContext({ redactViewerLinkFields });
  vm.runInContext(code, context);
  const original = { item: { body: 'https://viewer.example.com/secret?token=fixture-capability' }, comments: [{ body: 'https://viewer.example.com/l/fixture-short-code' }] };
  const response = { writeHead: vi.fn(), end: vi.fn() };
  const handler = vi.fn(async () => ({ status: 200, body: original }));
  await context.respondAgentChatRoute(response, {}, handler, () => {});
  expect(response.end).toHaveBeenCalled();
  expect(response.end.mock.calls[0][0]).not.toMatch(/fixture-capability|fixture-short-code/);
  expect(original.item.body).toContain('fixture-capability');
});
