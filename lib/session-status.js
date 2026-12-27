// Pure helpers for the per-convo session-status frame ("header data"):
// model, context-window gauge, and account rate limits, published to the
// journal at turn end so Matron clients can render them without anyone
// having to run /context or /limits by hand.
//
// The context gauge is computed passively from the `usage` block on the
// turn's ASSISTANT events — input + cache read + cache creation of the last
// API request is the context footprint. NOT from the result event's usage:
// that one is cumulative across every API call in the turn (each call's
// input ≈ the full context, so a 20-tool-call turn "uses" 20× its actual
// context and the gauge reads 2m/1m). Also deliberately NOT sourced by
// sending /context into the session: a polled local command would append
// its own report to the transcript (eating the context it measures), bump
// lastActivityAt (defeating the idle reaper), and race real turns. The
// numbers here are an estimate — close enough for a header gauge, not
// /context's exact accounting.

import os from 'node:os';
import { execFile } from 'node:child_process';
import { stripJournalCreds } from './journal-cred-scope.js';

// Model → context window, after Claude Code's own model table (bundle
// 2.1.280, each entry's context.window / native_1m): Opus 4.7 and later,
// Sonnet 5, Fable and Mythos are natively 1M; Opus 4.0–4.6, Sonnet 4.x and
// Haiku 4.5 are 200k unless started with the [1m] marker. The transcript id
// never carries [1m], so `claude-opus-5-5` must read 1M from the table — an
// Opus 5.5 session really runs to 400k+ between compactions, and a 200k
// default made the roster read "308k/200k 100%".
// Unknown ids keep the conservative 200k.
const WINDOW_200K = 200_000;
const WINDOW_1M = 1_000_000;
const MARKER_1M_RE = /\[1m\]/i;
const NATIVE_1M_FAMILY_RE = /fable|mythos/i;
// family-major[-minor] of a bare or provider-spelled id. The minor is one or
// two digits, so a trailing date (`claude-opus-4-20250514`) is not a revision.
const MODEL_REVISION_RE = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/i;

// The window Claude Code gives a model id, or null when the id is not a
// recognisable Claude model (`<synthetic>`, a Codex model, nothing).
function nativeWindowFor(model) {
  const m = String(model ?? '');
  if (MARKER_1M_RE.test(m) || NATIVE_1M_FAMILY_RE.test(m)) return WINDOW_1M;
  const rev = m.match(MODEL_REVISION_RE);
  if (!rev) return null;
  const family = rev[1].toLowerCase();
  const major = Number(rev[2]);
  const minor = rev[3] ? Number(rev[3]) : 0;
  if (family === 'opus') return major > 4 || (major === 4 && minor >= 7) ? WINDOW_1M : WINDOW_200K;
  if (family === 'sonnet') return major >= 5 ? WINDOW_1M : WINDOW_200K;
  return WINDOW_200K;
}

export function contextWindowFor(model) {
  return nativeWindowFor(model) ?? WINDOW_200K;
}

// What a bare alias resolves to before the transcript names the model:
// Claude Code's `opus` is the current default Opus, native 1M since Opus
// 4.7, and `sonnet` the current default Sonnet, native 1M since Sonnet 5;
// `haiku` is kept at Haiku 4.5's 200k; `fable` is 1M. `default` and `best` name no
// family and decide nothing. `opusplan` is a MIXED alias — Opus while
// planning, Sonnet (its resting model) the rest of the time — so it names no
// family either: the transcript id says which model is running, and before
// any id it rests on Sonnet's 1M.
const ALIAS_WINDOWS = { opus: WINDOW_1M, fable: WINDOW_1M, mythos: WINDOW_1M, sonnet: WINDOW_1M, haiku: WINDOW_200K };
const ALIAS_FAMILY_RE = /opus|sonnet|haiku|fable|mythos/i;
const MIXED_ALIAS_RE = /^opusplan$/i;

