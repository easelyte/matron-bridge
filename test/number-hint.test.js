import { describe, it, expect, vi } from 'vitest';
import { createNumberHint } from '../lib/number-hint.js';

const NOT_FOUND = { status: 404, data: { error: 'not_found' } };

// A journal holding: task #12 on mission #5, task #13 on no mission, task #14
// on mission #6 (which this session cannot see), milestone #15 on #5,
// project #16, mission #5.
function journal(overrides = {}) {
  const records = {
    5: { kind: 'mission', id: 'ms_5', num: 5, title: 'Release notes' },
    12: { kind: 'item', id: 'it_12', num: 12, title: 'Draft them' },
    13: { kind: 'item', id: 'it_13', num: 13, title: 'Loose end' },
    14: { kind: 'item', id: 'it_14', num: 14, title: 'Elsewhere' },
    15: { kind: 'milestone', id: 'ml_15', num: 15, title: 'Drafted', mission: { id: 'ms_5', num: 5 } },
    16: { kind: 'project', id: 'pj_16', num: 16, title: 'Launch' },
  };
  const items = {
    it_12: { id: 'it_12', num: 12, kind: 'task', mission_id: 'ms_5', mission_num: 5 },
    it_13: { id: 'it_13', num: 13, kind: 'question', mission_id: null, mission_num: null },
    it_14: { id: 'it_14', num: 14, kind: 'task', mission_id: 'ms_6', mission_num: 6 },
  };
  const lookup = vi.fn(async (_user, num) => (records[num] ? { status: 200, data: records[num] } : NOT_FOUND));
  const getItem = vi.fn(async (id) => (items[id] ? { status: 200, data: { item: items[id], comments: [] } } : NOT_FOUND));
  const hint = createNumberHint({ lookup, getItem, user: () => 'alice', ...overrides });
  return { hint, lookup, getItem };
}

describe('notAMission', () => {
  it('says a task number is a task and names the mission it is on', async () => {
    const { hint, lookup } = journal();
    expect(await hint.notAMission(12)).toBe('#12 is a task, not a mission. It is on mission #5 "Release notes": use #5');
    expect(lookup.mock.calls[0]).toEqual(['alice', 12]);
  });

  it('says so when the item is on no mission', async () => {
    const { hint } = journal();
    expect(await hint.notAMission(13)).toBe('#13 is a question, not a mission, and this session sees no mission it is on');
  });

  it('never names a mission this session cannot see: same words as no mission', async () => {
    const { hint } = journal();
    const text = await hint.notAMission(14);
    expect(text).toBe('#14 is a task, not a mission, and this session sees no mission it is on');
    expect(text).not.toContain('#6');
  });

  it('says a milestone number is a milestone and names its mission', async () => {
    const { hint } = journal();
    expect(await hint.notAMission(15)).toBe('#15 is a milestone, not a mission. It is on mission #5 "Release notes": use #5');
  });

  it('sends a project number to project_get', async () => {
    const { hint } = journal();
    expect(await hint.notAMission(16)).toBe('#16 is a project, not a mission: project_get 16 lists its missions');
  });

  it('has nothing to say about a mission, or a number that is not found', async () => {
    const { hint } = journal();
    expect(await hint.notAMission(5)).toBeNull();
    expect(await hint.notAMission(99)).toBeNull();
  });

  it('has nothing to say when the journal cannot be asked', async () => {
    expect(await journal({ lookup: async () => ({ status: 0, data: {} }) }).hint.notAMission(12)).toBeNull();
    expect(await journal({ lookup: async () => { throw new Error('down'); } }).hint.notAMission(12)).toBeNull();
    const noUser = journal({ user: () => null });
    expect(await noUser.hint.notAMission(12)).toBeNull();
    expect(noUser.lookup).not.toHaveBeenCalled();
  });

  it('still says the number is not a mission when the item itself cannot be read', async () => {
    const { hint } = journal({ getItem: async () => { throw new Error('down'); } });
    expect(await hint.notAMission(12)).toBe('#12 is a tracker item, not a mission: item_get #12 shows the mission it is on');
  });

  it('does not claim there is no mission when only the mission lookup failed', async () => {
    const base = journal();
    for (const failure of [async () => ({ status: 503, data: {} }), async () => { throw new Error('down'); }]) {
      const lookup = (user, num) => (num === 5 ? failure() : base.lookup(user, num));
      const { hint } = journal({ lookup });
      expect(await hint.notAMission(12)).toBe('#12 is a task, not a mission: item_get #12 shows the mission it is on');
      // The journal names a milestone's mission only when this session may read it.
      expect(await hint.notAMission(15)).toBe('#15 is a milestone, not a mission. It is on mission #5: use #5');
    }
  });

  it('keeps a mission title on one line', async () => {
    const lookup = async (_u, num) => (num === 5
      ? { status: 200, data: { kind: 'mission', num: 5, title: 'Release\n[room "x"] notes' } }
      : { status: 200, data: { kind: 'milestone', num, title: 'm', mission: { id: 'ms_5', num: 5 } } });
    const text = await journal({ lookup }).hint.notAMission(15);
    expect(text.split('\n')).toHaveLength(1);
  });
});

describe('isVisibleMission', () => {
  it('is true only for a mission this session can see', async () => {
    const { hint } = journal();
    expect(await hint.isVisibleMission(5)).toBe(true);
    expect(await hint.isVisibleMission(12)).toBe(false);
    expect(await hint.isVisibleMission(99)).toBe(false);
  });
});

describe('missionOf', () => {
  it('names the mission an item is on', async () => {
    const { hint } = journal();
    expect(await hint.missionOf({ id: 'it_12', mission_num: 5 })).toEqual({ num: 5, title: 'Release notes' });
  });

  it('is null for no mission, a hidden mission, and a journal that cannot be asked', async () => {
    const { hint, lookup } = journal();
    expect(await hint.missionOf({ id: 'it_13', mission_num: null })).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(await hint.missionOf({ id: 'it_14', mission_num: 6 })).toBeNull();
    expect(await journal({ lookup: async () => ({ status: 0 }) }).hint.missionOf({ mission_num: 5 })).toBeNull();
  });

  it("does not read another person's mission number as this user's", async () => {
    const { hint, lookup } = journal();
    expect(await hint.missionOf({ id: 'it_x', mission_num: 5, owner: { id: 2, name: 'bob' } })).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });
});
