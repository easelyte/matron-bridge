// What a tracker number is, for the errors of tools that wanted a mission.
//
// Items, missions, milestones and projects share one number sequence per
// user, so a task's number passed as a mission number is well-formed and
// answers "not found", exactly like a hidden mission. Without more to go on,
// a model takes the wrong branch. These helpers ask the journal what the
// number is, and which mission the task is on.
//
// Everything is resolved through GET /lookup, which applies this session's
// own read rule: a mission it cannot see is never named here, and a number
// it cannot see gets no hint, so the caller's "not found" answer stands.
// Fail-open throughout: a journal that cannot be asked means no hint.
import { peerField } from './peer-text.js';

const TITLE_MAX_CHARS = 200;
const isNum = (n) => Number.isInteger(n) && n > 0;
const ITEM_KINDS = new Set(['task', 'question', 'decision', 'notice']);

// lookup(user, num) -> {status, data:{kind, id, num, title, mission?}}
// getItem(id) -> {status, data:{item:{kind, mission_num}}}
// user() -> this session's own user name, or null while it is not known
export function createNumberHint({ lookup, getItem, user }) {
  // The record; null when this session sees none with that number; undefined
  // when the journal could not say, which must not be reported as "none".
  async function find(num) {
    if (!isNum(num)) return null;
    const name = user();
    if (!name) return undefined;
    try {
      const r = await lookup(name, num);
      if (r?.status === 404) return null;
      return r?.status === 200 && r.data && typeof r.data === 'object' ? r.data : undefined;
    } catch {
      return undefined;
    }
  }

  // {num, title}, or null / undefined as above.
  async function visibleMission(num) {
    const hit = await find(num);
    if (hit === undefined) return undefined;
    return hit?.kind === 'mission' ? { num, title: peerField(hit.title, TITLE_MAX_CHARS) } : null;
  }

  async function readItem(id) {
    try {
      const r = await getItem(id);
      return r?.status === 200 && r.data?.item && typeof r.data.item === 'object' ? r.data.item : null;
    } catch {
      return null;
    }
  }

  const onMission = (what, m) => (m
    ? `${what}. It is on mission #${m.num}${m.title ? ` "${m.title}"` : ''}: use #${m.num}`
    : `${what}, and this session sees no mission it is on`);

  return {
    // One sentence saying what `num` is and which mission to use instead, or
    // null: it is a mission, it is nothing this session can see, or the
    // journal could not be asked. No full stop, like the tools' other errors.
    async notAMission(num) {
      const hit = await find(num);
      switch (hit?.kind) {
        case 'item': {
          const item = await readItem(hit.id);
          if (!item) return `#${num} is a tracker item, not a mission: item_get #${num} shows the mission it is on`;
          const kind = ITEM_KINDS.has(item.kind) ? item.kind : 'tracker item';
          const m = await visibleMission(item.mission_num);
          if (m === undefined) return `#${num} is a ${kind}, not a mission: item_get #${num} shows the mission it is on`;
          return onMission(`#${num} is a ${kind}, not a mission`, m);
        }
        case 'milestone': {
          // The journal names a milestone's mission only when this session
          // may read it, so the number stands without the title.
          const m = await visibleMission(hit.mission?.num);
          return onMission(`#${num} is a milestone, not a mission`, m === undefined ? hit.mission : m);
        }
        case 'project': return `#${num} is a project, not a mission: project_get ${num} lists its missions`;
        default: return null;
      }
    },

    isVisibleMission: async (num) => !!(await visibleMission(num)),

    // The mission an item row is on: {num, title}, or null. Another person's
    // item carries their numbering, which must not be read as this user's.
    async missionOf(item) {
      if (!isNum(item?.mission_num) || item.owner) return null;
      return (await visibleMission(item.mission_num)) ?? null;
    },
  };
}
