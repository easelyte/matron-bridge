import { describe, it, expect, vi } from 'vitest';
import { createItemsHandlers } from '../lib/items-tools.js';
import { createItemsClient } from '../lib/items-client.js';

function fixture(clientOverrides = {}, extra = {}) {
  const session = { roomId: '!r:s', workdir: '/w', journalConvoId: 'c1' };
  const sessions = new Map([['!r:s', session]]);
  const client = {
    create: vi.fn(async () => ({ status: 201, data: { item: { id: 'it_1', num: 1 } } })),
    list: vi.fn(async () => ({ status: 200, data: { items: [], next_cursor: null } })),
    get: vi.fn(async () => ({ status: 200, data: { item: { id: 'it_1' }, comments: [] } })),
    comment: vi.fn(async () => ({ status: 201, data: { item: {}, comment: { id: 'ic_1' } } })),
    close: vi.fn(async () => ({ status: 200, data: { item: {} } })),
    reopen: vi.fn(async () => ({ status: 200, data: { item: {} } })),
    rank: vi.fn(async () => ({ status: 200, data: { item: {} } })),
    update: vi.fn(async () => ({ status: 200, data: { item: {} } })),
    ...clientOverrides,
  };
  const uploadLocalFile = vi.fn(async (_s, p) => p.endsWith('.png')
    ? { ok: true, media: { blob_ref: 'b-' + p, mime: 'image/png', name: p, size: 3, isImage: true } }
    : { ok: false, status: 404, body: { error: `file not found: ${p}` } });
  const h = createItemsHandlers({ sessions, journalConvoIdFor: (s) => s?.journalConvoId ?? null, client, uploadLocalFile, ...extra });
  return { h, client, session, uploadLocalFile };
}

