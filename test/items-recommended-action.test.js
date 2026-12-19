// Recommended action: item_create / item_comment take recommended_action
// (one of the actions) and an optional one-line recommended_reason, and
// pass them through to the journal so the apps can draw that button as the
// primary one.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createItemsHandlers } from '../lib/items-tools.js';
import { itemIdemKey } from '../lib/missions-idem.js';
import { withRecommendationNote } from '../lib/items-format.js';

const BUTTONS = ['Approve', 'Hold', 'Rework'];

function fixture() {
  const session = { roomId: '!r:s', workdir: '/w', journalConvoId: 'c1' };
  const sessions = new Map([['!r:s', session]]);
  const client = {
    create: vi.fn(async (body) => ({ status: 201, data: { item: { id: 'it_1', num: 1, actions: body.actions ?? [], recommended_action: body.recommended_action ?? null } } })),
    get: vi.fn(async () => ({ status: 200, data: { item: { id: 'it_1', state: 'open' }, comments: [] } })),
    comment: vi.fn(async (_id, body) => ({ status: 201, data: { item: {}, comment: { id: 'ic_1', actions: body.actions ?? [], recommended_action: body.recommended_action ?? null } } })),
    update: vi.fn(async () => ({ status: 200, data: { item: {} } })),
  };
  const h = createItemsHandlers({ sessions, journalConvoIdFor: (s) => s?.journalConvoId ?? null, client, uploadLocalFile: vi.fn() });
  return { h, client };
}

describe('item_create with recommended_action', () => {
  it('passes the trimmed label and reason through with the actions', async () => {
    const { h, client } = fixture();
    const r = await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS, recommended_action: ' Hold ', recommended_reason: ' Review is still open ' });
    expect(r.status).toBe(201);
    expect(client.create.mock.calls[0][0]).toMatchObject({ actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'Review is still open' });
  });

  it('sends neither field when there is no recommendation, and no reason when none is given', async () => {
    const { h, client } = fixture();
    await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS });
    expect('recommended_action' in client.create.mock.calls[0][0]).toBe(false);
    expect('recommended_reason' in client.create.mock.calls[0][0]).toBe(false);
    await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS, recommended_action: 'Approve' });
    expect(client.create.mock.calls[1][0].recommended_action).toBe('Approve');
    expect('recommended_reason' in client.create.mock.calls[1][0]).toBe(false);
  });

  it('refuses a label not among the actions, no actions, multi_select, a notice, or a bad reason', async () => {
    const { h, client } = fixture();
    for (const extra of [
      { actions: BUTTONS, recommended_action: 'Later' },
      { actions: BUTTONS, recommended_action: 'hold' },
      { recommended_action: 'Hold' },
      { actions: BUTTONS, multi_select: true, recommended_action: 'Hold' },
      { kind: 'notice', recommended_action: 'Seen' },
      { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'x'.repeat(121) },
      { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'two\nlines' },
      { actions: BUTTONS, recommended_reason: 'No label to explain' },
      { actions: BUTTONS, recommended_action: 3 },
    ]) {
      const r = await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(r.body.error, JSON.stringify(extra)).toMatch(/recommended|notice/);
    }
    expect(client.create).not.toHaveBeenCalled();
  });

  it('the error names the labels it must match', async () => {
    const { h } = fixture();
    const r = await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS, recommended_action: 'Later' });
    expect(r.body.error).toContain('"Approve", "Hold", "Rework"');
  });
});