function aliasFamilyOf(alias) {
  const bare = alias.replace(MARKER_1M_RE, '');
  if (MIXED_ALIAS_RE.test(bare)) return null;
  return bare.match(ALIAS_FAMILY_RE)?.[0]?.toLowerCase() ?? null;
}

function aliasWindowFor(alias, family) {
  if (alias.startsWith('claude-')) return nativeWindowFor(alias);
  if (MIXED_ALIAS_RE.test(alias)) return ALIAS_WINDOWS.sonnet;
  return family ? ALIAS_WINDOWS[family] ?? null : null;
}

// The window a SESSION really has, from three signals: the alias it was
// started or switched with (`alias`), the model id off the transcript
// (`model`), and the gauge (`contextTokens`).
//   1. An alias carrying [1m] is 1M whatever the id says — the id never
//      carries the marker.
//   2. An alias naming a different family from the id means the session was
//      just switched (opus → haiku): the id and the gauge both belong to
//      the old model until its first assistant record arrives, so the alias
//      alone decides. `opusplan` names no family (see ALIAS_WINDOWS): its id
//      legitimately alternates between Opus and Sonnet.
//   3. A request above 200k can only have been accepted by a 1M window,
//      whatever the names say (a session started outside the bridge as
//      `opus[1m]` on a 200k-default Opus).
//   4. Otherwise the id's native window, then the alias's, then 200k.
export function sessionContextWindow({ model, alias, contextTokens } = {}) {
  const a = String(alias ?? '').trim().toLowerCase();
  if (MARKER_1M_RE.test(a)) return WINDOW_1M;
  const aliasFamily = aliasFamilyOf(a);
  const idFamily = aliasFamilyOf(String(model ?? ''));
  if (aliasFamily && idFamily && aliasFamily !== idFamily) return aliasWindowFor(a, aliasFamily) ?? WINDOW_200K;
  if (Number.isFinite(contextTokens) && contextTokens > WINDOW_200K) return WINDOW_1M;
  return nativeWindowFor(model) ?? aliasWindowFor(a, aliasFamily) ?? WINDOW_200K;
}

// A subagent's context window. Its transcript reports the bare API id, which
// never carries [1m], and a subagent has no alias of its own, so a child of a
// 200k-default model running in its parent's [1m] window would read 200k and
// pin at 100% until its footprint passes 200k. A child of the same model
// inherits the parent session's settled window; a different-family child
// (haiku under opus[1m]) keeps its own.
const MODEL_FAMILY_RE = /\b(opus|sonnet|haiku|fable|mythos)\b/i;

function normalizeModelId(model) {
  return String(model ?? '').toLowerCase().replace(/\[1m\]/g, '').replace(/-\d{8}$/, '').trim();
}

// Same model family, and the same model when both name an explicit revision:
// `opus[1m]` (an alias) matches `claude-opus-5-5`, but `claude-opus-4-1` does
// not match `claude-opus-5-5[1m]`, since an older revision need not share the
// parent's window.
export function sameModelFamily(a, b) {
  if (!a || !b) return false;
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  const fa = String(a).match(MODEL_FAMILY_RE)?.[1]?.toLowerCase();
  const fb = String(b).match(MODEL_FAMILY_RE)?.[1]?.toLowerCase();
  if (fa && fb) return fa === fb && (!/\d/.test(na) || !/\d/.test(nb) || na === nb);
  return na !== '' && na === nb;
}

export function subagentContextWindow({ childModel, parentModel, parentWindow, contextTokens } = {}) {
  const own = sessionContextWindow({ model: childModel, contextTokens });
  if (Number.isFinite(parentWindow) && parentWindow > own && sameModelFamily(childModel, parentModel)) return parentWindow;
  return own;
}