describe('items handlers', () => {
  it('sends a suggested task with an explicit null awaiting to the journal', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ item: { id: 'it_1' } }), { status: 201 }));
    const { create } = createItemsClient({ baseUrl: 'https://example.com', token: 'fixture', fetchImpl });
    const { h } = fixture({ create });
    const suggestion = { kind: 'task', title: 'Add a garden bench', body: 'Give visitors a place to sit.', labels: ['suggested'], awaiting: null };
    expect((await h.create({ roomId: '!r:s', ...suggestion })).status).toBe(201);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://example.com/items');
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({ ...suggestion, convo_id: 'c1' });
  });

  it('create: uploads local attachments, fills convo_id, passes the body through', async () => {
    const { h, client } = fixture();
    const r = await h.create({ roomId: '!r:s', kind: 'question', title: 'Which?', body: 'A or B', attachments: ['shot.png'], labels: ['ui'] });
    expect(r.status).toBe(201);
    expect(r.body.item.num).toBe(1);
    expect(client.create.mock.calls[0][0]).toMatchObject({
      kind: 'question', title: 'Which?', body: 'A or B', convo_id: 'c1', labels: ['ui'],
      attachments: [{ blob_ref: 'b-shot.png', mime: 'image/png', name: 'shot.png', size: 3 }],
    });
  });

  it('create: a failed upload aborts with that status and never calls the journal', async () => {
    const { h, client } = fixture();
    const r = await h.create({ roomId: '!r:s', kind: 'task', title: 'T', attachments: ['nope.txt'] });
    expect(r.status).toBe(404);
    expect(client.create).not.toHaveBeenCalled();
  });

  // The journal 400s a bad create AFTER the blobs are uploaded, and unreferenced
  // blobs are not reaped, so everything it would reject is checked first.
  it('create: a supersedes id that does not exist fails before any upload', async () => {
    const { h, client, uploadLocalFile } = fixture({ get: vi.fn(async () => ({ status: 404, data: { error: 'not found' } })) });
    const r = await h.create({ roomId: '!r:s', kind: 'decision', title: 'D', attachments: ['shot.png'], supersedes: 'it_999' });
    expect(r.status).toBe(400);
    expect(client.get).toHaveBeenCalledWith('it_999');
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
  });

  it('create: a missing supersedes is also caught before a body-referenced local image is uploaded', async () => {
    const { h, client, uploadLocalFile } = fixture({ get: vi.fn(async () => ({ status: 404, data: { error: 'not found' } })) });
    const r = await h.create({ roomId: '!r:s', kind: 'decision', title: 'D', body: 'see ![shot](shot.png)', supersedes: 'it_999' });
    expect(r.status).toBe(400);
    expect(client.get).toHaveBeenCalledWith('it_999');
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
  });

  it('create: a remote image or plain body does not trigger the supersedes pre-check', async () => {
    const { h, client } = fixture();
    await h.create({ roomId: '!r:s', kind: 'decision', title: 'D', body: 'see ![x](https://x.example/a.png)', supersedes: 'it_2' });
    expect(client.get).not.toHaveBeenCalled();
  });

  it('create: supersedes is not pre-checked when there is nothing to upload', async () => {
    const { h, client } = fixture();
    await h.create({ roomId: '!r:s', kind: 'decision', title: 'D', supersedes: 'it_2' });
    expect(client.get).not.toHaveBeenCalled();
    expect(client.create.mock.calls[0][0]).toMatchObject({ supersedes: 'it_2' });
  });

  it('create: invalid labels are rejected before any upload', async () => {
    const { h, client, uploadLocalFile } = fixture();
    const base = { roomId: '!r:s', kind: 'task', title: 'T' };
    const r = await h.create({ ...base, attachments: ['shot.png'], labels: Array.from({ length: 51 }, (_, i) => `l${i}`) });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/labels/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
    for (const labels of [['x'.repeat(41)], [''], ['  '], [7], 'ui']) {
      expect((await h.create({ ...base, labels })).status).toBe(400);
    }
  });

  it('create: the secret label is reserved for the bridge, in any case or spacing', async () => {
    const { h, client, uploadLocalFile } = fixture();
    for (const label of ['secret', 'Secret', ' SECRET ']) {
      const r = await h.create({ roomId: '!r:s', kind: 'question', title: 'Need a key', attachments: ['shot.png'], labels: ['ui', label] });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/reserved/);
      expect(r.body.error).toMatch(/request_secret/);
    }
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
    // A label that merely contains the word is fine.
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'Rotate', labels: ['secret-rotation'] })).status).toBe(201);
  });

  it('create: the approval-key-setup label is reserved for the bridge, in any case or spacing', async () => {
    const { h, client } = fixture();
    for (const label of ['approval-key-setup', 'Approval-Key-Setup', ' APPROVAL-KEY-SETUP ']) {
      const r = await h.create({ roomId: '!r:s', kind: 'notice', title: 'Set up a key', labels: [label] });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/reserved for the bridge's own approval-key notice/);
    }
    expect(client.create).not.toHaveBeenCalled();
  });

  it('create: invalid links are rejected before any upload', async () => {
    const { h, client, uploadLocalFile } = fixture();
    const base = { roomId: '!r:s', kind: 'task', title: 'T' };
    const r = await h.create({ ...base, attachments: ['shot.png'], links: [{ url: 'javascript:alert(1)' }] });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/links/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
    const bad = [
      { url: 'https://x' }, // wrapped in an object, not an array
      Array.from({ length: 51 }, () => ({ url: 'https://x.example' })),
      [{}], [{ url: 5 }], [{ url: 'ftp://x.example/f' }],
      [{ url: 'https://x.example/' + 'a'.repeat(2049) }],
      [{ url: 'https://x.example', title: 5 }],
      [{ url: 'https://x.example', title: 'x'.repeat(201) }],
    ];
    for (const links of bad) {
      expect((await h.create({ ...base, links })).status).toBe(400);
    }
  });

  it('create: well-formed labels and links (including matron://) still upload and pass through', async () => {
    const { h, client, uploadLocalFile } = fixture();
    const labels = Array.from({ length: 50 }, (_, i) => `l${i}`);
    const links = [{ url: 'https://x.example/a', title: 'A' }, { url: 'matron://item/it_1' }];
    const r = await h.create({ roomId: '!r:s', kind: 'task', title: 'T', attachments: ['shot.png'], labels, links });
    expect(r.status).toBe(201);
    expect(uploadLocalFile).toHaveBeenCalled();
    expect(client.create.mock.calls[0][0]).toMatchObject({ labels, links });
  });

  it('create: uploads overlap, at most four at once, and attachments stay in the order listed', async () => {
    let running = 0;
    let peak = 0;
    const paths = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'];
    const uploadLocalFile = vi.fn(async (_s, p) => {
      running++;
      peak = Math.max(peak, running);
      // Later files finish first.
      await new Promise((r) => setTimeout(r, 2 * (paths.length - paths.indexOf(p))));
      running--;
      return { ok: true, media: { blob_ref: 'b-' + p, mime: 'image/png', name: p, size: 3 } };
    });
    const { h, client } = fixture({}, { uploadLocalFile });
    const r = await h.create({ roomId: '!r:s', kind: 'task', title: 'T', attachments: paths });
    expect(r.status).toBe(201);
    expect(peak).toBe(4);
    expect(client.create.mock.calls[0][0].attachments.map((a) => a.name)).toEqual(paths);
  });

  it('create: the earliest failure in the list is reported, and files not yet started are not uploaded', async () => {
    const uploadLocalFile = vi.fn(async (_s, p) => {
      if (p === 'late.txt') return { ok: false, status: 500, body: { error: 'late' } };
      await new Promise((r) => setTimeout(r, 5));
      if (p === 'early.txt') return { ok: false, status: 404, body: { error: 'early' } };
      return { ok: true, media: { blob_ref: 'b-' + p, mime: 'image/png', name: p, size: 3 } };
    });
    const { h, client } = fixture({}, { uploadLocalFile });
    const r = await h.create({ roomId: '!r:s', kind: 'task', title: 'T', attachments: ['early.txt', 'a.png', 'b.png', 'late.txt', 'never.png'] });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('early');
    expect(uploadLocalFile.mock.calls.map((c) => c[1])).not.toContain('never.png');
    expect(client.create).not.toHaveBeenCalled();
  });

  it('create: a path that fails its check refuses the write before any file uploads', async () => {
    const checkLocalFile = vi.fn(async (_s, p) => (p === 'nope.png'
      ? { ok: false, status: 404, body: { error: `file not found: ${p}` } }
      : { ok: true }));
    const { h, client, uploadLocalFile } = fixture({}, { checkLocalFile });
    const r = await h.create({ roomId: '!r:s', kind: 'task', title: 'T', attachments: ['a.png', 'nope.png', 'b.png'] });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('file not found: nope.png');
    expect(checkLocalFile).toHaveBeenCalledTimes(3);
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
  });

  it('create: validates kind and title', async () => {
    const { h } = fixture();
    expect((await h.create({ roomId: '!r:s', kind: 'bug', title: 'T' })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: '' })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'x'.repeat(201) })).status).toBe(400);
  });

  it('create: passes trimmed actions through to the journal', async () => {
    const { h, client } = fixture();
    const r = await h.create({ roomId: '!r:s', kind: 'question', title: 'Go?', actions: [' Go ', 'No'] });
    expect(r.status).toBe(201);
    expect(client.create.mock.calls[0][0]).toMatchObject({ actions: ['Go', 'No'] });
  });

  it('create: [] actions passes an empty array through', async () => {
    const { h, client } = fixture();
    await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: [] });
    expect(client.create.mock.calls[0][0]).toMatchObject({ actions: [] });
  });

  it('create: omitting actions omits the field entirely', async () => {
    const { h, client } = fixture();
    await h.create({ roomId: '!r:s', kind: 'task', title: 'T' });
    expect(client.create.mock.calls[0][0]).not.toHaveProperty('actions');
  });

  it('create: rejects more than 4 actions, a non-string entry, an over-long or empty label, control characters, and case-insensitive duplicates', async () => {
    const { h, client } = fixture();
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['A', 'B', 'C', 'D', 'E'] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: [1] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['x'.repeat(41)] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['  '] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['a\nb'] })).status).toBe(400);
    // U+2028/U+2029 (line/paragraph separator) read as a line break in
    // rendered text just like \n does, so a plain \x00-\x1f check would miss
    // them — reject alongside ordinary control characters.
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['a b'] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['a b'] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: ['Go', 'go'] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'task', title: 'T', actions: 'Go' })).status).toBe(400);
    expect(client.create).not.toHaveBeenCalled();
  });

  it('create: a notice goes to the journal with no actions of its own; any actions but its Seen are refused here', async () => {
    const { h, client } = fixture();
    const r = await h.create({ roomId: '!r:s', kind: 'notice', title: 'Needs you in a browser' });
    expect(r.status).toBe(201);
    expect(client.create.mock.calls[0][0]).toMatchObject({ kind: 'notice', title: 'Needs you in a browser', convo_id: 'c1' });
    expect(client.create.mock.calls[0][0]).not.toHaveProperty('actions');
    const refused = await h.create({ roomId: '!r:s', kind: 'notice', title: 'N', actions: ['Go'] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/its own Seen button/);
    expect((await h.create({ roomId: '!r:s', kind: 'notice', title: 'N', actions: [] })).status).toBe(400);
    expect((await h.create({ roomId: '!r:s', kind: 'notice', title: 'N', actions: ['Seen'] })).status).toBe(201);
    expect(client.create).toHaveBeenCalledTimes(2);
    expect((await h.list({ roomId: '!r:s', kind: 'notice' })).status).toBe(200);
  });

  it('session guards: 400 no roomId, 404 unknown session, 409 no convo yet', async () => {
    const { h, session } = fixture();
    expect((await h.list({})).status).toBe(400);
    expect((await h.list({ roomId: '!other:s' })).status).toBe(404);
    session.journalConvoId = null;
    expect((await h.list({ roomId: '!r:s' })).status).toBe(409);
  });

  it('list: scope convo filters by the session convo; scope all does not; state any drops the filter', async () => {
    const { h, client } = fixture();
    await h.list({ roomId: '!r:s' });
    expect(client.list.mock.calls[0][0]).toMatchObject({ convo: 'c1', state: 'open', sort: 'rank' });
    await h.list({ roomId: '!r:s', scope: 'all', state: 'any', awaiting: 'user' });
    expect(client.list.mock.calls[1][0].convo).toBeUndefined();
    expect(client.list.mock.calls[1][0].state).toBeUndefined();
    expect(client.list.mock.calls[1][0].awaiting).toBe('user');
    expect((await h.list({ roomId: '!r:s', scope: 'mine' })).status).toBe(400);
  });

  it('list: since sorts by recency, otherwise by the backlog rank', async () => {
    // `rank` is the order the user dragged the backlog into — the answer to
    // "what next". `since` asks a different question ("what changed while I
    // was away"), which rank would answer oldest-untouched-first.
    const { h, client } = fixture();
    await h.list({ roomId: '!r:s', since: 1725800000000 });
    expect(client.list.mock.calls[0][0]).toMatchObject({ since: 1725800000000, sort: 'updated' });
    await h.list({ roomId: '!r:s' });
    expect(client.list.mock.calls[1][0].sort).toBe('rank');
  });

  it('list: rejects an over-long or non-string label with a 400 naming the field', async () => {
    const { h, client } = fixture();
    const r = await h.list({ roomId: '!r:s', label: 'x'.repeat(41) });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/label/);
    expect((await h.list({ roomId: '!r:s', label: 7 })).status).toBe(400);
    expect(client.list).not.toHaveBeenCalled();
    expect((await h.list({ roomId: '!r:s', label: 'x'.repeat(40) })).status).toBe(200);
  });

  it('list / create: a 404 means the journal has no /items routes, and says which upgrade is missing', async () => {
    // Neither route has an item id in its path, so a 404 cannot be "no such
    // item" — a bare "not found" would read to the model as an empty backlog.
    const { h } = fixture({
      list: vi.fn(async () => ({ status: 404, data: { error: 'Not Found' } })),
      create: vi.fn(async () => ({ status: 404, data: { error: 'Not Found' } })),
    });
    for (const r of [
      await h.list({ roomId: '!r:s' }),
      await h.create({ roomId: '!r:s', kind: 'task', title: 'T' }),
    ]) {
      expect(r.status).toBe(404);
      expect(r.body.error).toMatch(/does not have the \/items routes yet/);
      expect(r.body.error).toMatch(/matron-journal PR #73/);
    }
    // An item-addressed 404 still means "no such item" — untouched.
    const { h: h2 } = fixture({ get: vi.fn(async () => ({ status: 404, data: { error: 'no such item' } })) });
    expect((await h2.get({ roomId: '!r:s', id: 'it_9' })).body.error).toBe('no such item');
  });

  it('list: passes through cursor', async () => {
    const { h, client } = fixture();
    await h.list({ roomId: '!r:s', cursor: 'cur_1', limit: 10 });
    expect(client.list.mock.calls[0][0]).toMatchObject({ cursor: 'cur_1', limit: 10 });
  });

  it('get: the item and its comments download side by side and keep the thread order', async () => {
    const item = { id: 'it_1', attachments: [{ blob_ref: 'b0', name: '0.csv', mime: 'text/csv' }] };
    const comments = [1, 2, 3].map((n) => ({ id: `ic_${n}`, attachments: [{ blob_ref: `b${n}`, name: `${n}.csv`, mime: 'text/csv' }] }));
    let running = 0;
    let peak = 0;
    const saveAttachments = vi.fn(async (_s, list) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return list.map((a) => ({ ...a, path: `/files/${a.name}` }));
    });
    const { h } = fixture({ get: vi.fn(async () => ({ status: 200, data: { item, comments } })) }, { saveAttachments });
    const r = await h.get({ roomId: '!r:s', id: 'it_1' });
    expect(peak).toBe(4);
    expect(r.body.item.attachments[0].path).toBe('/files/0.csv');
    expect(r.body.comments.map((c) => c.id)).toEqual(['ic_1', 'ic_2', 'ic_3']);
  });

  it('get: downloads each comment\'s file attachments through saveAttachments and returns their paths', async () => {
    const thread = { item: { id: 'it_1' }, comments: [
      { id: 'ic_1', body: 'x', attachments: [{ blob_ref: 'b1', name: 'audit.csv', mime: 'text/csv', size: 3 }] },
      { id: 'ic_2', body: 'y', attachments: [] },
    ] };
    const saveAttachments = vi.fn(async (_s, atts) => atts.map((a) => ({ ...a, path: `/files/${a.name}` })));
    const { h, session } = fixture({ get: vi.fn(async () => ({ status: 200, data: thread })) }, { saveAttachments });
    const r = await h.get({ roomId: '!r:s', id: 'it_1' });
    expect(r.status).toBe(200);
    expect(saveAttachments).toHaveBeenCalledTimes(1);
    expect(saveAttachments.mock.calls[0][0]).toBe(session);
    expect(r.body.comments[0].attachments[0].path).toBe('/files/audit.csv');
    expect(r.body.comments[1]).toBe(thread.comments[1]);
    // The journal's own object is not mutated.
    expect(thread.comments[0].attachments[0]).not.toHaveProperty('path');
  });

  it('get: a saver failure or its absence leaves the thread as the journal sent it', async () => {
    const thread = { item: { id: 'it_1' }, comments: [{ id: 'ic_1', body: 'x', attachments: [{ blob_ref: 'b1', name: 'a.csv', mime: 'text/csv' }] }] };
    const { h } = fixture({ get: vi.fn(async () => ({ status: 200, data: thread })) }, { saveAttachments: vi.fn(async () => { throw new Error('boom'); }) });
    expect((await h.get({ roomId: '!r:s', id: 'it_1' })).body.comments[0]).toBe(thread.comments[0]);
    const { h: h2 } = fixture({ get: vi.fn(async () => ({ status: 200, data: thread })) });
    expect((await h2.get({ roomId: '!r:s', id: 'it_1' })).body).toBe(thread);
  });

  it('get / close / reopen / reorder pass through; journal status 0 becomes 502', async () => {
    const { h, client } = fixture({ get: vi.fn(async () => ({ status: 0, data: { error: 'journal unreachable' } })) });
    expect(await h.get({ roomId: '!r:s', id: '#3' })).toEqual({ status: 502, body: { error: 'journal unreachable' } });
    expect((await h.close({ roomId: '!r:s', id: 'it_1', resolution: 'done', comment: 'shipped' })).status).toBe(200);
    // Each write names the calling session's conversation, so the thread can
    // say which session wrote the note.
    expect(client.close.mock.calls[0]).toEqual(['it_1', { resolution: 'done', as_convo_id: 'c1', comment: 'shipped' }]);
    expect((await h.close({ roomId: '!r:s', id: 'it_1', resolution: 'meh' })).status).toBe(400);
    expect((await h.reopen({ roomId: '!r:s', id: 'it_1' })).status).toBe(200);
    expect(client.reopen.mock.calls[0]).toEqual(['it_1', { as_convo_id: 'c1' }]);
    expect((await h.reorder({ roomId: '!r:s', id: 'it_1', position: 'top' })).status).toBe(200);
    expect((await h.reorder({ roomId: '!r:s', id: 'it_1' })).status).toBe(400);
  });

  it('reorder: requires exactly one of position/after/before', async () => {
    const { h, client } = fixture();
    expect((await h.reorder({ roomId: '!r:s', id: 'it_1', after: 'it_2' })).status).toBe(200);
    expect(client.rank.mock.calls[0]).toEqual(['it_1', { after: 'it_2' }]);
    expect((await h.reorder({ roomId: '!r:s', id: 'it_1', before: 'it_3' })).status).toBe(200);
    const r = await h.reorder({ roomId: '!r:s', id: 'it_1', position: 'top', after: 'it_2' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/position|after|before/);
    expect((await h.reorder({ roomId: '!r:s', id: 'it_1', position: 'sideways' })).status).toBe(400);
  });

  it('comment: requires body or attachments; uploads attachments', async () => {
    const { h, client } = fixture();
    expect((await h.comment({ roomId: '!r:s', id: 'it_1' })).status).toBe(400);
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', attachments: ['a.png'] });
    expect(r.status).toBe(201);
    expect(client.comment.mock.calls[0][1].attachments[0].blob_ref).toBe('b-a.png');
  });

  it('comment: awaiting sets item state via update after a successful comment', async () => {
    const { h, client } = fixture();
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'agent' });
    expect(r.status).toBe(201);
    expect(client.update.mock.calls[0]).toEqual(['it_1', { awaiting: 'agent' }]);
  });

  it('comment: awaiting null clears the awaiting state', async () => {
    const { h, client } = fixture();
    await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: null });
    expect(client.update.mock.calls[0]).toEqual(['it_1', { awaiting: null }]);
  });

  it('comment: invalid awaiting is a 400 naming the field, without calling comment or update', async () => {
    const { h, client } = fixture();
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'nobody' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/awaiting/);
    expect(client.comment).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
  });

  it('comment: awaiting update failure does not fail the comment, but reports awaiting_error', async () => {
    const { h } = fixture({ update: vi.fn(async () => ({ status: 409, data: { error: 'conflict' } })) });
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'user' });
    expect(r.status).toBe(201);
    expect(r.body.comment.id).toBe('ic_1');
    expect(r.body.awaiting_error).toBe('conflict');
  });

  it('comment: awaiting_error is never undefined, whatever the journal answered', async () => {
    // formatCommentAck reports the key's PRESENCE as a failure, so an
    // error-less body must still name what went wrong.
    const { h } = fixture({ update: vi.fn(async () => ({ status: 500, data: {} })) });
    expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'user' })).body.awaiting_error)
      .toBe('HTTP 500');
    // A 2xx this handler does not accept as success is still a failure — and
    // still names itself rather than reading as "unknown error".
    const { h: h2 } = fixture({ update: vi.fn(async () => ({ status: 202, data: {} })) });
    expect((await h2.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'user' })).body.awaiting_error)
      .toBe('HTTP 202');
    const { h: h3 } = fixture({ update: vi.fn(async () => ({ status: 0, data: { error: 'journal unreachable' } })) });
    expect((await h3.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'user' })).body.awaiting_error)
      .toBe('journal unreachable');
  });

  it('comment: actions are validated, trimmed and sent on the comment; the journal hands the item over, so no awaiting PATCH', async () => {
    const { h, client } = fixture();
    client.comment.mockResolvedValueOnce({ status: 201, data: { item: { num: 7, title: 'T', awaiting: 'user' }, comment: { id: 'ic_1', actions: ['Merge', 'Wait'] } } });
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Merge it?', actions: [' Merge ', 'Wait'] });
    expect(r.status).toBe(201);
    expect(client.comment.mock.calls[0][1]).toEqual({ body: 'Merge it?', as_convo_id: 'c1', actions: ['Merge', 'Wait'] });
    expect(client.update).not.toHaveBeenCalled();
    expect(r.body).not.toHaveProperty('actions_error');
    // awaiting:'user' alongside says the same thing — still one write.
    client.comment.mockResolvedValueOnce({ status: 201, data: { item: {}, comment: { id: 'ic_2', actions: ['Go'] } } });
    await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Go?', actions: ['Go'], awaiting: 'user' });
    expect(client.update).not.toHaveBeenCalled();
  });

  it('comment: bad actions, or actions with an awaiting that is not the user, are a 400 before anything is sent', async () => {
    const { h, client } = fixture();
    for (const actions of [['a', 'b', 'c', 'd', 'e'], ['Go', 'go'], [''], ['x'.repeat(41)], ['two\nlines'], 'Go', [1]]) {
      expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions })).status, JSON.stringify(actions)).toBe(400);
    }
    for (const awaiting of ['agent', null]) {
      const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'], awaiting });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/awaiting/);
    }
    expect(client.comment).not.toHaveBeenCalled();
  });

  it('comment: an empty actions list is an ordinary comment', async () => {
    const { h, client } = fixture();
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'fyi', actions: [], awaiting: 'agent' });
    expect(r.status).toBe(201);
    expect(client.comment.mock.calls[0][1]).toEqual({ body: 'fyi', as_convo_id: 'c1' });
    expect(client.update).toHaveBeenCalledWith('it_1', { awaiting: 'agent' });
  });

  it('comment: actions on a closed item (journal 409) says to reopen first', async () => {
    const { h, client } = fixture({ get: vi.fn(async () => ({ status: 200, data: { item: { id: 'it_1', state: 'closed' }, comments: [] } })) });
    client.comment.mockResolvedValueOnce({ status: 409, data: { error: 'conflict' } });
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'] });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/item_reopen/);
    expect(client.update).not.toHaveBeenCalled();
  });

  it('comment: actions on a closed item still get the reopen hint when a retry key was sent', async () => {
    // ask-user.js sends an idem_key on every comment, so the hint cannot depend on its absence.
    const closed = () => ({ status: 200, data: { item: { id: 'it_1', state: 'closed' }, comments: [] } });
    const { h, client } = fixture({ get: vi.fn(async () => closed()) });
    client.comment.mockResolvedValueOnce({ status: 409, data: { error: 'conflict' } });
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'], idem_key: 'k' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/item_reopen/);
    // A named journal code is taken as given, without a lookup.
    const named = fixture();
    named.client.comment.mockResolvedValueOnce({ status: 409, data: { error: 'item_closed' } });
    expect((await named.h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'], idem_key: 'k' })).body.error).toMatch(/item_reopen/);
    expect(named.client.get).not.toHaveBeenCalled();
  });

  it('comment: an idem-key conflict on an open item keeps the journal error, not the closed hint', async () => {
    const { h, client } = fixture();
    client.comment.mockResolvedValueOnce({ status: 409, data: { error: 'idem_key_conflict' } });
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'], idem_key: 'k' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('idem_key_conflict');
    // An unnamed 409 on an item that is open is not the closed hint either.
    const open = fixture();
    open.client.comment.mockResolvedValueOnce({ status: 409, data: { error: 'conflict' } });
    expect((await open.h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'], idem_key: 'k' })).body.error).toBe('conflict');
  });

  it('comment: a journal that drops the buttons is reported, and the item is still handed to the user', async () => {
    const { h, client } = fixture();
    // The pre-contract journal: a plain comment, no `actions` on it.
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Merge it?', actions: ['Merge'] });
    expect(r.status).toBe(201);
    expect(r.body.actions_error).toMatch(/does not store buttons/);
    expect(client.update).toHaveBeenCalledWith('it_1', { awaiting: 'user' });
    // ...and the same when it answers with an empty list.
    client.comment.mockResolvedValueOnce({ status: 201, data: { item: {}, comment: { id: 'ic_3', actions: [] } } });
    expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'q', actions: ['Go'] })).body).toHaveProperty('actions_error');
  });

  it('comment: does not call update when awaiting is not provided', async () => {
    const { h, client } = fixture();
    await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok' });
    expect(client.update).not.toHaveBeenCalled();
  });

  it('comment: does not call update when the comment itself fails', async () => {
    const { h, client } = fixture({ comment: vi.fn(async () => ({ status: 404, data: { error: 'not_found' } })) });
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'ok', awaiting: 'user' });
    expect(r.status).toBe(404);
    expect(client.update).not.toHaveBeenCalled();
  });

  it('move: sets or clears the item mission through PATCH; validates the target', async () => {
    const { h, client } = fixture();
    expect((await h.move({ roomId: '!r:s', id: 'it_1' })).status).toBe(400);
    expect((await h.move({ roomId: '!r:s', id: 'it_1', mission: 'sixty' })).status).toBe(400);
    for (const bad of [0, -1, 61.5, '#0', '#007', '#abc', '', undefined]) {
      expect((await h.move({ roomId: '!r:s', id: 'it_1', mission: bad })).status, `mission ${JSON.stringify(bad)}`).toBe(400);
    }
    expect(client.update).not.toHaveBeenCalled();
    expect((await h.move({ roomId: '!r:s', id: 'it_1', mission: 61 })).status).toBe(200);
    expect(client.update.mock.calls[0]).toEqual(['it_1', { mission: '#61' }]);
    expect((await h.move({ roomId: '!r:s', id: '#4', mission: '#62' })).status).toBe(200);
    expect(client.update.mock.calls[1]).toEqual(['#4', { mission: '#62' }]);
    expect((await h.move({ roomId: '!r:s', id: 'it_1', mission: null })).status).toBe(200);
    expect(client.update.mock.calls[2]).toEqual(['it_1', { mission: null }]);
  });
});

