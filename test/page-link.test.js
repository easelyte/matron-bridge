import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, realpathSync, symlinkSync, renameSync, mkdirSync, linkSync } from 'node:fs';
import { pinAllowedRootsSync } from '../lib/file-link-guard.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPageLinkHandler, pageLinkTtlSeconds, PAGE_LINK_DEFAULT_DAYS, PAGE_LINK_MAX_DAYS } from '../lib/page-link.js';
import { verifyToken, readPageToken } from '../lib/viewer-tokens.js';

const SECRET = 'page-link-secret';
let workdir, outside, handler;

beforeAll(() => {
  workdir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'page-link-wd-')));
  outside = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'page-link-out-')));
  writeFileSync(path.join(workdir, 'pack.html'), '<html></html>');
  writeFileSync(path.join(workdir, 'notes.txt'), 'hi');
  writeFileSync(path.join(outside, 'other.html'), '<html></html>');
  symlinkSync(path.join(outside, 'other.html'), path.join(workdir, 'escape.html'));
  writeFileSync(path.join(outside, '.credentials.json'), '{}');
  linkSync(path.join(outside, '.credentials.json'), path.join(workdir, 'linked.html'));
  const sessions = new Map([['room-1', { workdir, showFilePinnedRoots: pinAllowedRootsSync([workdir]) }], ['room-nowd', {}], ['room-nopin', { workdir }]]);
  handler = createPageLinkHandler({ sessions, secret: SECRET, baseUrl: 'https://viewer.example.com' });
});
afterAll(() => {
  rmSync(workdir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const tokenOf = (url) => new URL(url).searchParams.get('token');

describe('page-link handler', () => {
  it('mints a page token for a relative path, scoped to the workdir, default 7 days', async () => {
    const before = Math.floor(Date.now() / 1000);
    const { status, body } = await handler({ roomId: 'room-1', path: 'pack.html' });
    expect(status).toBe(200);
    expect(body.url).toMatch(/^https:\/\/viewer\.example\.com\/page\?token=/);
    expect(body.path).toBe(path.join(workdir, 'pack.html'));
    const data = readPageToken(tokenOf(body.url), SECRET);
    expect(data).toMatchObject({ path: path.join(workdir, 'pack.html'), workdir, page: true });
    expect(data.exp - before).toBeGreaterThanOrEqual(PAGE_LINK_DEFAULT_DAYS * 86400 - 1);
    expect(data.exp - before).toBeLessThanOrEqual(PAGE_LINK_DEFAULT_DAYS * 86400 + 1);
  });

  it('keeps the path and workdir out of the link itself', async () => {
    const { body } = await handler({ roomId: 'room-1', path: 'pack.html' });
    const token = tokenOf(body.url);
    const outer = verifyToken(token, SECRET);
    expect(outer.page).toBe(true);
    expect(outer.path).toBeUndefined();
    expect(outer.workdir).toBeUndefined();
    expect(Buffer.from(token.split('.')[0], 'base64url').toString()).not.toContain('pack.html');
    expect(token).not.toContain(Buffer.from(workdir).toString('base64url').slice(0, 8));
    // Only the right secret opens it.
    expect(readPageToken(token, 'another-secret')).toBeNull();
  });

  it('refuses a hard link, which could be another name for a credential file', async () => {
    const { status, body } = await handler({ roomId: 'room-1', path: 'linked.html' });
    expect(status).toBe(403);
    expect(body.error).toMatch(/more than one name/);
  });

  it('accepts an absolute path inside the workdir and a custom ttl', async () => {
    const { status, body } = await handler({ roomId: 'room-1', path: path.join(workdir, 'pack.html'), ttl_days: 3 });
    expect(status).toBe(200);
    const data = readPageToken(tokenOf(body.url), SECRET);
    expect(data.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(3 * 86400 + 1);
  });

  it('caps the ttl and falls back to the default on nonsense', () => {
    expect(pageLinkTtlSeconds(365)).toBe(PAGE_LINK_MAX_DAYS * 86400);
    expect(pageLinkTtlSeconds(-1)).toBe(PAGE_LINK_DEFAULT_DAYS * 86400);
    expect(pageLinkTtlSeconds('9')).toBe(PAGE_LINK_DEFAULT_DAYS * 86400);
    expect(pageLinkTtlSeconds(undefined)).toBe(PAGE_LINK_DEFAULT_DAYS * 86400);
  });

  it('refuses a non-HTML file', async () => {
    const { status, body } = await handler({ roomId: 'room-1', path: 'notes.txt' });
    expect(status).toBe(403);
    expect(body.error).toMatch(/html/);
  });

  it('refuses a session whose root was never pinned', async () => {
    const { status } = await handler({ roomId: 'room-nopin', path: 'pack.html' });
    expect(status).toBe(403);
  });

  it('refuses when the workdir was moved aside and replaced by a symlink after the pin', async () => {
    const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'page-link-swap-')));
    const wd = path.join(base, 'work');
    const elsewhere = path.join(base, 'elsewhere');
    mkdirSync(wd);
    mkdirSync(elsewhere);
    writeFileSync(path.join(wd, 'pack.html'), '<p>mine</p>');
    writeFileSync(path.join(elsewhere, 'pack.html'), '<p>theirs</p>');
    const sessions = new Map([['r', { workdir: wd, showFilePinnedRoots: pinAllowedRootsSync([wd]) }]]);
    const h = createPageLinkHandler({ sessions, secret: SECRET, baseUrl: 'https://viewer.example.com' });
    renameSync(wd, path.join(base, 'work.bak'));
    symlinkSync(elsewhere, wd);
    try {
      const { status, body } = await h({ roomId: 'r', path: 'pack.html' });
      expect(status).toBe(403);
      expect(body.url).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses a path outside the workdir', async () => {
    const { status, body } = await handler({ roomId: 'room-1', path: path.join(outside, 'other.html') });
    expect(status).toBe(403);
    expect(body.error).toMatch(/outside/);
  });

  it('refuses a symlink out of the workdir', async () => {
    const { status } = await handler({ roomId: 'room-1', path: 'escape.html' });
    expect(status).toBe(403);
  });

  it('404s a missing file', async () => {
    const { status } = await handler({ roomId: 'room-1', path: 'nope.html' });
    expect(status).toBe(404);
  });

  it('refuses a session without a workdir, an unknown room, and bad input', async () => {
    expect((await handler({ roomId: 'room-nowd', path: 'pack.html' })).status).toBe(400);
    expect((await handler({ roomId: 'room-x', path: 'pack.html' })).status).toBe(404);
    expect((await handler({ path: 'pack.html' })).status).toBe(400);
    expect((await handler({ roomId: 'room-1', path: ['a'] })).status).toBe(400);
  });

  it('hands out the shortened link when given a shortener, with the same expiry', async () => {
    const seen = [];
    const sessions = new Map([['room-1', { workdir, showFilePinnedRoots: pinAllowedRootsSync([workdir]) }]]);
    const h = createPageLinkHandler({
      sessions, secret: SECRET, baseUrl: 'https://viewer.example.com',
      shorten: (url) => { seen.push(url); return 'https://viewer.example.com/l/AbCdEfGhIjKl'; },
    });
    const { status, body } = await h({ roomId: 'room-1', path: 'pack.html' });
    expect(status).toBe(200);
    expect(body.url).toBe('https://viewer.example.com/l/AbCdEfGhIjKl');
    expect(seen).toHaveLength(1);
    const data = readPageToken(tokenOf(seen[0]), SECRET);
    expect(data.exp * 1000).toBeGreaterThan(body.expiresAt - 2000);
    expect(data.exp * 1000).toBeLessThanOrEqual(body.expiresAt);
  });

  it('500s when the viewer is not configured', async () => {
    const h = createPageLinkHandler({ sessions: new Map([['r', { workdir }]]), secret: '', baseUrl: '' });
    expect((await h({ roomId: 'r', path: 'pack.html' })).status).toBe(500);
  });
});
