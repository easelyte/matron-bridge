export const HEALTH_DUE_UNSUPPORTED = 'this journal does not store health and due dates yet; deploy the journal update';

export function isCalendarDate(value) {
  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function addHealthDue(data, patch) {
  if (data.health !== undefined) {
    if (!['on', 'risk', 'off', 'none'].includes(data.health)) return "health must be 'on', 'risk', 'off' or 'none'";
    patch.health = data.health === 'none' ? null : data.health;
  }
  if (data.due !== undefined) {
    if (data.due !== 'none' && !isCalendarDate(data.due)) return "due must be a calendar date (YYYY-MM-DD) or 'none'";
    patch.due = data.due === 'none' ? null : data.due;
  }
  return null;
}

export function checkHealthDueUpdate(result, patch, kind) {
  if (!('health' in patch || 'due' in patch)) return result;
  const otherFields = Object.keys(patch).filter((key) => !['health', 'due', 'convo_id'].includes(key));
  if (result.status === 400 && !otherFields.length) {
    return { status: 400, body: { error: `${HEALTH_DUE_UNSUPPORTED}. Nothing was saved.` } };
  }
  const row = result.body?.[kind];
  if (result.status !== 200 || !row || typeof row !== 'object' || Object.hasOwn(row, 'health')) return result;
  const savedFields = otherFields.filter((key) => key !== 'project' || !result.body.project_ignored);
  return { ...result, body: { ...result.body, health_due_ignored: true, saved_fields: savedFields } };
}