describe('item_comment add_labels', () => {
  const make = (labels) => fixture({ get: vi.fn(async () => ({ status: 200, data: { item: { id: 'it_1', labels } } })) });

  it('refuses to add the reserved secret label', async () => {
    const { h, client } = fixture();
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'x', add_labels: ['dispatched', 'Secret'] });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/reserved/);
    expect(client.comment).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
  });

  it('refuses to add the reserved approval-key-setup label', async () => {
    const { h, client } = fixture();
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'x', add_labels: ['approval-key-setup'] });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/reserved/);
    expect(client.comment).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
  });

  it('adds to the labels the item has, never replacing them', async () => {
    const { h, client } = make(['spare-allowance']);
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'started', add_labels: ['dispatched', 'dispatched'] });
    expect(r.status).toBe(201);
    expect(client.update.mock.calls[0]).toEqual(['it_1', { labels: ['spare-allowance', 'dispatched'] }]);
    expect(r.body.labels_added).toEqual(['dispatched']);
  });

  it('writes nothing when the label is already there, and refuses bad labels before posting', async () => {
    const { h, client } = make(['spare-allowance', 'dispatched']);
    await h.comment({ roomId: '!r:s', id: 'it_1', body: 'again', add_labels: ['dispatched'] });
    expect(client.update).not.toHaveBeenCalled();
    expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'x', add_labels: [''] })).status).toBe(400);
    expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'x', add_labels: 'dispatched' })).status).toBe(400);
    expect(client.comment).toHaveBeenCalledTimes(1);
  });
});