// Context footprint of the last request: everything that was sent up,
// however it was billed. Output tokens are excluded — they aren't part of
// the next request's context accounting here (the next turn's usage will
// include them as input). Returns null when there's nothing usable so the
// caller can distinguish "no turn yet" from a genuine zero.
export function contextTokensFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const tokens = (usage.input_tokens || 0)
    + (usage.cache_read_input_tokens || 0)
    + (usage.cache_creation_input_tokens || 0);
  return tokens > 0 ? tokens : null;
}

// A subagent's event riding the PARENT's stream: print-mode stdout tags them
// with parent_tool_use_id, older inline transcripts with isSidechain. The
// parent pipeline must skip these wholesale — their text/tool_use/tool_result
// belong to the child conversation (the subagent watcher routes them there
// from the agent-<id>.jsonl transcript), and letting them through published
// every subagent narration into the parent convo too (2026-07-15 live dupe).
export function isSidechainEvent(event) {
  if (!event || typeof event !== 'object') return false;
  return Boolean(event.parent_tool_use_id || event.isSidechain);
}

// Context footprint from a parent-stream assistant event. Subagent events
// are skipped — print mode tags them with parent_tool_use_id, older inline
// transcripts with isSidechain — because their usage measures the SUBAGENT's
// context, not the session's; letting one through would make the gauge dip
// to the subagent's fresh little window mid-turn. Returns null whenever this
// event says nothing about the parent's context, so callers keep the last
// good value.
export function contextTokensFromAssistantEvent(event) {
  if (!event || event.type !== 'assistant') return null;
  if (isSidechainEvent(event)) return null;
  return contextTokensFromUsage(event.message?.usage);
}

// Post-compact context size from a compact_boundary system event. The two
// event sources spell the metadata differently: transcript files (iv-mode's
// source) use camelCase compactMetadata.postTokens, stream-json stdout
// (print mode) snake_case compact_metadata.post_tokens. Returns null when
// absent/zero so callers skip the repaint instead of zeroing the gauge.
export function postCompactContextTokens(event) {
  const meta = event?.compactMetadata || event?.compact_metadata;
  const tokens = meta?.postTokens ?? meta?.post_tokens;
  return typeof tokens === 'number' && tokens > 0 ? tokens : null;
}

// Normalized trigger ('manual' | 'auto') from a compact_boundary event,
// reading both metadata spellings (see postCompactContextTokens). Returns
// null when absent so callers treat an unknown trigger conservatively.
export function compactTriggerFrom(event) {
  const meta = event?.compactMetadata || event?.compact_metadata;
  const trigger = meta?.trigger;
  return typeof trigger === 'string' && trigger ? trigger : null;
}

// Chat-facing context gauge, "24k/200k": tokens over the model's window.
// Counts under 10k keep one decimal ("2.4k") so a freshly compacted
// footprint doesn't flatten to "2k"; windows are round numbers and format
// clean ("200k", "1m"). Returns null without a usable token count so
// callers fall back to non-numeric wording.
// `window`, when a positive finite number, overrides the model-derived
// window — a persisted status header carries the session's real window
// (Codex reports its own), which beats guessing from the model name.
export function contextGaugeText(tokens, model, window) {
  if (typeof tokens !== 'number' || tokens <= 0) return null;
  const w = Number.isFinite(window) && window > 0 ? window : contextWindowFor(model);
  return `${formatTokenCount(tokens)}/${formatTokenCount(w)}`;
}

function formatTokenCount(n) {
  if (n >= 1_000_000) return `${roundShort(n / 1_000_000)}m`;
  if (n >= 1_000) return `${roundShort(n / 1_000)}k`;
  return String(n);
}

function roundShort(x) {
  return String(x >= 10 ? Math.round(x) : Math.round(x * 10) / 10);
}

// Mid-turn header repaints ride the parent assistant events, which can fire
// dozens of times a minute in a tool-heavy turn — each one would be a WS
// frame fanned out to every viewing client. Throttle by wall clock instead
// of by event count: event cadence varies wildly (a burst of cheap tool
// calls vs one long think), while "the gauge is at most N seconds stale" is
// the actual user-facing promise. Turn-end/compact publishes stay
// unthrottled — they're the frames that must always land.
export const STATUS_REPAINT_MS = 5_000;

