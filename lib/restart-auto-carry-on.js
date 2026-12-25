// Carry on by itself after a restart nobody planned.
//
// A bridge that dies under its sessions (killed by the kernel or by its own
// stall watchdog on a box that ran out of memory, a crash, a supervisor
// restart) leaves every chat that was mid-turn behind a "Carry on" card
// (index.js publishRestartCarryOnCards). The card needs a person. With
// nobody watching, a morning's worth of sessions on several boxes once sat
// stopped for up to three and a half hours, each waiting for a tap.
//
// So the next boot resumes those chats itself, the way a self-restart onto
// new code already does (lib/code-update-restart.js selectAutoCarryOn), with
// three limits a restart nobody planned needs and a planned one does not:
//
//   - a loop guard: whatever killed the bridge may have been one of the
//     turns being resumed (a test run that eats the box's memory). The boots
//     that resumed chats this way are remembered on disk; after
//     LOOP_MAX_BOOTS of them inside LOOP_WINDOW_MS the next boot goes back to
//     cards, which is where a person has to look anyway;
//   - an age limit: a turn cut off longer ago than MAX_AGE_MS (the box was
//     shut down overnight, say) gets the card, since nobody expects work to
//     start by itself hours later;
//   - a stagger: the chats resume STAGGER_MS apart, most recently active
//     first, so a box that has just run out of memory is not handed every
//     session's work again in the same second.
//
// Pure apart from the history file: the clock and the file system are
// injected.
import fs from 'node:fs';
import { atomicWriteFileSync } from './atomic-write.js';

export const RESTART_AUTO_CARRY_ON_TEXT = '[auto-continue after bridge restart] The bridge stopped unexpectedly while this turn was running and has started again, so the turn was cut off where it was. Everything the old process owned is gone: background shell tasks, monitors and subagents you started. Do not assume any of it finished. Check what you had in flight (task output files, git status, logs), then carry on with what you were doing.';
export const MAX_AGE_MS = 60 * 60_000;
export const STAGGER_MS = 20_000;
export const LOOP_WINDOW_MS = 30 * 60_000;
export const LOOP_MAX_BOOTS = 2;
// Remembered boots, whatever the window: the file can never grow.
export const HISTORY_MAX = 20;

export function restartAutoCarryOnEnabled(value) {
  return !/^(0|false|off|no)$/i.test(String(value ?? '').trim());
}

// Which of the interrupted turns (`records`, lib/inflight-marker.js takeStale
// shape) carry on by themselves and which get the card.
//   - `eligible(rec)` is the caller's own test (resumable, not a turn another
//     person started, not background work);
//   - `history` is the list of earlier boots (ms timestamps) that resumed
//     chats this way.
// Returns { auto, card, history, held }: `auto` in resume order, `history`
// as it should now be saved (unchanged when nothing resumes), and `held`
// 'loop' when the loop guard sent everything to cards.
export function planRestartAutoCarryOn(records, {
  enabled = true,
  now = Date.now(),
  history = [],
  eligible = () => true,
  maxAgeMs = MAX_AGE_MS,
  loopWindowMs = LOOP_WINDOW_MS,
  loopMaxBoots = LOOP_MAX_BOOTS,
} = {}) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  const recent = (Array.isArray(history) ? history : [])
    .filter(t => Number.isFinite(t) && t <= now && now - t <= loopWindowMs);
  if (!enabled || list.length === 0) return { auto: [], card: list, history: recent, held: null };
  const wanted = list.filter(rec => Number.isFinite(rec.ageMs) && rec.ageMs <= maxAgeMs && eligible(rec));
  if (wanted.length === 0) return { auto: [], card: list, history: recent, held: null };
  if (recent.length >= loopMaxBoots) return { auto: [], card: list, history: recent, held: 'loop' };
  const auto = wanted.slice().sort((a, b) => a.ageMs - b.ageMs);
  const autoSet = new Set(auto);
  return {
    auto,
    card: list.filter(rec => !autoSet.has(rec)),
    history: [...recent, now].slice(-HISTORY_MAX),
    held: null,
  };
}

// The remembered boots. A missing or unreadable file is an empty history:
// the guard then starts counting from this boot.
export function loadHistory(file, { readFileSync = fs.readFileSync } = {}) {
  try {
    const raw = JSON.parse(String(readFileSync(file, 'utf8')));
    return Array.isArray(raw) ? raw.filter(t => Number.isFinite(t)) : [];
  } catch {
    return [];
  }
}

// True when the history reached disk. The caller must not resume anything
// when it did not: a guard that cannot remember is no guard.
export function saveHistory(file, history, { write = atomicWriteFileSync } = {}) {
  try {
    write(file, JSON.stringify(history));
    return true;
  } catch {
    return false;
  }
}

// The chats still waiting for their turn in the stagger, on disk.
//
// The markers of a previous boot are spent before anything resumes
// (lib/inflight-marker.js takeStale), and the stagger can last minutes. A
// bridge that dies again in that time would leave the chats still waiting
// with neither a resume nor a card. So they are written here when the
// stagger is planned, each is taken out when its turn comes or something
// else brings the chat back, and the next boot adds what is left to its own
// interrupted turns (mergeWaiting). A planned shutdown leaves them here too.

function waitingRecord(rec) {
  if (!rec || typeof rec.convoId !== 'string' || !rec.convoId || !Number.isFinite(rec.touchedAt)) return null;
  return {
    convoId: rec.convoId,
    roomId: typeof rec.roomId === 'string' ? rec.roomId : null,
    bootId: typeof rec.bootId === 'string' ? rec.bootId : null,
    startedAt: Number.isFinite(rec.startedAt) ? rec.startedAt : rec.touchedAt,
    touchedAt: rec.touchedAt,
  };
}

// True when the list reached disk. An empty list removes nothing from disk
// but an empty array: the file never holds a chat that is not waiting.
export function saveWaiting(file, records, { write = atomicWriteFileSync } = {}) {
  try {
    write(file, JSON.stringify((Array.isArray(records) ? records : []).map(waitingRecord).filter(Boolean)));
    return true;
  } catch {
    return false;
  }
}

// Read the list and empty it, so each boot sees a waiting chat once. Returns
// the entries no older than `maxAgeMs`, in the shape takeStale gives (kind
// 'turn': only turns ever wait). A list that cannot be emptied is reported
// as empty: handing it out now would hand it out again on every later boot.
export function takeWaiting(file, {
  now = Date.now(),
  maxAgeMs = MAX_AGE_MS,
  readFileSync = fs.readFileSync,
  write = atomicWriteFileSync,
} = {}) {
  let raw;
  try {
    raw = JSON.parse(String(readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (!saveWaiting(file, [], { write })) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const rec = waitingRecord(entry);
    if (!rec || seen.has(rec.convoId)) continue;
    seen.add(rec.convoId);
    const ageMs = now - rec.touchedAt;
    if (ageMs < 0 || ageMs > maxAgeMs) continue;
    out.push({ ...rec, kind: 'turn', ageMs });
  }
  return out;
}

// `stale` plus the waiting chats it does not already hold. A chat with a
// marker of its own was brought back and cut off again: the marker is the
// newer account of it.
export function mergeWaiting(stale, waiting) {
  const list = Array.isArray(stale) ? stale : [];
  const have = new Set(list.map(rec => rec?.convoId));
  return [...list, ...(Array.isArray(waiting) ? waiting : []).filter(rec => rec && !have.has(rec.convoId))];
}
