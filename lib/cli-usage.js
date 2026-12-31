// Counts the tokens of agent work the bridge does not run itself: `codex exec`
// and the Codex CLI started by scripts or by an agent's shell, and the
// sub-agents of both CLIs. Chats report their own turns (lib/usage-tokens.js);
// everything else is only on disk, in the logs the CLIs write. A slow timer
// reads what was added to those logs and sends the journal numbers: tokens per
// model and day, ids and times. Nothing else from a log is kept or sent.
//
// Exactly once: a batch is saved together with the read positions it covers
// before any of it is sent, and it stays saved until every frame is delivered.
// A crash in between sends the same turn ids again, which the journal ignores.
//
// Both log formats are internal to the CLIs. A changed record is skipped; it
// never stops the scan or a chat.
import nodeFs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { atomicWriteFileSync } from './atomic-write.js';
import { claudeUsageEntry, codexModelUsage } from './usage-tokens.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const SCAN_EVERY_MS = 15 * MINUTE;
// Between two passes while there is more to read, as after the first start.
export const CATCH_UP_EVERY_MS = MINUTE;
// What was used before this is never sent: it bounds the first run, and a log
// whose saved position is gone.
export const LOOK_BACK_MS = 7 * DAY;
const MAX_PASS_BYTES = 64 * 1024 * 1024;
const MAX_PASS_FRAMES = 200;
// The journal takes no more in one frame.
const MAX_FRAME_MODELS = 32;
// Every so many passes all logs are looked at, not only recent days' folders:
// a resumed thread goes on in the file of the day it began.
const FULL_EVERY = 16;
const CHUNK_BYTES = 256 * 1024;
// No record with usage in it is near this; a longer line is a tool's output.
const MAX_LINE_BYTES = 1024 * 1024;
// A forked thread's log can open with a copy of its parent's records, all
// written the moment it is made. No model answers this fast.
const FORK_COPY_MS = 2000;
const STAT_BATCH = 32;
// Content blocks of one Claude message repeat its usage, one after another.
const KEPT_MESSAGES = 4;

const UUID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const ROLLOUT = new RegExp(`-(${UUID})\\.jsonl$`, 'i');
const AGENT_LOG = /^agent-([\w-]{1,80})\.jsonl$/;
const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'];
const TOTAL_KEYS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'];
const count = v => (Number.isSafeInteger(v) && v > 0 ? v : 0);
const valid = v => Number.isSafeInteger(v) && v >= 0;
// The four counters of a Codex usage record, or null when they can't be relied
// on. The cache counters may be missing: older versions don't write them.
const totals = u => (u && valid(u.input_tokens) && valid(u.output_tokens) && TOTAL_KEYS.every(k => u[k] == null || valid(u[k]))
  ? TOTAL_KEYS.map(k => u[k] ?? 0) : null);
const text = v => (typeof v === 'string' && v && v.length <= 200 ? v : undefined);
const dayOf = ts => new Date(ts).toISOString().slice(0, 10);

const CODEX_MARKS = ['"token_count"', '"turn_context"', '"session_meta"'].map(s => Buffer.from(s));
const CLAUDE_MARKS = ['"usage"', '"type":"user"'].map(s => Buffer.from(s));

// One record of a Codex log. `rec` is the thread's saved state; `add(ts, usage)`
// takes what the record says was used since the one before.
export function readCodexRecord(rec, event, add) {
  const p = event?.payload;
  if (!p || typeof p !== 'object') return;
  const ts = Date.parse(event.timestamp);
  if (event.type === 'session_meta') {
    // A fork's copied records bring the parent's own header along.
    if (rec.meta) return;
    rec.meta = true;
    const child = !!p.parent_thread_id || p.thread_source === 'subagent' || (!!p.source && typeof p.source === 'object');
    // A chat of the bridge's: its turns are already counted. Its sub-agents are not.
    if (p.originator === 'matron_bridge' && !child) rec.skip = true;
    if ((p.forked_from_id || child) && Number.isFinite(ts)) rec.copyUntil = ts + FORK_COPY_MS;
    rec.account = text(p.creator_account_id);
    return;
  }
  if (event.type === 'turn_context') { rec.model = text(p.model) ?? rec.model; return; }
  if (event.type !== 'event_msg' || p.type !== 'token_count' || !rec.model) return;
  const now = totals(p.info?.total_token_usage);
  if (!now) return;
  let from = rec.total;
  // The first total of a thread, or one that went down: only the last request
  // is known to be new. A fork carries its parent's total on.
  if (!from || now.some((n, i) => n < from[i])) {
    const last = totals(p.info.last_token_usage);
    from = last ? now.map((n, i) => Math.max(0, n - last[i])) : from || rec.copyUntil ? now : now.map(() => 0);
  }
  rec.total = now;
  if (!Number.isFinite(ts) || ts <= (rec.copyUntil ?? 0)) return;
  const used = Object.fromEntries(TOTAL_KEYS.map((k, i) => [k, now[i] - from[i]]));
  const [usage] = codexModelUsage(rec.model, used);
  if (usage) add(ts, usage);
}

