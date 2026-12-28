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

// A new conversation can reuse a room or a provider session.
export function resumedZone(saved, convoId) {
  if (!convoId || saved?.journalConvoId !== convoId) return null;
  return validZone(saved.lastUserZone);
}

export function userZone(session, home, { homeFirst = false } = {}) {
  if (session?.foreignTurn) return null;
  return homeFirst
    ? validZone(home) ?? validZone(session?.lastUserZone)
    : validZone(session?.lastUserZone) ?? validZone(home);
}

function zoneName(zone) {
  // Etc/GMT+5 is five hours behind UTC. A bare "GMT+5" would say the opposite.
  if (/^Etc\/GMT[+-]/i.test(zone)) return zone;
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

const dateFields = { year: 'numeric', month: 'short', day: 'numeric' };

export function datedTime(ts, zone) {
  return zone ? localTime(ts, zone, dateFields) : null;
}

export function expiryTime(ts, zone) {
  return datedTime(ts, zone) ?? new Date(ts).toISOString();
}

export function resetTime(iso, zone) {
  return datedTime(iso, zone) ?? new Date(iso).toUTCString().replace(/:\d\d GMT$/, ' UTC');
}

// Midnight on the box can be hours away from midnight on the user's device.
export function formatTimerFireAt(record, zone, relativeTo = record.createdAt) {
  const fire = new Date(record.fireAt);
  const created = new Date(relativeTo);
  if (validZone(zone)) {
    const day = new Intl.DateTimeFormat('en-US', { ...dateFields, timeZone: zone });
    return localTime(fire, zone, day.format(fire) === day.format(created) ? {} : dateFields);
  }
  const time = { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  return fire.toDateString() === created.toDateString()
    ? fire.toLocaleTimeString([], time)
    : fire.toLocaleString([], { ...dateFields, ...time });
}

// Account caches and streamed usage samples are shared by all sessions.
// Format a copy only when rendering a private conversation.
export function localLimitLines(lines, zone) {
  if (!zone || !Array.isArray(lines)) return lines;
  return lines.map(line => {
    const resets = line.resets_at && datedTime(line.resets_at, zone);
    return resets ? { ...line, resets } : line;
  });
}

export function sessionDate(ms, zone) {
  return datedTime(ms, zone) ?? new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function sentLocation(zone, device) {
  return device ? `in ${zoneName(zone)} (${zone})` : `${zoneName(zone)} time (${zone}), the user's home zone`;
}

export function sentNote({ sentTz, ts } = {}, home) {
  const device = validZone(sentTz);
  const zone = device ?? validZone(home);
  if (!zone || (typeof ts !== 'number' && typeof ts !== 'string') || ts === '') return null;
  const stamp = clock(ts, zone, { weekday: 'short', month: 'short', day: 'numeric' });
  if (!stamp) return null;
  const when = stamp.replace(',', '');
  const where = sentLocation(zone, device);
  return `[Matron: sent ${when} ${where}]`;
}

// Only a complete line in the format sentNote writes belongs to the bridge.
const sentLine = /^\[Matron: sent [A-Z][a-z]{2} [A-Z][a-z]{2} (?:[1-9]|[12]\d|3[01]), (?:[1-9]|1[0-2]):[0-5]\d [AP]M ([^\n()]+ \(([^()\n]+)\)(, the user's home zone)?)\]$/;

function isSentNote(line) {
  const match = sentLine.exec(line);
  if (!match) return false;
  const [, where, zone, home] = match;
  return !!validZone(zone) && where === sentLocation(zone, !home);
}

// Messages sent together from the queue share one text, each with its own note.
export function stripSentNotes(text) {
  const lines = text.split('\n');
  const kept = lines.filter(line => !isSentNote(line));
  return kept.length === lines.length ? text : kept.join('\n').trimEnd();
}

export function renderHomeZone(text, home) {
  if (typeof text !== 'string') return text;
  return text.replaceAll('{{HOME_TIME_ZONE}}', validZone(home) ?? '(unknown, ask the user when needed)');
}
