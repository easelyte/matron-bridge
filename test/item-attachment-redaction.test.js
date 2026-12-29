import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createItemsHandlers } from '../lib/items-tools.js';
import { checkLocalUpload, resolveAndUploadLocalFile } from '../lib/send-attachment.js';
import { createPublishRedactor } from '../lib/redact.js';
import { OUTBOUND_BLOCKED, OUTBOUND_MASKED } from '../lib/outbound-redaction.js';

const VALUE = 'fixture-only-value';
const NAME = `password=${VALUE}.png`;
const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture({ fail = false } = {}) {
  const workdir = mkdtempSync(path.join(tmpdir(), 'item-redaction-'));
  dirs.push(workdir);
  for (const name of [NAME, 'plain.png']) writeFileSync(path.join(workdir, name), 'fixture image');
  const real = realpathSync.native(path.join(workdir, NAME));
  const session = { workdir, roomId: 'session-a' };
  const publisher = { uploadMedia: vi.fn(async () => ({ media_id: 'blob-a', size: 13 })) };
  const writes = [];
  const write = async (...args) => { writes.push(args); return { status: 201, data: { item: { num: 1 } } }; };
  const h = createItemsHandlers({
    sessions: new Map([['session-a', session]]), journalConvoIdFor: () => 'convo-a',
    client: { create: write, comment: write },
    checkLocalFile: (session, reqPath) => checkLocalUpload({ session, reqPath }),
    uploadLocalFile: (session, reqPath, { redactName }) => resolveAndUploadLocalFile({ session, reqPath, publisher, redactName }),
    // An innocuous alias can resolve to a filename containing a secret.
    resolveRealPath: async (_session, p) => p === './preview.png' ? real : path.resolve(workdir, p),
    redact: fail ? (text) => { if (text === NAME) throw new Error('fixture policy failure'); return text; }
      : createPublishRedactor({ env: {}, throwOnOversize: true }),
  });
  return { h, publisher, writes, real };
}

describe.each(['create', 'comment'])('item %s attachment names', (method) => {
  const base = { roomId: 'session-a', kind: 'task', title: 'Fixture', id: 'item-a', mission: 1 };
  it.each(['listed', 'inline', 'direct-inline'])('masks %s names before upload and item publication', async (kind) => {
    const f = fixture();
    const data = kind === 'listed' ? { attachments: [NAME], body: 'Fixture image' }
      : { body: `![Fixture](./${kind === 'direct-inline' ? NAME : 'preview.png'})`, ...(kind === 'direct-inline' ? { attachments: [NAME] } : {}) };
    const result = await f.h[method]({ ...base, ...data });
    expect(result.status).toBe(201);
    expect(result.body.redacted).toBe(true);
    expect(result.body.note).toContain(OUTBOUND_MASKED);
    const uploaded = f.publisher.uploadMedia.mock.calls[0][0];
    expect(uploaded.filePath).toBe(f.real);
    expect(uploaded.contentType).toBe('image/png');
    expect(uploaded.name).not.toContain(VALUE);
    expect(uploaded.name).toContain('[REDACTED:');
    const body = method === 'create' ? f.writes[0][0] : f.writes[0][1];
    expect(body.attachments[0].name).toBe(uploaded.name);
    expect(JSON.stringify(body)).not.toContain(VALUE);
    if (kind !== 'listed') expect(body.body).toBe('![Fixture](attachment:blob-a)');
  });

  it.each(['listed', 'inline'])('blocks all uploads when a %s filename cannot be checked', async (kind) => {
    const f = fixture({ fail: true });
    const data = kind === 'listed'
      ? { attachments: ['plain.png', NAME], body: 'Fixture image' }
      : { attachments: ['plain.png'], body: '![Fixture](./preview.png)' };
    expect(await f.h[method]({ ...base, ...data })).toEqual({ status: 503, body: { error: OUTBOUND_BLOCKED } });
    expect(f.publisher.uploadMedia).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  });

  it('rejects a body expanded past the limit by masking before uploading a listed file', async () => {
    const f = fixture();
    const body = 'x'.repeat(32749) + '\npassword=abc';
    expect(body.length).toBeLessThanOrEqual(32768);
    const result = await f.h[method]({ ...base, body, attachments: ['plain.png'] });
    expect(result.status).toBe(400);
    expect(f.publisher.uploadMedia).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  });
});