export function statusRepaintDue(lastPublishedAt, now, minIntervalMs = STATUS_REPAINT_MS) {
  return typeof lastPublishedAt !== 'number' || (now - lastPublishedAt) >= minIntervalMs;
}

// Extract the logged-in account's email from a parsed ~/.claude.json.
// Returns null when logged out / malformed — the frame simply omits it.
// Pure (takes the parsed object); the file read + TTL cache live in
// index.js (getAccountEmail).
export function emailFromClaudeConfig(config) {
  const email = config?.oauthAccount?.emailAddress;
  return typeof email === 'string' && email ? email : null;
}

// The login the Claude meters belong to: `{email, org_id?}` from
// ~/.claude.json's oauthAccount (organizationUuid — one email can sit in
// more than one organisation, each with its own allowance), or null when
// logged out / malformed. Pure, like emailFromClaudeConfig.
export function claudeIdentityFromConfig(config) {
  const email = emailFromClaudeConfig(config);
  if (!email) return null;
  const org = config?.oauthAccount?.organizationUuid;
  return { email, ...(typeof org === 'string' && org && org.length <= 128 ? { org_id: org } : {}) };
}

// Assemble the status frame payload. Every part is optional — a fresh
// session may know only its model, a resumed one may have limits before its
// first turn — and absent parts are omitted (not nulled) so clients can
// keep whatever they last rendered.
//
// The composer's three argument fields are the deliberate EXCEPTION to that
// rule, because they are the only ones that can go BACKWARDS — to unknown, or
// to "nothing on offer". Sessions reset effort on start/restart/resume (see
// lib/effort-tracker.js) and a mid-session /switch swaps the whole agent under
// a live convo. Under a sticky merge, omission reads as "unchanged", so
// staying silent would leave the app rendering a pre-restart effort level, or
// Claude's seven levels offered on a Codex session whose /effort refuses them
// with a stale "· xhigh" beside the Codex model. Omission cannot express
// "forget what you had", so these three are tri-state on the wire:
//
//   model_options / effort_levels
//     absent      -> no opinion; keep what you last rendered. Reserved for old
//                    bridges and for frames about something other than a main
//                    session (subagent convos)
//     []          -> this agent offers NOTHING; drop what you last rendered
//     [ … ]       -> the offered {value,label} arguments
//
//   effort
//     absent      -> no opinion; keep what you last rendered (as above)
//     null        -> UNKNOWN / not applicable; clear what you last rendered
//     "<level>"   -> the tracked level
//
// Each provider publishes its own model and effort offers. Codex discovers
// these through app-server; unavailable catalogs retain only the config-default
// choice. Neither provider inherits the other's model names or effort levels.
//
// The clearing values are re-published on EVERY frame rather than sent once,
// so a client that missed one still converges. That matters twice over: the
// journal's status replay cache is replace-not-merge, so the LAST frame is
// what a cold-starting client sees, verbatim. Every publisher must therefore
// emit a complete frame — see the publisher audit in test/session-status.js.
//
// `vitals`, when present, is the host CPU/RAM snapshot (see hostVitals). It
// lives at TOP LEVEL (status.vitals), NOT inside limits[]: limits[] is the
// Claude-account subscription-meter list clients render as "N% used" gauges,
// and host vitals are neither account-scoped nor subscription meters. Keeping
// them out of limits[] keeps account quotas separate for both providers.
// `modelOptions` / `effortLevels` are the composer's argument offers for
// /model and /effort — {value,label} lists built by the modules that own the
// registries (modelOptions() in lib/model-aliases.js, effortOptions() in
// lib/effort-command.js). SESSION-SCOPED, not global. `effort` is the current
// level, optimistically tracked by lib/effort-tracker.js — the bridge cannot
// read it back, so unknown is a null, never a guess.
export function buildSessionStatus({ model, contextTokens, contextWindow, limits, email, vitals, workdir, modelOptions, effortLevels, effort, stall, extras } = {}) {
  const status = {};
  if (model) status.model = model;
  // The session's effective MCP extras (e.g. ["browser"]): what this process
  // was actually spawned with, so clients can show "browser tools on" from
  // data instead of scraping the transcript. Same tri-state as the option
  // lists: undefined omits (old bridges, subagent and helper frames, where
  // clients must hide the row rather than guess); ANY array publishes, and
  // an empty one states "no extras" so an off state lands too. Only
  // non-empty strings survive, deduped, in the caller's order.
  if (Array.isArray(extras)) {
    status.extras = Array.from(new Set(extras.filter((x) => typeof x === 'string' && x)));
  }
  // Tri-state (see the exception documented above): a caller with no opinion
  // passes undefined and the field is omitted; ANY array publishes as-is, so
  // an empty one states "nothing on offer" rather than vanishing.
  if (Array.isArray(modelOptions)) status.model_options = modelOptions;
  if (Array.isArray(effortLevels)) status.effort_levels = effortLevels;
  // Likewise: `undefined` omits, anything else publishes — a non-empty string
  // as itself, unknown as an explicit null.
  if (effort !== undefined) status.effort = (typeof effort === 'string' && effort) ? effort : null;
  if (typeof email === 'string' && email) status.email = email;
  // The session's working directory, so clients can render the header's
  // workdir segment. Every session type sets workdir at creation, so it is
  // normally present; the field is still guarded and omitted (not nulled) when
  // a caller passes an empty/absent value, matching the other optional fields —
  // clients then keep whatever they last rendered.
  if (typeof workdir === 'string' && workdir) status.workdir = workdir;
  if (typeof contextTokens === 'number' && contextTokens > 0 && contextWindow !== null) {
    const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : contextWindowFor(model);
    status.context = {
      tokens: contextTokens,
      window,
      pct: Math.min(100, Math.round((contextTokens / window) * 100)),
    };
  }
  if (Array.isArray(limits) && limits.length > 0) status.limits = limits;
  // The usage-limit stall detected by lib/stall-detector.js — omitted (not
  // nulled) when the session is not stalled. The journal persists it for
  // the roster (spec 2026-09-29 coordinator session control §3).
  if (stall && typeof stall === 'object') status.stall = stall;
  if (vitals) status.vitals = vitals;
  return status;
}

