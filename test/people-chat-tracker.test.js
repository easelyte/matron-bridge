import { describe, expect, it, vi } from 'vitest';
import { claudeCall } from '../lib/people-chat-call-claude.js';
import { createTrackerShares } from '../lib/people-chat-tracker.js';

const priya = { name: 'Priya' };
const onMission = { subject_kind: 'mission', subject_id: 'ms_1', state: 'active', grantee: priya, mission: { id: 'ms_1', num: 61 } };
const onProject = { subject_kind: 'project', subject_id: 'pj_1', state: 'active', grantee: { name: 'Alex' }, project: { id: 'pj_1', num: 7 } };
const world = {
  '/items/%2312': { item: { mission_id: 'ms_1' } }, '/items/it_2': { item: { mission_id: 'ms_2' } }, '/items/%233': { item: { mission_id: null } },
  '/items/%234': { item: {} },
  '/missions/ms_1': { mission: { id: 'ms_1', project_id: null } }, '/missions/%2361': { mission: { id: 'ms_1', project_id: null } },
  '/missions/ms_2': { mission: { id: 'ms_2', project_id: 'pj_1' } }, '/missions/%2370': { mission: { id: 'ms_9', project_id: 'pj_9' } },
};
function setup({ grants = [onMission, onProject], github = null, current = { id: null }, currentMission = async () => current, more = {} } = {}) {
  const answers = { '/grants?direction=out': { grants }, '/me': { user: {}, github }, ...world, ...more };
  const request = vi.fn(async (_method, path) => (answers[path] ? { status: 200, data: answers[path] } : { status: 404, data: {} }));
  const ask = createTrackerShares({ request, currentMission });
  return { request, ask: (name, input = {}) => ask({}, claudeCall({ tool_name: `mcp__ask-user__${name}`, tool_input: input })) };
}
const withPriya = { shared: true, people: ['Priya'] };
const withAlex = { shared: true, people: ['Alex'] };

describe('whether somebody else can read a tracker write', () => {
  it('follows the item, the mission and its project', async () => {
    const f = setup();
    for (const [name, input, expected] of [
      ['item_comment', { id: '#12' }, withPriya], ['item_close', { id: 'it_2' }, withAlex], ['item_comment', { id: '#3' }, { shared: false }],
      ['item_move', { id: '#3', mission: 61 }, withPriya], ['item_move', { id: '#3', mission: null }, { shared: false }],
      ['mission_update', { mission: 61 }, withPriya], ['mission_status', { mission: 70 }, { shared: false }], ['mission_update', { mission: 70, project: 7 }, withAlex],
      ['project_update', { num: 7 }, withAlex], ['project_status', { num: 8 }, { shared: false }], ['project_merge', { num: 8, into: 7 }, withAlex],
      ['project_create', {}, { shared: false }], ['mission_create', { project: 7 }, withAlex], ['mission_create', { project: 8 }, { shared: false }],
    ]) expect([name, input, await f.ask(name, input)]).toEqual([name, input, expected]);
  });

  it('takes the mission this chat is on when none is named', async () => {
    for (const name of ['item_create', 'milestone_post', 'mission_status', 'mission_close']) {
      expect(await setup({ current: { id: 'ms_1' } }).ask(name)).toEqual(withPriya);
      expect(await setup().ask(name)).toEqual({ shared: false });
      expect(await setup({ current: { err: {} } }).ask(name)).toEqual({ shared: null });
    }
  });

  it('asks for nothing more when nothing is shared, or only offered to its own person', async () => {
    const f = setup({ grants: [{ ...onMission, state: 'awaiting_owner' }] });
    expect(await f.ask('item_comment', { id: '#12' })).toEqual({ shared: false });
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it('is yes for work of somebody else', async () => {
    expect(await setup({ grants: [] }).ask('item_comment', { id: '#12', shared_by: 'Priya' })).toEqual(withPriya);
  });

  it('doesn\'t wait for an answer longer than the hook does', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const asked = setup({ currentMission: () => { vi.setSystemTime(Date.now() + 60_000); return new Promise(() => {}); } }).ask('item_create');
      expect(await asked).toEqual({ shared: null });
    } finally { vi.useRealTimers(); }
  });

  it('can\'t be told when something is missing', async () => {
    const unknown = { shared: null };
    expect(await setup().ask('item_comment', { id: '#99' })).toEqual(unknown);
    expect(await setup().ask('item_comment', { id: '#4' })).toEqual(unknown);
    // The journal may put a new mission in a project that is shared.
    expect(await setup().ask('mission_start')).toEqual(unknown);
    expect(await setup({ github: { login: 'sam' }, grants: [] }).ask('item_comment', { id: '#3' })).toEqual(unknown);
    expect(await setup({ more: { '/grants?direction=out': {} } }).ask('item_comment', { id: '#3' })).toEqual(unknown);
    expect(await setup({ more: { '/me': null } }).ask('item_comment', { id: '#3' })).toEqual(unknown);
    expect(await setup({ grants: [{ ...onProject, subject_id: null, project: null }] }).ask('item_comment', { id: 'it_2' })).toEqual(unknown);
  });
});