describe("an item's mission", () => {
  const HINT = '#12 is a task, not a mission. It is on mission #5 "Release notes": use #5';

  it('get: adds the mission the item is on, as this session sees it', async () => {
    const item = { id: 'it_1', num: 12, mission_num: 5 };
    const missionOf = vi.fn(async () => ({ num: 5, title: 'Release notes' }));
    const { h } = fixture({ get: vi.fn(async () => ({ status: 200, data: { item, comments: [] } })) }, { numbers: { missionOf } });
    const r = await h.get({ roomId: '!r:s', id: '#12' });
    expect(r.body).toEqual({ item, comments: [], on_mission: { num: 5, title: 'Release notes' } });
    expect(missionOf).toHaveBeenCalledWith(item);
  });

  it('get: adds it on a box that also downloads attachments', async () => {
    const { h } = fixture({}, { numbers: { missionOf: async () => ({ num: 5, title: 'M' }) }, saveAttachments: async (_s, a) => a });
    expect((await h.get({ roomId: '!r:s', id: 'it_1' })).body.on_mission).toEqual({ num: 5, title: 'M' });
  });

  it('get: leaves it out when there is none to show, and never fails the read over it', async () => {
    const none = fixture({}, { numbers: { missionOf: async () => null } });
    expect((await none.h.get({ roomId: '!r:s', id: 'it_1' })).body).not.toHaveProperty('on_mission');
    const missing = fixture({ get: vi.fn(async () => ({ status: 404, data: { error: 'not_found' } })) }, { numbers: { missionOf: vi.fn() } });
    expect((await missing.h.get({ roomId: '!r:s', id: 'it_1' })).status).toBe(404);
  });

  it('move: a task number given as the mission is explained; other failures are not touched', async () => {
    const gone = { update: vi.fn(async () => ({ status: 404, data: { error: 'not_found' } })) };
    const notAMission = vi.fn(async () => HINT);
    const { h } = fixture(gone, { numbers: { notAMission } });
    expect(await h.move({ roomId: '!r:s', id: 'it_1', mission: 12 })).toEqual({ status: 404, body: { error: HINT } });
    expect(await h.move({ roomId: '!r:s', id: 'it_1', mission: '#12' })).toEqual({ status: 404, body: { error: HINT } });
    expect(notAMission.mock.calls).toEqual([[12], [12]]);
    expect(await h.move({ roomId: '!r:s', id: 'it_1', mission: null })).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(notAMission).toHaveBeenCalledTimes(2);
    const quiet = fixture(gone, { numbers: { notAMission: async () => null } });
    expect(await quiet.h.move({ roomId: '!r:s', id: 'it_1', mission: 12 })).toEqual({ status: 404, body: { error: 'not_found' } });
  });
});