// --- Host vitals: CPU + RAM as a top-level status snapshot -------------------
// Emitted as a top-level `status.vitals` object { cpu_pct, ram_pct,
// sampled_at_ms }, NOT as entries in limits[]. limits[] is the Claude-account
// subscription-meter list (clients render each as an "N% used" gauge, red near
// exhaustion); host CPU/RAM are host-global machine metrics, not account
// meters, so putting them in limits[] made clients paint "RAM 85%" as a
// near-exhausted subscription. Top level is additive (old clients ignore the
// unknown key) and keeps host measurements separate from account quotas.

// Sum idle + total CPU ticks across all cores from an os.cpus() snapshot.
function cpuTicks() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

// CPU busy % is a SCHEDULED sample, not a per-call one. journalStatus fires
// multiple times in a single tick (several sessions sharing one limits-refresh
// promise, a compact-boundary repaint), so a sampler that mutated a shared
// baseline on every read would see a ~0 interval on the 2nd/3rd call and emit
// 0/100 garbage. Instead a fixed-cadence interval owns the baseline and writes
// a cached value; hostVitals() only READS the cache and never mutates.
//
// _priorCpuTicks is touched ONLY by sampleCpuOnce (the scheduled step + tests).
// _cachedCpuPct holds the last VALID busy %; a degenerate (zero-tick) window
// preserves it rather than overwriting with garbage. _cachedCpuSampledAtMs is
// stamped alongside _cachedCpuPct on every SUCCESSFUL sample so hostVitals()
// can publish the reading's age — the CPU cache is refreshed on a 15s cadence but
// only PUBLISHED at turn end (journalStatus replays the last status to new
// viewers), so without this stamp an idle convo shows an arbitrarily old reading
// as if it were current (stale-replay blocker).
let _priorCpuTicks = null;
let _cachedCpuPct = null;
let _cachedCpuSampledAtMs = null;
let _cpuSamplerHandle = null;

