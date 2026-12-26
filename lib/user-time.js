// Device zones belong to one conversation. Only the home zone is global.
export function validZone(value) {
  if (typeof value !== 'string' || value.length > 64 || !/[a-z]/i.test(value) || /^[+-]/.test(value)) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

export function userZone(session, home) {
  if (session?.foreignTurn) return null;
  return validZone(session?.lastUserZone) ?? validZone(home);
}

export function zoneName(zone) {
  return zone.split('/').at(-1).replaceAll('_', ' ');
}

function clock(ts, zone, options) {
  if (ts == null || !validZone(zone)) return null;
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    ...options, hour: 'numeric', minute: '2-digit', timeZone: zone,
  }).format(date);
}

export function localTime(ts, zone, options = {}) {
  const stamp = clock(ts, zone, options);
  return stamp && `${stamp} ${zoneName(zone)}`;
}

export function sentNote({ sentTz, ts } = {}, home) {
  const device = validZone(sentTz);
  const zone = device ?? validZone(home);
  if (!zone || (typeof ts !== 'number' && typeof ts !== 'string') || ts === '') return null;
  const stamp = clock(ts, zone, { weekday: 'short', month: 'short', day: 'numeric' });
  if (!stamp) return null;
  const when = stamp.replace(',', '');
  const where = device ? `in ${zoneName(zone)} (${zone})` : `${zoneName(zone)} time (${zone}), the user's home zone`;
  return `[Matron: sent ${when} ${where}]`;
}

export function renderHomeZone(text, home) {
  return text.replaceAll('{{HOME_TIME_ZONE}}', validZone(home) ?? '(unknown, ask the user when needed)');
}
