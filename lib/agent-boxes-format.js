// Rendering for `agent_boxes` output (spec: 2026-08-10 agent-spawn bridge +
// capacity design). Pulled out of ask-user.js (a standalone stdio MCP
// process with no module exports — importing it directly in a test would
// execute `await server.connect(transport)` at import time) so this pure
// formatter is independently unit-testable, same as
// formatRoomMessageNotice/formatInviteRequestNotice elsewhere in lib/.
//
// Every interpolated field below is PEER- or SUBPROCESS-authored, not
// bridge-composed: `name` is another bridge's own SERVER_LABEL, folder/
// activity paths and limit labels are relayed from that bridge's
// `recent_folders` RPC reply (labels ultimately come from parsing
// `claude -p "/usage"` output on the far side). All of it is rendered as
// plain lines in the tool's text result, so the same forgery risk
// room-delivery.js documents applies: an unflattened newline could forge an
// extra "box" entry or a fake activity/limits line. Every such field goes
// through peerField first — same discipline, same module, as every other
// peer-rendering path in this codebase.
import { peerField, PEER_NAME_MAX } from './peer-text.js';

// Deliberately generous relative to PEER_NAME_MAX: unlike a chat notice, a
// folder path here is not just prose — the agent may feed it straight back
// into agent_session_start's `workdir` argument, so truncating it would
// silently hand back a broken path. Matches lib/agent-spawn.js's own
// WORKDIR_MAX_CHARS (the journal-enforced wire cap for the same field), so
// nothing legitimate that made it across the wire gets cut here.
const PEER_PATH_MAX = 1024;