// One scheduled sampling step: diff fresh ticks against the prior scheduled
// snapshot and update the cache. First call only establishes the baseline
// (leaves the cache untouched). A zero-elapsed window preserves the prior
// cached value. Exported for deterministic testing; in production only the
// interval and startCpuSampler's priming call invoke it. `ticks` is injectable
// so tests can drive a precise zero-delta window instead of racing real jiffy
// accumulation between two os.cpus() reads (defaults to a live snapshot).
export function sampleCpuOnce(ticks = cpuTicks()) {
  const cur = ticks;
  const prev = _priorCpuTicks;
  _priorCpuTicks = cur;
  if (!prev) return;
  const idleDelta = cur.idle - prev.idle;
  const totalDelta = cur.total - prev.total;
  if (totalDelta <= 0) return; // preserve _cachedCpuPct, don't emit 0/100
  const busy = 1 - idleDelta / totalDelta;
  _cachedCpuPct = Math.max(0, Math.min(100, Math.round(busy * 100)));
  _cachedCpuSampledAtMs = Date.now(); // age of THIS valid reading
}

// Read-only accessor for the latest cached CPU busy % (integer 0-100), or null
// before the sampler has produced a first valid value. Never mutates state, so
// it is safe to call many times within one tick.
export function cpuPercent() {
  return _cachedCpuPct;
}

// Epoch-ms time of the last VALID CPU sample, or null before the sampler has
// produced one. Paired with cpuPercent() so a client can expire/hide a reading
// that was cached long before it was replayed to the viewer. Never mutates.
export function cpuSampledAtMs() {
  return _cachedCpuSampledAtMs;
}

// Start the fixed-cadence CPU sampler. Idempotent. Establishes the baseline
// immediately, then refreshes the cache every intervalMs. .unref()'d so it
// never holds the process open. Wire startCpuSampler() once at boot and
// stopCpuSampler() from the shutdown hook.
// `onSample`, when given, runs right after each scheduled sample (not after
// the priming call), so a publisher can follow the sampler without a second
// timer drifting against it. A throw from it never stops the sampler.
export function startCpuSampler(intervalMs = 15000, onSample = null) {
  if (_cpuSamplerHandle) return;
  sampleCpuOnce(); // establish the baseline (no cached value yet)
  refreshMacMemory();
  _cpuSamplerHandle = setInterval(() => {
    sampleCpuOnce();
    // On macOS the publisher waits for this tick's vm_stat run, so what it
    // sends carries this tick's memory figure and time, not the last one's.
    refreshMacMemory(() => {
      if (onSample) { try { onSample(); } catch { /* best-effort */ } }
    });
  }, intervalMs);
  if (typeof _cpuSamplerHandle.unref === 'function') _cpuSamplerHandle.unref();
}

export function stopCpuSampler() {
  if (_cpuSamplerHandle) {
    clearInterval(_cpuSamplerHandle);
    _cpuSamplerHandle = null;
  }
  _priorCpuTicks = null;
  _cachedCpuPct = null;
  _cachedCpuSampledAtMs = null;
  _macAvailableBytes = null;
  _macSampledAtMs = 0;
}