// One record of a Claude sub-agent's log.
export function readClaudeRecord(rec, event, add) {
  if (event?.type === 'user') { rec.begun = true; return; }
  // A fork's log opens with the parent's message that started it, which the
  // parent's own turn counts. Its own begin after its prompt.
  if (event?.type !== 'assistant' || !rec.begun) return;
  const usage = claudeUsageEntry(event.message);
  const id = text(event.message?.id);
  const ts = Date.parse(event.timestamp);
  if (!usage || !id || !Number.isFinite(ts)) return;
  const now = TOKEN_KEYS.map(k => usage[k]);
  rec.seen ??= [];
  const before = rec.seen.find(entry => entry[0] === id);
  const rest = now.map((n, i) => Math.max(0, n - (before?.[1][i] ?? 0)));
  rec.seen = [...rec.seen.filter(entry => entry !== before), [id, now]].slice(-KEPT_MESSAGES);
  add(ts, { model: usage.model, ...Object.fromEntries(TOKEN_KEYS.map((k, i) => [k, rest[i]])) });
}

// The complete lines of `file` between two offsets, each with the offset after
// it. An unfinished last line is left for next time, an overlong one passed over.
async function* linesOf(fs, file, start, end) {
  let held = [], heldBytes = 0, at = start;
  if (end <= start) return;
  for await (const chunk of fs.createReadStream(file, { start, end: end - 1, highWaterMark: CHUNK_BYTES })) {
    let from = 0;
    for (let i; (i = chunk.indexOf(10, from)) >= 0; from = i + 1) {
      const size = heldBytes + i - from;
      const line = size > MAX_LINE_BYTES ? null : held.length ? Buffer.concat([...held, chunk.subarray(from, i)]) : chunk.subarray(from, i);
      at += size + 1;
      held = []; heldBytes = 0;
      yield { line, at };
    }
    heldBytes += chunk.length - from;
    if (heldBytes > MAX_LINE_BYTES) held = [];
    else if (from < chunk.length) held.push(from ? Buffer.from(chunk.subarray(from)) : chunk);
  }
}

export function codexUsageHomes(env = process.env, home = os.homedir(), fs = nodeFs) {
  const several = path.join(home, '.codex-homes');
  let names = [];
  try { names = fs.readdirSync(several); } catch { /* none */ }
  return [...new Set([
    env.CODEX_HOME, path.join(home, '.codex'), ...names.map(n => path.join(several, n)),
    ...(env.MATRON_CODEX_USAGE_HOMES || '').split(path.delimiter).map(s => s.trim()),
  ].filter(Boolean).map(p => path.resolve(p)))];
}

