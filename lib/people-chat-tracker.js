// Whether somebody else can read what a tracker tool of a people chat's
// session is about to write (docs/people-chats.md). Only asked in a turn that
// used something private. Nothing here knows which agent it is.
import { setTimeout as delay } from 'node:timers/promises';

const WRITES = new Set([
  'item_create', 'item_comment', 'item_close', 'item_reopen', 'item_reorder', 'item_handover', 'item_accept', 'item_decline', 'item_move',
  'milestone_post', 'mission_start', 'mission_create', 'mission_join', 'mission_leave', 'mission_update', 'mission_status', 'mission_close',
  'project_create', 'project_update', 'project_status', 'project_close', 'project_merge',
]);
const NEW = new Set(['mission_start', 'mission_create', 'project_create']);
const OF_CURRENT = new Set(['item_create', 'milestone_post', 'mission_leave', 'mission_update', 'mission_status', 'mission_close']);
const WAIT_MS = 5000;

export const writesTracker = tool => WRITES.has(tool);

const number = ref => encodeURIComponent(/^#?\d+$/.test(String(ref)) ? `#${String(ref).replace('#', '')}` : String(ref));

// Whether the task a call is about belongs to this conversation. A comment on
// another one's starts a turn there.
export const createItemHere = ({ request, convoIdFor }) => async (session, { item }) => {
  const convo = convoIdFor(session);
  if (item == null || !convo) return false;
  try {
    const { status, data } = await request('GET', `/items/${number(item)}`, { timeoutMs: WAIT_MS });
    return status === 200 && data?.item?.origin_convo_id === convo;
  } catch { return false; }
};

// `request` is the journal's HTTP; `currentMission(session)` gives `{id}`, null
// for none, or `{err}`. The answer: `{shared: false}`, or `{shared: true,
// people}`, or `{shared: null}` when it can't be told.
export function createTrackerShares({ request, currentMission }) {
  const read = async (path, until) => {
    const { status, data } = await request('GET', path, { timeoutMs: Math.max(1, until - Date.now()) });
    if (status !== 200 || !data) throw new Error('The journal did not say.');
    return data;
  };
  // The missions and projects a call writes to, or files something in.
  async function targets(session, { tool, item, mission, project, into }, until) {
    const missions = [];
    const projects = [project, into].filter(num => num != null).map(num => ({ num: Number(num) }));
    if (item != null) {
      const { item: found } = await read(`/items/${number(item)}`, until);
      if (found?.mission_id === undefined) throw new Error('No mission in the item.');
      missions.push(found.mission_id);
    }
    if (mission != null) missions.push(number(mission));
    else if (OF_CURRENT.has(tool)) {
      const { id, err } = await Promise.race([currentMission(session), delay(Math.max(1, until - Date.now()), { err: true }, { ref: false })]);
      if (err) throw new Error('The mission is not known.');
      missions.push(id);
    }
    for (const id of missions.filter(Boolean)) {
      const { mission: found } = await read(`/missions/${id}`, until);
      if (!found?.id || found.project_id === undefined) throw new Error('No project in the mission.');
      projects.push({ id: found.project_id, mission: found.id });
    }
    return projects;
  }

  return async function sharedWith(session, call) {
    if (call.sharedBy) return { shared: true, people: [call.sharedBy] };
    const until = Date.now() + WAIT_MS;
    try {
      const [{ grants }, me] = await Promise.all([read('/grants?direction=out', until), read('/me', until)]);
      // With a linked GitHub account, colleagues can read what belongs to a
      // repository, and the journal doesn't say which.
      if (!Array.isArray(grants) || me.github === undefined || me.github) return { shared: null };
      const live = grants.filter(({ state }) => state === 'active' || state === 'pending');
      if (!live.length) return { shared: false };
      const inProject = live.filter(grant => grant.subject_kind === 'project');
      // The journal may choose the project of a new mission.
      if (NEW.has(call.tool) && call.project == null) return { shared: call.tool !== 'project_create' && inProject.length ? null : false };
      const places = await targets(session, call, until);
      const here = live.filter(grant => places.some(({ id, num, mission }) => (grant.subject_kind === 'project'
        ? (id != null && grant.subject_id === id) || (num != null && grant.project?.num === num) : mission != null && grant.subject_id === mission)));
      if (here.length) return { shared: true, people: [...new Set(here.map(({ grantee }) => grantee?.name).filter(Boolean))] };
      // One that doesn't say what it is about may be about this.
      return { shared: live.some(grant => !grant.subject_id || (grant.subject_kind === 'project' && grant.project?.num == null)) ? null : false };
    } catch { return { shared: null }; }
  };
}
