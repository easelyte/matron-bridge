import { isCalendarDate } from './health-due.js';

export const PLAN_UNSUPPORTED = 'this journal does not store mission plans yet; deploy the journal update';

const BAD_TITLE_CHARS = /[\p{Cc}\u2028\u2029]/u;

export function addMissionPlan(data, patch) {
  if (data.plan === undefined) return null;
  if (!Array.isArray(data.plan) || data.plan.length > 8) return 'plan must be a list of at most 8 steps';
  const plan = [];
  for (const step of data.plan) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return 'each plan step must be an object with a title';
    const { title: input, due } = step;
    const title = typeof input === 'string' ? input.trim() : '';
    if (!title || title.length > 80 || BAD_TITLE_CHARS.test(input)) {
      return 'each plan step title must be a single line of 1–80 characters after trimming, with no control characters';
    }
    if (due !== undefined && due !== null && !isCalendarDate(due)) return 'each plan step due date must be a calendar date (YYYY-MM-DD) or null';
    plan.push(due === undefined ? { title } : { title, due });
  }
  patch.plan = plan;
  return null;
}

export function checkPlanUpdate(result, patch) {
  if (!Object.hasOwn(patch, 'plan')) return result;
  const fields = Object.keys(patch);
  if (result.status === 400 && !result.body?.detail && fields.every((key) => ['plan', 'health', 'due'].includes(key))) {
    return { status: 400, body: { error: `${PLAN_UNSUPPORTED}. Nothing was saved.` } };
  }
  const row = result.body?.mission;
  if (result.status !== 200 || !row || typeof row !== 'object' || Object.hasOwn(row, 'plan')) return result;
  const { project_ignored, health_due_ignored, kept_by_user } = result.body;
  const ignored = ['plan'];
  if (Array.isArray(kept_by_user)) ignored.push(...kept_by_user);
  if (project_ignored) ignored.push('project');
  if (health_due_ignored) ignored.push('health', 'due');
  if (result.body.keep_out_confirmed === false) ignored.push('kept_out');
  const savedFields = fields.filter((key) => !ignored.includes(key));
  return { ...result, body: { ...result.body, plan_ignored: true, saved_fields: savedFields } };
}