// --- Memory: what new work can still use ---------------------------------
// os.freemem() means different things per OS. On Linux it is MemAvailable
// (free pages plus the page cache the kernel can drop), which is the number
// we want. On macOS it is only the completely unused pages, which a healthy
// Mac keeps near zero because it fills spare memory with file cache, so a
// 16 GB Mac would read "200M free" all day. There we read `vm_stat` and
// count memory as Activity Monitor does: used = app memory (anonymous pages
// less purgeable ones) + wired + compressed; available = total - used.
let _macAvailableBytes = null;
let _macSampledAtMs = 0;
let _macMemoryInflight = false;
// A vm_stat reading older than this is not used: if vm_stat starts failing,
// the reading falls back to os.freemem() (live, if low) rather than
// repeating an old figure under a fresh sample time.
export const MAC_MEMORY_FRESH_MS = 60000;

// Parse `vm_stat` output into available bytes, or null when it does not
// look like vm_stat (the caller then falls back to os.freemem()). Pure, so
// it unit-tests on any OS.
export function parseVmStat(text, totalBytes) {
  if (typeof text !== 'string' || !Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages = (label) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const anonymous = pages('Anonymous pages');
  const wired = pages('Pages wired down');
  const compressed = pages('Pages occupied by compressor');
  const purgeable = pages('Pages purgeable') ?? 0;
  if (anonymous === null || wired === null || compressed === null) return null;
  const used = (Math.max(0, anonymous - purgeable) + wired + compressed) * pageSize;
  return Math.max(0, Math.min(totalBytes, Math.round(totalBytes - used)));
}

// Refresh the macOS reading in the background (vm_stat takes a few ms), then
// call `done` (on every path, success or not). Elsewhere, or while a run is
// already going, `done` runs at once. Called from the CPU sampler, so the
// reading is at most one sample old; a failed run keeps the previous reading
// until MAC_MEMORY_FRESH_MS retires it.
function refreshMacMemory(done = () => {}) {
  if (process.platform !== 'darwin' || _macMemoryInflight) { done(); return; }
  _macMemoryInflight = true;
  try {
    execFile('vm_stat', { timeout: 5000, env: stripJournalCreds() }, (err, stdout) => {
      _macMemoryInflight = false;
      if (!err) {
        const avail = parseVmStat(String(stdout), os.totalmem());
        if (avail !== null) { _macAvailableBytes = avail; _macSampledAtMs = Date.now(); }
      }
      done();
    });
  } catch {
    _macMemoryInflight = false;
    done();
  }
}

// { free_bytes, total_bytes } of memory, or null if the OS reports no total.
// free_bytes is memory available to new work (see above), never above total.
export function memoryReading({ platform = process.platform, now = Date.now(), macBytes = _macAvailableBytes, macAt = _macSampledAtMs } = {}) {
  const total = os.totalmem();
  if (!Number.isFinite(total) || total <= 0) return null;
  const macFresh = platform === 'darwin' && macBytes !== null && now - macAt <= MAC_MEMORY_FRESH_MS;
  const raw = macFresh ? macBytes : os.freemem();
  const free = Math.max(0, Math.min(total, Math.round(raw)));
  // sampled_at_ms: when this figure was measured (the vm_stat run, else now).
  return { free_bytes: free, total_bytes: Math.round(total), sampled_at_ms: macFresh ? macAt : now };
}

// Used-RAM percent (0-100 integer), or null if the OS reports no total
// memory. From memoryReading, so it agrees with the free figure beside it.
export function ramPercent() {
  const m = memoryReading();
  if (!m) return null;
  return Math.max(0, Math.min(100, Math.round(((m.total_bytes - m.free_bytes) / m.total_bytes) * 100)));
}

// The box's CPU count as the OS lists it. Deliberately not
// os.availableParallelism(), which can follow a container's CPU quota or
// affinity mask: the load average is the whole machine's (/proc/loadavg is
// not per-container), so it is judged against the whole machine's cores.
export function coreCount() {
  try {
    const n = (os.cpus() || []).length;
    return Number.isInteger(n) && n >= 1 ? n : null;
  } catch {
    return null;
  }
}

// { load_1, load_5, cores }: the 1- and 5-minute load averages (two
// decimals) with the core count, so a reader can tell a box running more
// work than it has cores for. Null on Windows, which has no load average
// (os.loadavg() there is always zeros), and when the core count is unknown.
export function loadReading(platform = process.platform, loadavg = os.loadavg(), cores = coreCount()) {
  if (platform === 'win32' || !cores) return null;
  const [one, five] = loadavg || [];
  if (!Number.isFinite(one) || !Number.isFinite(five) || one < 0 || five < 0) return null;
  return { load_1: Math.round(one * 100) / 100, load_5: Math.round(five * 100) / 100, cores };
}

// Host CPU + RAM snapshot for the status frame's top-level `vitals` object.
// Shape: { cpu_pct, ram_pct, sampled_at_ms }.
//   - cpu_pct: cached busy % (integer 0-100), or null until the sampler has a
//     first valid reading. Read-only here — never samples.
//   - ram_pct: used-RAM % (integer 0-100) computed inline, or null if the OS
//     reports no total memory.
//   - sampled_at_ms: epoch ms of the CPU cache-stamp (its 15s cadence), or now
//     for a RAM-only reading before the sampler has warmed. Clients expire/hide
//     the whole vitals object off this: the publisher replays the last status
//     frame to new viewers, so an idle convo would otherwise render an
//     arbitrarily old reading as current. The CPU reading is the one with real
//     staleness (a cache); RAM is read inline so it is at least this fresh.
// Returns null when neither metric is available (keeps status.vitals absent
// rather than emitting an all-null object).
// The stamp is the OLDER of the CPU sample and the memory reading, so a
// macOS vm_stat figure (up to MAC_MEMORY_FRESH_MS old) never rides under a
// newer CPU time.
export function hostVitals() {
  const cpu = cpuPercent();
  const ram = ramPercent();
  if (cpu === null && ram === null) return null;
  const memAt = memoryReading()?.sampled_at_ms ?? Date.now();
  return {
    cpu_pct: cpu,
    ram_pct: ram,
    sampled_at_ms: Math.min(cpuSampledAtMs() ?? Date.now(), memAt),
  };
}

// The `vitals` block of a box_status report: hostVitals() when BOTH readings
// exist (the journal keeps the core keys all-or-nothing, so a partial block
// would be dropped), else null. It also carries the load averages with the
// core count, and free and total memory, for `agent_boxes`; the journal
// keeps each of those groups or drops it on its own, and the load group is
// left out where there is no load average (Windows).
export function boxVitals() {
  const v = hostVitals();
  if (!v || typeof v.cpu_pct !== 'number' || typeof v.ram_pct !== 'number') return null;
  const load = loadReading();
  const mem = memoryReading();
  return {
    ...v,
    ...(load || {}),
    ...(mem ? { mem_free_bytes: mem.free_bytes, mem_total_bytes: mem.total_bytes } : {}),
    // Never newer than the memory figure it carries (hostVitals takes the
    // older stamp too; this covers a vm_stat run landing in between).
    ...(mem ? { sampled_at_ms: Math.min(v.sampled_at_ms, mem.sampled_at_ms) } : {}),
  };
}

// Whether a vitals report is due. `last` is { cpu_pct, ram_pct, at } of the
// previous send (or null). Due when nothing was sent yet, when CPU or RAM has
// moved by `deltaPct` points or more since then, or when `heartbeatMs` has
// passed (so a client can tell a steady box from a silent one).
export function boxVitalsDue(last, cur, now, { deltaPct, heartbeatMs }) {
  if (!cur) return false;
  if (!last) return true;
  if (now - last.at >= heartbeatMs) return true;
  return Math.abs(cur.cpu_pct - last.cpu_pct) >= deltaPct
    || Math.abs(cur.ram_pct - last.ram_pct) >= deltaPct;
}