export function createCliUsageScanner({
  stateFile, publish,
  // Who the numbers go to: the journal and this box's identity there. Null
  // until the journal has said it; nothing is read or sent before that.
  identity,
  // The thread ids of the bridge's own Codex chats, asked for once per pass.
  chatThreads = () => new Set(),
  codexHomes = () => codexUsageHomes(),
  claudeProjects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'),
  now = Date.now, random = Math.random, fs = nodeFs, warn = m => console.warn(m),
  maxPassBytes = MAX_PASS_BYTES, maxPassFrames = MAX_PASS_FRAMES,
}) {
  let state, timer, stopped = false, passes = 0, running = null;
  const sent = new Set(); // handed to the publisher by this process

  function load(who) {
    if (state?.identity === who) return;
    let raw;
    try { raw = fs.readFileSync(stateFile, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT' && !state) { state = { identity: who, logs: {}, pending: [], since: 0 }; return; }
    }
    try {
      const saved = JSON.parse(raw);
      if (!saved.logs || typeof saved.logs !== 'object' || !Array.isArray(saved.pending)) throw new Error('unexpected shape');
      if (saved.identity === who) {
        state = { identity: who, logs: saved.logs, pending: saved.pending, since: count(saved.since) };
        return;
      }
      warn('[cli-usage] paired with another journal or account, counting from now on');
    } catch (e) {
      // What was already sent is unknown now.
      warn(`[cli-usage] ${stateFile} is unreadable, counting from now on: ${e.message}`);
    }
    // Go on from here: never count twice, and never tell one account what was
    // used under another. Saved at once, so a restart doesn't move the start.
    state = { identity: who, logs: {}, pending: [], since: now() };
    save();
  }
  const save = () => atomicWriteFileSync(stateFile, JSON.stringify(state), { fs });

  function deliver() {
    for (const frame of state.pending) {
      if (sent.has(frame.turn_id)) continue;
      sent.add(frame.turn_id);
      const settle = ok => {
        sent.delete(frame.turn_id);
        if (!ok || !state) return; // dropped from a full queue: the next pass sends it again
        state.pending = state.pending.filter(f => f !== frame);
        if (!state.pending.length) try { save(); } catch (e) { warn(`[cli-usage] save failed: ${e.message}`); }
      };
      if (!publish(frame, () => settle(true), () => settle(false))) sent.delete(frame.turn_id);
    }
  }

  const names = dir => fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);

  async function findLogs(since, full) {
    const found = new Map(); // log key → {file, size, ino, read, marks}
    const files = [];
    for (const home of codexHomes()) {
      const root = path.join(home, 'sessions');
      const dirs = [];
      if (full) dirs.push([root, true], [path.join(home, 'archived_sessions'), true]);
      // Folders are named by the local date.
      else for (let t = since - DAY; t < now() + 2 * DAY; t += DAY) dirs.push([path.join(root, ...dayOf(t).split('-')), false]);
      for (const [dir, recursive] of dirs) {
        for (const name of await fs.promises.readdir(dir, { recursive }).catch(() => [])) {
          const id = ROLLOUT.exec(name)?.[1];
          if (id) files.push({ key: `codex:${id}`, file: path.join(dir, name) });
        }
      }
    }
    for (const project of await names(claudeProjects)) {
      if (!project.isDirectory()) continue;
      for (const chat of await names(path.join(claudeProjects, project.name))) {
        if (!chat.isDirectory()) continue;
        const dir = path.join(claudeProjects, project.name, chat.name, 'subagents');
        for (const name of await fs.promises.readdir(dir, { recursive: true }).catch(() => [])) {
          const id = AGENT_LOG.exec(path.basename(name))?.[1];
          if (id) files.push({ key: `claude:${chat.name}:${id}`, file: path.join(dir, name), chat: chat.name });
        }
      }
    }
    for (let i = 0; i < files.length; i += STAT_BATCH) {
      await Promise.all(files.slice(i, i + STAT_BATCH).map(async entry => {
        const stat = await fs.promises.stat(entry.file).catch(() => null);
        if (!stat?.isFile() || stat.mtimeMs < since) return;
        // The same log reachable from two homes is one log.
        if (found.has(entry.key) && found.get(entry.key).size >= stat.size) return;
        found.set(entry.key, { ...entry, size: stat.size, ino: stat.ino, mtime: Math.floor(stat.mtimeMs) });
      }));
    }
    return [...found.values()].sort((a, b) => a.mtime - b.mtime);
  }

  async function readLog(log, since, budget, frames) {
    let rec = state.logs[log.key];
    if (rec && (log.size < rec.at || log.ino !== rec.ino)) {
      // Cut short or replaced: read it again for its totals, count only what is newer.
      rec = { doneTs: rec.lastTs };
    }
    // Work on a copy: a read that fails half way leaves the saved state as it was.
    rec = rec ? structuredClone(rec) : {};
    rec.at ??= 0;
    rec.ino = log.ino;
    rec.mtime = log.mtime;
    rec.size = log.size;
    const codex = log.key.startsWith('codex:');
    const start = rec.at, days = new Map();
    const add = (ts, usage) => {
      if (ts <= (rec.doneTs ?? 0) || !TOKEN_KEYS.some(k => usage[k])) return;
      rec.lastTs = Math.max(rec.lastTs ?? 0, ts);
      if (ts < since || ts > now() + DAY) return;
      const day = days.get(dayOf(ts)) ?? { ts, models: new Map() };
      day.ts = Math.max(day.ts, ts);
      const sum = day.models.get(usage.model);
      if (sum) for (const k of TOKEN_KEYS) sum[k] += usage[k];
      else day.models.set(usage.model, { ...usage });
      days.set(dayOf(ts), day);
    };
    const marks = codex ? CODEX_MARKS : CLAUDE_MARKS;
    for await (const { line, at } of linesOf(fs, log.file, start, log.size)) {
      rec.at = at;
      if (line && marks.some(m => line.includes(m))) {
        let event;
        try { event = JSON.parse(line.toString('utf8')); } catch { /* not a record */ }
        if (event) (codex ? readCodexRecord : readClaudeRecord)(rec, event, add);
      }
      if (rec.skip || rec.at - start >= budget) break;
    }
    state.logs[log.key] = rec;
    for (const [day, { ts, models }] of rec.skip ? [] : days) {
      const all = [...models.values()];
      for (let i = 0; i < all.length; i += MAX_FRAME_MODELS) {
        frames.push({
          convo_id: log.chat ?? log.key, agent: codex ? 'codex' : 'claude', ts,
          turn_id: `cli:${log.key}:${start}:${day}${rec.doneTs ? `:${rec.doneTs}` : ''}${i ? `:m${i}` : ''}`,
          models: all.slice(i, i + MAX_FRAME_MODELS), ...(rec.account ? { account: rec.account } : {}),
        });
      }
    }
    return rec.at - start;
  }

  // One pass. Resolves to whether there is more to read.
  async function scan() {
    const who = identity();
    if (!who) return true;
    load(who);
    if (state.pending.length) { deliver(); return true; }
    const since = Math.max(now() - LOOK_BACK_MS, state.since);
    const chats = chatThreads();
    const logs = await findLogs(since, passes % FULL_EVERY === 0);
    passes += 1;
    const frames = [];
    let left = maxPassBytes, more = false, changed = false;
    for (const log of logs) {
      const rec = state.logs[log.key];
      if (rec?.skip) { rec.mtime = log.mtime; continue; }
      if (rec && rec.ino === log.ino && rec.mtime === log.mtime && rec.size === log.size) continue;
      if (chats.has(log.key.slice('codex:'.length)) && log.key.startsWith('codex:')) {
        state.logs[log.key] = { ...rec, skip: true, mtime: log.mtime };
        changed = true;
        continue;
      }
      if (left <= 0 || frames.length >= maxPassFrames) { more = true; break; }
      try {
        left -= await readLog(log, since, left, frames);
        changed = true;
        // Read in part: look again next pass, though the file may not have changed.
        if (left <= 0 && state.logs[log.key].at < log.size) { state.logs[log.key].mtime = 0; more = true; }
      } catch (e) {
        warn(`[cli-usage] could not read a ${log.key.split(':')[0]} log: ${e.code || e.message}`);
      }
      if (stopped) break;
    }
    if (!changed) return false;
    // A log untouched for longer than the look-back has nothing left to count
    // twice, should it ever be read from the start again.
    for (const [key, rec] of Object.entries(state.logs)) {
      if (rec.mtime && rec.mtime < now() - LOOK_BACK_MS - DAY) delete state.logs[key];
    }
    state.pending = frames;
    save();
    deliver();
    return more;
  }

  // After a failure the next pass goes by what was saved.
  const pass = () => (running ??= scan().catch(e => { state = undefined; throw e; }).finally(() => { running = null; }));
  const plan = ms => {
    if (stopped) return;
    timer = setTimeout(() => {
      pass().catch(e => { warn(`[cli-usage] ${e.message}`); return false; })
        .then(more => plan(more ? CATCH_UP_EVERY_MS : SCAN_EVERY_MS));
    }, ms);
    timer.unref?.();
  };
  return {
    pass,
    // Not at once: a bridge that just started has sessions to bring back.
    start() { plan(2 * MINUTE + random() * 3 * MINUTE); },
    stop() { stopped = true; clearTimeout(timer); },
  };
}