describe('item_comment with recommended_action', () => {
  it('passes it through with the comment\'s buttons', async () => {
    const { h, client } = fixture();
    const r = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Which colour?', actions: ['Red', 'Blue'], recommended_action: 'Blue', recommended_reason: 'Matches the logo' });
    expect(r.status).toBe(201);
    expect(client.comment.mock.calls[0][1]).toMatchObject({ actions: ['Red', 'Blue'], recommended_action: 'Blue', recommended_reason: 'Matches the logo' });
  });

  it('refuses a recommendation on a comment without buttons or with a label it does not offer', async () => {
    const { h, client } = fixture();
    expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Note', recommended_action: 'Blue' })).status).toBe(400);
    expect((await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Which?', actions: ['Red'], recommended_action: 'Blue' })).status).toBe(400);
    expect(client.comment).not.toHaveBeenCalled();
  });
});

describe('recommended_action and idempotency', () => {
  it('a re-send that recommends a different button is not a replay; no recommendation keeps the old key', () => {
    const base = { kind: 'question', title: 'Ready?', actions: BUTTONS };
    const k = (args) => itemIdemKey({ op: 'create', roomId: '!r:s', args, now: 0 });
    expect(k({ ...base, recommended_action: 'Hold' })).not.toBe(k({ ...base, recommended_action: 'Approve' }));
    expect(k({ ...base, recommended_action: 'Hold', recommended_reason: 'a' })).not.toBe(k({ ...base, recommended_action: 'Hold', recommended_reason: 'b' }));
    expect(k({ ...base, recommended_action: 'Hold' })).not.toBe(k(base));
    expect(k({ ...base, recommended_action: '' })).toBe(k(base));
  });
});

describe('tool schema', () => {
  it('item_create and item_comment declare both fields, saying the label must equal one of actions', () => {
    const src = readFileSync(new URL('../ask-user.js', import.meta.url), 'utf8');
    expect(src).toMatch(/RECOMMENDED_ACTION_WHAT = '[^']*must equal one of actions/);
    for (const tool of ['item_create', 'item_comment']) {
      const start = src.indexOf(`'${tool}',`);
      const block = src.slice(start, src.indexOf('server.tool(', start));
      expect(block, tool).toContain('recommended_action: z.string()');
      expect(block, tool).toContain('recommended_reason: z.string()');
    }
  });
});

describe('a journal that does not store the recommendation', () => {
  it('create and comment say the buttons went without it', async () => {
    const { h, client } = fixture();
    client.create.mockImplementation(async (body) => ({ status: 201, data: { item: { id: 'it_1', num: 1, actions: body.actions } } }));
    client.comment.mockImplementation(async (_id, body) => ({ status: 201, data: { item: {}, comment: { id: 'ic_1', actions: body.actions } } }));
    const made = await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS, recommended_action: 'Hold' });
    expect(made.body.recommended_error).toMatch(/did not store the recommendation/);
    expect(withRecommendationNote('Filed #1', made.body)).toBe(`Filed #1\n⚠ ${made.body.recommended_error}`);
    const said = await h.comment({ roomId: '!r:s', id: 'it_1', body: 'Which?', actions: ['Red', 'Blue'], recommended_action: 'Blue' });
    expect(said.body.recommended_error).toMatch(/did not store the recommendation/);
  });

  it('a journal that stores it gets no note, nor does a write without one', async () => {
    const { h } = fixture();
    expect((await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS, recommended_action: 'Hold' })).body.recommended_error).toBeUndefined();
    expect((await h.create({ roomId: '!r:s', kind: 'question', title: 'Ready?', actions: BUTTONS })).body.recommended_error).toBeUndefined();
    expect(withRecommendationNote('Filed #1', {})).toBe('Filed #1');
  });
});

describe('the idempotency key hashes the reason as sent', () => {
  it('a reason that differs only by surrounding spaces is the same write', () => {
    const base = { kind: 'question', title: 'Ready?', actions: BUTTONS, recommended_action: 'Hold' };
    const k = (args) => itemIdemKey({ op: 'create', roomId: '!r:s', args, now: 0 });
    expect(k({ ...base, recommended_reason: '  Wait  ' })).toBe(k({ ...base, recommended_reason: 'Wait' }));
    expect(k({ ...base, recommended_reason: '   ' })).toBe(k(base));
  });
});