// 1024-based, single-letter units to keep the box line dense. One decimal
// under 10 (7.4G), whole numbers above (233G) — the reader is judging "is
// this box full", not accounting bytes.
function formatBytes(n) {
  const units = ['B', 'K', 'M', 'G', 'T', 'P'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  // The unit is picked before rounding, so a value just under the next
  // boundary rounds back up to it: 1023.9G would render "1024G" rather than
  // "1.0T". Carry it forward when rounding would hit 1024.
  if (v >= 1023.5 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

// One block of `agent_boxes` output per box. `activity`/`limits` are
// optional — an older bridge on the far side answers with folders only, so
// both blocks are simply omitted rather than rendered empty.
//
// The whole body runs inside a try/catch: `box.limits.as_of` is only bounds-
// checked by the journal's own sanitizer for INTEGER-ness, not range — an
// out-of-range value (e.g. 1e16, past JS's max time value) makes
// `new Date(...).toISOString()` throw a RangeError. One malformed box must
// degrade to a single safe line, not blank the whole `agent_boxes` listing
// for every OTHER box the caller asked about (see ask-user.js's `agent_boxes`
// tool, which maps this over every box in one text result).
const untilWords = (ms) => {
  const h = Math.round(ms / 3600000);
  if (h < 1) return `${Math.max(1, Math.round(ms / 60000))} min`;
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const utcWhen = (ms) => {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
};

export function formatBox(box, now = Date.now()) {
  // A primitive or array element never throws on property access, so the
  // try below cannot catch it — it would render a plausible-looking header
  // (`unknown (device undefined) — offline`) for garbage. Gate the shape
  // first: the degrade line is the honest output for anything not
  // box-shaped.
  if (!box || typeof box !== 'object' || Array.isArray(box)) return 'unknown (device ?) — (unavailable)';
  // Nothing else dereferences `box` outside the try: any throw inside must
  // take the degrade path too, not blank the listing this guard protects.
  let name = 'unknown';
  let device = '?';
  try {
    name = peerField(box.name, PEER_NAME_MAX) || 'unknown';
    device = box.device_id;
    // `self` and `wakeable` are journal-composed (the caller's own device id
    // matched; the journal has a wake command for an offline box), never
    // peer text. An asleep box is a valid spawn/invite target — the journal
    // starts it on demand (wake-before-spawn) — so it is named as such rather
    // than lumped in with a box nothing can reach.
    const state = box.online ? 'online' : box.wakeable === true ? 'asleep (woken on demand; allow a few minutes)' : 'offline';
    const lines = [`${name} (device ${device}) — ${state}${box.self === true ? ' — this box' : ''}`];
    for (const f of (box.folders || []).slice(0, 5)) {
      const path = peerField(f.path, PEER_PATH_MAX);
      if (path) lines.push(`  ${path}`);
    }
    if (box.activity) {
      const entries = box.activity.last_hour || [];
      const shown = entries
        .slice(0, 5)
        .map((e) => `${peerField(e.path, PEER_PATH_MAX)} (${e.sessions})`);
      if (entries.length > 5) shown.push(`+${entries.length - 5} more`);
      lines.push(`  activity: ${box.activity.live_sessions} live${shown.length ? `; last hour: ${shown.join(', ')}` : ''}`);
    }
    if (box.limits) {
      // Each line carries its reset ("resets in 9 h, Fri 17:00 UTC"): what
      // to put on which box depends on when its session and week end. A
      // reset already passed says nothing and is left off.
      const parts = (box.limits.lines || []).map((l) => {
        const resetMs = typeof l.resets_at === 'string' ? Date.parse(l.resets_at) : NaN;
        const reset = Number.isFinite(resetMs) && resetMs > now ? ` (resets in ${untilWords(resetMs - now)}, ${utcWhen(resetMs)})` : '';
        return `${peerField(l.label, PEER_NAME_MAX)} ${l.percent}%${reset}`;
      });
      // Per-provider sample times when the journal relays them (each says
      // when THAT provider's lines were read); the combined as_of otherwise.
      const at = (ms) => new Date(ms).toISOString();
      const perProvider = [['Claude', box.limits.claude], ['Codex', box.limits.codex]]
        .filter(([, p]) => Number.isInteger(p?.as_of) && p.as_of > 0)
        .map(([name, p]) => `${name} as of ${at(p.as_of)}`);
      const asOf = perProvider.length ? perProvider.join(', ') : `as of ${at(box.limits.as_of)}`;
      lines.push(`  limits: ${parts.join(' · ')} (${asOf})`);
    }
    // Numbers, not peer text, so no peerField — but a bridge that predates
    // the journal's sanitizeSpawnDisk could relay garbage through an old
    // journal, so gate on shape here too and skip the line (not the box)
    // when it doesn't hold.
    if (box.disk && Number.isFinite(box.disk.free_bytes) && Number.isFinite(box.disk.total_bytes)
        && box.disk.free_bytes >= 0 && box.disk.total_bytes > 0 && box.disk.free_bytes <= box.disk.total_bytes) {
      const pct = Math.round((box.disk.free_bytes / box.disk.total_bytes) * 100);
      lines.push(`  disk: ${formatBytes(box.disk.free_bytes)} free of ${formatBytes(box.disk.total_bytes)} (${pct}% free)`);
    }
    // What a session started there with no explicit agent/model runs as
    // (Settings ▸ Devices, else the box's env). Peer text: the values come
    // from the box's own report, so they are bounded like names.
    if (box.defaults && typeof box.defaults === 'object') {
      const agent = box.defaults.agent === 'codex' ? 'codex' : box.defaults.agent === 'claude' ? 'claude' : null;
      if (agent) {
        const parts = [agent];
        const model = peerField(box.defaults.model, PEER_NAME_MAX);
        const effort = peerField(box.defaults.effort, PEER_NAME_MAX);
        parts.push(model || `${agent === 'codex' ? 'Codex' : 'Claude Code'}'s own model`);
        if (effort) parts.push(`${effort} effort`);
        lines.push(`  default: ${parts.join(' · ')}`);
      }
    }
    return lines.join('\n');
  } catch {
    return `${name} (device ${device}) — (unavailable)`;
  }
}
