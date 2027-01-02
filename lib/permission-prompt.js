// Pure helpers for the print-mode permission prompt flow (spec:
// docs/superpowers/specs/2026-08-10-auto-permission-mode-design.md).
//
// Print-mode sessions spawn with `--permission-mode auto` and route every gated
// MCP call through the ask-user MCP server's permission_request tool to the
// bridge, which is the deciding layer (the classifier in permission-eval.js is
// the automatic tier on top; see permissionSpawnArgs and decidePermissionOutcome
// below). Undecided calls surface as a Matron button card. The card's button VALUES
// are namespaced `perm:<requestId>:<verdict>` and ride the journal
// prompt_reply picker path (lib/picker-dispatch.js), exactly like
// `timer:cancel:<id>`. The registry here is the bridge-side pending store the
// tool polls via GET /permission-request/:id — the /secret/:id shape:
// answered entries are consumed on read; unanswered entries expire by TTL in
// lockstep with the tool's own poll deadline, which fail-closes to deny.

import { memoryRecallEntry } from './memory-recall-hook.js';
import { randomUUID } from 'crypto';
import { classifyPermission } from './permission-eval.js';
import { hookEntry, nodeHookEntry } from './hook-command.js';
import { managedBypassDisabled } from './claude-managed-settings.js';
import { encodeGatePolicy } from './claudeai-connectors.js';
import { plain } from './plain-copy.js';
import { isDocsTool } from './docs-tools.js';

export const DENY_MESSAGE = 'The user denied this tool use from Matron.';

// The most a permission card shows of a tool call's input, in characters of
// the rendered preview. The card shows the whole input, never a cut of it:
// "Allow once" releases exactly the input Claude sent, so the user must be
// able to read all of it first. An input whose preview is longer than this is
// refused before any card is minted (see permissionInputRefusal), the same
// rule foreign_action_request applies to the calls it files.
export const PERMISSION_PREVIEW_MAX = 16 * 1024;

// One expiry policy for the whole request lifecycle: the ask-user tool's poll
// deadline AND the bridge registry's TTL both resolve through here, so a card
// can never outlive the poller that would honor it. Out-of-range overrides
// (NaN, non-positive, infinite, > 1 h) fall back to the 5-minute default
// rather than producing an immediate deny or an unbounded wait.
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300000;
export const MAX_PERMISSION_TIMEOUT_MS = 3600000;

export function resolvePermissionTimeoutMs(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PERMISSION_TIMEOUT_MS;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_PERMISSION_TIMEOUT_MS
    ? ms
    : DEFAULT_PERMISSION_TIMEOUT_MS;
}

// Bidirectional control characters (RLO/LRO, embeddings, isolates, marks) can
// make a card display reordered text while Claude receives the original value
// — a prompt-injection display-spoof vector. Strip them from everything we
// render; Claude still gets the raw input via updatedInput.
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

// Anything a renderer may treat as a line break: CR, LF, NEL, and the Unicode
// line and paragraph separators.
const NOTICE_LINE_BREAKS = /[\r\n\u0085\u2028\u2029]+/g;

function stripBidi(text) {
  return String(text).replace(BIDI_CONTROLS, '');
}

// What the card shows for a call. Bash shows its command, then its
// description, then any other fields of the input (timeout, background or
// sandbox options) as JSON, so nothing that changes what runs stays off the
// card. Every other tool shows its whole input as JSON. Returns null when the
// input cannot be written out as JSON, so the caller can tell a faithful
// preview from a placeholder.
function previewFor(toolName, input) {
  if (toolName === 'Bash' && input && typeof input === 'object' && typeof input.command === 'string') {
    const { command, ...rest } = input;
    const lines = [command];
    if (typeof rest.description === 'string') {
      if (rest.description) lines.push(`# ${rest.description}`);
      delete rest.description;
    }
    if (Object.keys(rest).length > 0) {
      try {
        lines.push(`# other input: ${JSON.stringify(rest)}`);
      } catch {
        return null;
      }
    }
    return lines.join('\n');
  }
  try {
    const json = JSON.stringify(input ?? {});
    return typeof json === 'string' ? json : null;
  } catch {
    return null;
  }
}

// The preview exactly as the card renders it (bidi controls stripped), or
// null when the input cannot be shown faithfully.
export function permissionPreview(toolName, input) {
  const preview = previewFor(toolName, input);
  return preview === null ? null : stripBidi(preview);
}

// The reason a call cannot be put on a permission card, or null when it can.
// The card offers "Allow once" for the input it shows, so an input the card
// could only show in part is refused rather than cut. The message goes back
// to Claude as the deny reason and says how to proceed.
export function permissionInputRefusal(toolName, input) {
  if (isDocsTool(toolName)) return 'Docs cannot be sent through a Matron permission card.';
  // The card strips bidirectional controls so they cannot reorder what it
  // shows; the approved input would still carry them. Such an input is not
  // the one the user would read, so it is refused rather than shown altered.
  const raw = previewFor(toolName, input);
  if (raw !== null && raw !== stripBidi(raw)) {
    return 'This tool input contains bidirectional text-direction control characters, which a Matron permission card cannot show faithfully, so it was not sent for approval. Remove them and try again.';
  }
  const preview = permissionPreview(toolName, input);
  if (preview === null) {
    return 'This tool input cannot be shown to your user on a Matron permission card, so it was not sent for approval.';
  }
  if (preview.length > PERMISSION_PREVIEW_MAX) {
    return `This tool input is too long to show your user in full on a Matron permission card (${preview.length} characters; the card shows at most ${PERMISSION_PREVIEW_MAX}), so it was not sent for approval. Split the work into smaller calls (for example, write a file in parts) and each one will be asked for separately.`;
  }
  return null;
}

export function renderPermissionCard({ toolName, input, who = 'Claude' }) {
  const name = stripBidi(toolName);
  let preview = permissionPreview(toolName, input);
  // The tool refuses these inputs before a card is minted
  // (permissionInputRefusal). Should one reach the card anyway, it says
  // plainly that what it shows is not the whole input, instead of a quiet cut.
  if (preview === null) {
    preview = '(this input cannot be shown in full; deny it)';
  } else if (preview.length > PERMISSION_PREVIEW_MAX) {
    preview = `${preview.slice(0, PERMISSION_PREVIEW_MAX)}\n… (the input is longer than this card can show; deny it)`;
  }
  return {
    plain: plain('permissionQuestion', { toolName: name, preview })
      ?? `🔐 Permission: ${who} wants to run ${name}\n${preview}`,
    permission: { tool: name, input: preview },
  };
}

// `always`: false for a call that asks every time.
export function permissionButtons(requestId, toolName, { always = true } = {}) {
  return {
    buttons: [
      { id: 'perm-allow', label: plain('permissionAllow') ?? 'Allow once', value: `perm:${requestId}:allow` },
      ...(always ? [{ id: 'perm-always', label: plain('permissionAlways') ?? `Always allow ${stripBidi(toolName)} (session)`, value: `perm:${requestId}:always` }] : []),
      { id: 'perm-deny', label: plain('permissionDeny') ?? 'Deny', value: `perm:${requestId}:deny` },
    ],
    mode: 'pick_one',
  };
}

// Strict shape validation (defense-in-depth like parsePickerValue): the
// request id must be a UUID and the verdict one of the three the buttons emit.
const PERM_TAP = /^perm:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(allow|always|deny)$/;

export function parsePermTap(value) {
  const m = typeof value === 'string' ? value.match(PERM_TAP) : null;
  return m ? { requestId: m[1], verdict: m[2] } : null;
}

// The persisted per-room bypassMode, as far as it may be trusted. The
// sessions file sits in the home directory of the user the sessions run as,
// so a gated session can edit it: a value read back from it may only LOWER a
// session's permissions, never raise them above the box default. `false`
// (the user's --auto) is kept; `true` is kept only where the box default is
// bypass anyway. A `true` above an auto box default comes back as undefined
// with `raised: true`, and the session falls back to the box default; the
// user's --bypass (or /restart --bypass) turns it on again. Flags given in
// the room and the live session's own choice never pass through here.
export function trustedPersistedBypass(persisted, boxDefaultBypass = true) {
  if (persisted === false) return { bypass: false, raised: false };
  if (persisted === true) {
    return boxDefaultBypass === true
      ? { bypass: true, raised: false }
      : { bypass: undefined, raised: true };
  }
  return { bypass: undefined, raised: false };
}

// Resolve a session's bypassMode: an explicit --bypass/--auto flag wins;
// otherwise the value persisted for the room, as trustedPersistedBypass
// allows it; otherwise the box default (index.js MATRON_PERMISSION_MODE,
// bypass unless set to 'auto'). Sessions persisted before the feature carry
// no bypassMode and land on the box default — which, being bypass, is also
// exactly how they ran before.
export function resolveBypassMode(flag, persisted, boxDefaultBypass = true) {
  if (typeof flag === 'boolean') return flag;
  const kept = trustedPersistedBypass(persisted, boxDefaultBypass).bypass;
  if (typeof kept === 'boolean') return kept;
  return boxDefaultBypass === true;
}

export const PERSISTED_BYPASS_IGNORED_WARNING =
  'This session was saved with permissions bypassed, which is above this box\'s default (auto). '
  + 'A saved setting cannot raise permissions on its own, so it resumes in auto mode with Matron permission cards. '
  + 'Use /restart --bypass to bypass permissions again.';

// The spawn-arg fragment that replaces the hardwired
// '--dangerously-skip-permissions' in index.js print-mode spawns.
//
// The gated (non-bypass) path makes the BRIDGE the deciding layer for MCP calls
// WITHOUT changing which settings sources the CLI loads: the user, project and
// local settings files (with their CLAUDE.md, `env` block, hooks and permission
// rules) all load normally. The bridge decides gated `mcp__*` calls through a
// PreToolUse hook it adds in the session's inline `--settings` (see
// buildPrintSessionSettings). Hooks merge additively across settings sources, so
// the gate runs alongside the user's own hooks, never instead of them.
// `asks`: a session whose own hook can ask for a card, bypass included. Without
// the tool the CLI refuses such a call instead.
const PROMPT_TOOL = ['--permission-prompt-tool', 'mcp__ask-user__permission_request'];
export function permissionSpawnArgs(bypass, { asks = false } = {}) {
  return bypass
    ? ['--dangerously-skip-permissions', ...(asks ? PROMPT_TOOL : [])]
    : ['--permission-mode', 'auto', ...PROMPT_TOOL];
}

// Claude Code refuses `--dangerously-skip-permissions` when it runs as root:
// it prints "cannot be used with root/sudo privileges for security reasons"
// and exits 1, unless IS_SANDBOX=1 or CLAUDE_CODE_BUBBLEWRAP is set. This
// mirrors that predicate exactly (uid 0, IS_SANDBOX must be the string "1")
// so a bridge deployed as root downgrades to auto mode instead of
// crash-looping every bypass spawn. Codex has no equivalent check.
export function isRootOutsideSandbox(opts = {}) {
  // Resolve getuid via an explicit key check rather than a destructuring
  // default: `{ getuid = process.getuid }` rebinds an *explicitly-passed*
  // `undefined` back to the real `process.getuid`, so a caller (or test)
  // cannot inject "no getuid" to simulate a non-POSIX platform. On a POSIX
  // root host that rebinding makes `process.getuid()` return 0 and the
  // predicate wrongly reports root-outside-sandbox. Honor an explicit
  // `undefined`; fall back to `process.getuid` only when the key is absent.
  const getuid = 'getuid' in opts ? opts.getuid : process.getuid;
  const { env = process.env } = opts;
  if (typeof getuid !== 'function') return false;
  if (getuid() !== 0) return false;
  if (env.IS_SANDBOX === '1') return false;
  if (env.CLAUDE_CODE_BUBBLEWRAP) return false;
  return true;
}

export const ROOT_BYPASS_WARNING =
  'The bridge is running as root, and Claude Code refuses --dangerously-skip-permissions under root. '
  + 'This session falls back to auto permission mode with Matron permission cards. '
  + 'Run the bridge as an unprivileged user, or set IS_SANDBOX=1 in its environment to allow bypass as root.';

// Applied to the resolved bypassMode right before the spawn args are built.
// The persisted per-room choice is left untouched: the downgrade is a
// property of the host, not of the session, so moving the bridge off root
// (or setting IS_SANDBOX=1) restores bypass on the next spawn.
export function guardRootBypass(bypass, opts) {
  if (bypass && isRootOutsideSandbox(opts)) return { bypass: false, downgraded: true };
  return { bypass, downgraded: false };
}

export const MANAGED_BYPASS_WARNING =
  "Claude Code's managed settings disable bypass mode (permissions.disableBypassPermissionsMode), "
  + 'so --dangerously-skip-permissions would leave every command that needs approval refused, with no card to approve it. '
  + 'This session falls back to auto permission mode with Matron permission cards.';

// Every host-level reason a bypass spawn cannot run bypassed, applied to the
// resolved bypassMode right before the spawn args are built: running as root
// outside a sandbox (guardRootBypass), or managed settings that disable
// bypass mode. Like the root guard, it leaves the persisted per-room choice
// alone: lifting the policy restores bypass on the next spawn. `warning` is
// the text for the log and the room card, or null when nothing changed.
// opts.managedBypassDisabled overrides the managed-settings read (tests).
export function guardSpawnBypass(bypass, opts = {}) {
  const root = guardRootBypass(bypass, opts);
  if (root.downgraded) return { bypass: false, downgraded: true, warning: ROOT_BYPASS_WARNING };
  if (!bypass) return { bypass: false, downgraded: false, warning: null };
  const policyOff = typeof opts.managedBypassDisabled === 'boolean'
    ? opts.managedBypassDisabled
    : managedBypassDisabled(opts);
  if (policyOff) return { bypass: false, downgraded: true, warning: MANAGED_BYPASS_WARNING };
  return { bypass: true, downgraded: false, warning: null };
}

// How long an ANSWERED entry survives waiting for its poller to collect the
// verdict. The unanswered TTL expires in lockstep with the tool's poll
// deadline (see resolvePermissionTimeoutMs); a tap can land in the final
// sub-second before that deadline, so the verdict gets a short grace window
// for the ≤500 ms-later poll instead of being reaped with the card.
const ANSWERED_GRACE_MS = 60000;

// Bridge-side pending-permission store. Pass ttlMs = the same resolved
// permission timeout the ask-user tool polls with: an unanswered card then
// expires exactly when the tool fail-closes to deny, so a late tap can never
// record a verdict (answer() === null → informative no-op) after Claude has
// already received the timeout denial.
export function createPermissionRegistry({
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
  mintId = randomUUID,
  ttlMs = DEFAULT_PERMISSION_TIMEOUT_MS,
} = {}) {
  const entries = new Map();
  return {
    // `call`: what the guard of a people chat checks again once the answer is in.
    create({ roomId, toolName, input, call = null }) {
      const id = mintId();
      const timer = setTimer(() => { entries.delete(id); }, ttlMs);
      entries.set(id, { roomId, toolName, input, call, answered: false, collected: false, behavior: null, message: null, timer });
      return { id };
    },
    // Records a verdict atomically: room affinity and the closed verdict set
    // are checked BEFORE any state changes, so a refused answer leaves the
    // entry pending — the right room can still answer, and a poller never
    // sees a verdict from a tap the bridge refused to honor.
    answer(id, verdict, expectedRoomId) {
      const entry = entries.get(id);
      if (!entry || entry.answered) return null;
      if (verdict !== 'allow' && verdict !== 'always' && verdict !== 'deny') return null;
      if (expectedRoomId !== undefined && entry.roomId !== expectedRoomId) return null;
      clearTimer(entry.timer);
      entry.timer = setTimer(() => { entries.delete(id); }, ANSWERED_GRACE_MS);
      entry.answered = true;
      entry.behavior = verdict === 'deny' ? 'deny' : 'allow';
      entry.message = verdict === 'deny' ? DENY_MESSAGE : null;
      return { roomId: entry.roomId, toolName: entry.toolName, ...(entry.input === undefined ? {} : { input: entry.input }), verdict, behavior: entry.behavior };
    },
    // The hook's poll. An answer is handed over again if the hook asks again
    // (the reply that carried it was lost), until its grace window ends.
    read(id) {
      const entry = entries.get(id);
      if (!entry) return null;
      if (!entry.answered) return { answered: false };
      entry.collected = true;
      return { answered: true, behavior: entry.behavior, message: entry.message };
    },
    // Whether the answer still counts can't be said now: it stays, and the
    // hook is told to ask again.
    putOff(id) {
      const entry = entries.get(id);
      if (!entry) return null;
      clearTimer(entry.timer);
      entry.timer = setTimer(() => { entries.delete(id); }, ANSWERED_GRACE_MS);
      entry.collected = false;
      return { answered: false };
    },
    // Withdraws a request whose card never reached the user (delivery
    // failure): the POST route cancels and responds non-OK so the tool
    // denies immediately instead of polling a card nobody can see.
    cancel(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      clearTimer(entry.timer);
      entries.delete(id);
      return true;
    },
    // A stopped session waits for none of its cards any more.
    withdraw(roomId) {
      for (const [id, entry] of entries) if (entry.roomId === roomId) this.cancel(id);
    },
    // The room a pending or answered request belongs to, without collecting
    // its verdict (the poll route uses it to see whose hook is waiting).
    roomOf(id) {
      return entries.get(id)?.roomId ?? null;
    },
    callOf: id => entries.get(id)?.call ?? null,
    // How many of a room's cards are still unanswered.
    pendingFor(roomId) {
      let n = 0;
      for (const entry of entries.values()) if (entry.roomId === roomId && !entry.answered) n += 1;
      return n;
    },
    // How many of a room's cards the hook is still waiting on: unanswered, or
    // answered but not collected by its next poll yet. Claude's dialog is on
    // screen until then, so an Enter could still pick its Yes after a Deny.
    waitingFor(roomId) {
      let n = 0;
      for (const entry of entries.values()) if (entry.roomId === roomId && !entry.collected) n += 1;
      return n;
    },
    size() { return entries.size; },
  };
}

// --- Classifier → transport decision (spec: MCP permission classifier, #208) ---
//
// The classifier (lib/permission-eval.js) is the pure decision layer; this maps
// its verdict to what the POST /permission-request route returns to the
// permission_request tool. Three outcomes:
//   allow → respond `{behavior:'allow'}` immediately, no card (same tier as an
//           earlier "Always allow" tap: a silent, session-scoped allow).
//   deny  → respond `{behavior:'deny', message: DENY_MESSAGE}` immediately AND
//           surface a plain room notice, so a policy denial is VISIBLE without a
//           card. (ask-user.js honours a POST-level deny in addition to allow.)
//   card  → everything else — `ask`, `default-gated`, and any snapshot marked
//           uncertain (classifyPermission fails closed: uncertain never widens
//           to allow) — falls through UNCHANGED to today's card mint.
export function decidePermissionOutcome(snapshot, toolName) {
  const verdict = classifyPermission(snapshot, toolName);
  if (verdict === 'allow') {
    return { kind: 'allow', body: { behavior: 'allow' } };
  }
  if (verdict === 'deny') {
    return {
      kind: 'deny',
      body: { behavior: 'deny', message: DENY_MESSAGE },
      // stripBidi the tool name like the card path (renderPermissionCard /
      // permissionButtons): a raw name with bidi control characters could
      // display-spoof the notice text. Line breaks (including NEL and the
      // Unicode line/paragraph separators) are collapsed too, so the one-line
      // notice can't be split into what reads as a second message.
      notice: `⛔ blocked \`${stripBidi(toolName).replace(NOTICE_LINE_BREAKS, ' ')}\` by policy`,
    };
  }
  // 'ask' and 'default-gated' both mint a card. Fail-closed: an uncertain
  // snapshot can only ever land here (classifyPermission never returns 'allow'
  // when uncertain), so it prompts rather than silently allowing.
  return { kind: 'card' };
}

// The full POST /permission-request decision sequence, extracted so the ordering
// the route depends on is unit-testable and can't silently drift. Mirrors the
// handler in index.js exactly: an "Always allow (session)" grant is a silent
// allow that short-circuits BEFORE the classifier; otherwise the classifier
// decides (allow-silent / deny-visible / card). Returns WHAT to do — the handler
// still owns the HTTP write, the deny room notice, and the card mint. The
// grant-allow carries source:'grant' so callers/tests can tell it apart from a
// classifier allow.
export function resolvePermissionRequest({ permAllowedTools, snapshot, toolName }) {
  if (permAllowedTools && permAllowedTools.has(toolName)) {
    return { kind: 'allow', body: { behavior: 'allow' }, source: 'grant' };
  }
  return decidePermissionOutcome(snapshot, toolName);
}

// Map the bridge's POST /permission-request JSON response to the ask-user
// permission_request tool's immediate action. Kept here (not inline in
// ask-user.js) so the branches are unit-testable — ask-user.js registers its MCP
// server on import and can't be imported directly. Three actions:
//   allow → the bridge decided allow (a grant or a classifier allow), no card.
//   deny  → the bridge decided deny (a classifier policy deny), no card. Fail
//           CLOSED: a malformed response or a missing request id also denies.
//   poll  → the bridge minted a card; poll requestId until it is answered.
export function classifyPermissionPostResponse(data) {
  if (!data || typeof data !== 'object') {
    return { action: 'deny', message: 'Matron bridge returned an invalid permission response.' };
  }
  if (data.behavior === 'allow') return { action: 'allow' };
  if (data.behavior === 'deny') return { action: 'deny', message: data.message || DENY_MESSAGE };
  const { requestId } = data;
  if (typeof requestId !== 'string' || requestId === '') {
    return { action: 'deny', message: 'Matron bridge returned an invalid permission request id.' };
  }
  return { action: 'poll', requestId };
}

// --- Session-scoped "Always allow" grant helpers (!permissions command) ---
//
// The grant tier is `session.permAllowedTools` — an in-memory Set of EXACT tool
// names written by the card's "Always allow (session)" tap. It is cleared on
// restart (nothing durable, no journal parking), so these operate on the live
// Set only. Names are exact (`mcp__server__tool`), never wildcards.
export function listSessionGrants(permAllowedTools) {
  if (!permAllowedTools) return [];
  return [...permAllowedTools].sort();
}

// Revoke one grant by exact name. Returns true if a grant was removed, false if
// the name wasn't granted (so the caller can report "not currently granted").
export function revokeSessionGrant(permAllowedTools, toolName) {
  if (!permAllowedTools || typeof toolName !== 'string') return false;
  return permAllowedTools.delete(toolName);
}

// MCP servers the bridge itself serves. They are allow-listed in the inline
// settings and never gated (gating the permission_request tool would deadlock).
const INFRA_MCP_SERVERS = ['ask-user', 'show-file'];
// The inline-settings allow rule for them (print and interactive spawns).
export const INFRA_MCP_ALLOW = Object.freeze(INFRA_MCP_SERVERS.map(s => `mcp__${s}`));

// True for an MCP tool call the bridge's gate hook should decide.
export function isGatedMcpTool(toolName) {
  if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) return false;
  const server = toolName.slice('mcp__'.length).split('__')[0];
  return server !== '' && !INFRA_MCP_SERVERS.includes(server);
}

// PreToolUse hook timeout (seconds) and the hook's own fetch deadline (ms). The
// fetch gives up well before the hook timeout so the hook can still print its
// fail-closed "ask" (a timed-out hook would not block the call at all).
export const PERMISSION_GATE_HOOK_TIMEOUT_S = 30;
export const PERMISSION_GATE_FETCH_TIMEOUT_MS = 10_000;

// Hook entries come from lib/hook-command.js: the `.sh` scripts as shell-form
// commands on POSIX, the `.mjs` ports in exec form (node.exe + args, no
// shell) on Windows.

// The inline `--settings` the bridge passes to every print-mode spawn. Additive:
// it contributes the infra MCP allow rule and the bridge's own hooks, and the CLI
// merges those with whatever the on-disk settings define. A gated session also
// gets the permission gate: a PreToolUse hook on `mcp__.*` that asks the bridge
// (POST /permission-check) and answers allow / deny / ask.
//
// The gate's authority is pinned at spawn: the bridge port and room id are baked
// into the hook command, not read from the environment, because a settings
// `env` block reaches hooks and must not be able to redirect the decision. And
// `disableAllHooks: false` is set explicitly for gated sessions: the inline
// --settings layer outranks the user, project and local settings files, so an
// on-disk `disableAllHooks: true` cannot switch the gate off (the real-CLI test
// in test/permission-gate.test.js checks that precedence).
//
// The cost: a user who set `disableAllHooks: true` to silence their own hooks
// gets them back in gated sessions, because the CLI has no per-source switch.
// That is accepted. The gate is the bridge's authorisation boundary for MCP
// calls, and a project settings file is written by whoever controls the
// checkout, so letting it turn the gate off would hand that boundary to the
// repository. Hooks a user does not want can be removed from their settings
// instead. Bypass sessions gate nothing and leave the key alone.
export function buildPrintSessionSettings({ bypass, hooksDir, apiPort, roomId, foreignFlag = null, apiHeaderFile = '', connectors = null, platform = process.platform, execPath = process.execPath }) {
  const hook = (name, extra = {}) => hookEntry({ hooksDir, name, platform, execPath, ...extra });
  const preToolUse = [{
    matcher: 'Bash',
    hooks: [hook('matron-bash-tee')],
  }];
  // The foreign-turn gate (lib/foreign-turn.js): every tool, every session,
  // bypass included. A no-op until the bridge flags a turn as started by
  // another person; then it asks the bridge and fails closed.
  if (foreignFlag) preToolUse.unshift(foreignGateEntry({ hooksDir, apiPort, roomId, foreignFlag, apiHeaderFile, platform, execPath }));
  // Claude.ai connector sessions: the allow-list gate (lib/claudeai-connectors.js),
  // right after the foreign-turn gate, in bypass too.
  if (connectors) preToolUse.splice(foreignFlag ? 1 : 0, 0, connectorGateEntry({ hooksDir, ...connectors, platform, execPath }));
  if (!bypass) preToolUse.push(permissionGateEntry({ hooksDir, apiPort, roomId, apiHeaderFile, platform, execPath }));
  return {
    // The gate is an authorisation boundary in every session once the
    // foreign-turn hook is in, bypass included: an on-disk
    // `disableAllHooks: true` must not switch it off.
    ...(bypass && !foreignFlag && !connectors ? {} : { disableAllHooks: false }),
    permissions: { allow: [...INFRA_MCP_ALLOW] },
    ...(connectors?.deniedMcpServers?.length ? { deniedMcpServers: connectors.deniedMcpServers } : {}),
    hooks: {
      PreCompact: [{
        hooks: [hook('compact-notify', { timeout: 5 })],
      }],
      PreToolUse: preToolUse,
      // The user's on-demand memories that bear on each message
      // (lib/memory-recall-hook.js). Needs a room to answer for.
      ...(roomId ? { UserPromptSubmit: [memoryRecallEntry({ hooksDir, apiPort, roomId, apiHeaderFile, platform, execPath })] } : {}),
    },
  };
}

// The PreToolUse entry for hooks/permission-gate.mjs: every MCP call of a
// gated session (print or interactive), with the bridge port and room baked in.
// In print mode an `ask` goes to the permission_request tool's card; in
// interactive mode it goes to the PermissionRequest hook below, which mints
// the same card.
export function permissionGateEntry({ hooksDir, apiPort, roomId, apiHeaderFile = '', platform = process.platform, execPath = process.execPath }) {
  return {
    matcher: 'mcp__.*',
    hooks: [nodeHookEntry({
      hooksDir,
      name: 'permission-gate',
      args: ['--port', String(apiPort), '--room', String(roomId), ...(apiHeaderFile ? ['--auth', String(apiHeaderFile)] : [])],
      timeout: PERMISSION_GATE_HOOK_TIMEOUT_S,
      platform,
      execPath,
    })],
  };
}

// The PermissionRequest entry for hooks/permission-request.mjs: an interactive
// session in auto mode, on every tool, with the bridge port, room, token file
// and card timeout baked into the command (never env). Claude waits for the
// hook while the card is open, so its timeout outlasts the card's.
export function permissionRequestHookTimeoutS(timeoutMs) {
  return Math.ceil(timeoutMs / 1000) + 60;
}
export function permissionRequestEntry({ hooksDir, apiPort, roomId, apiHeaderFile = '', timeoutMs, platform = process.platform, execPath = process.execPath }) {
  return {
    matcher: '.*',
    hooks: [nodeHookEntry({
      hooksDir,
      name: 'permission-request',
      args: [
        '--port', String(apiPort), '--room', String(roomId),
        ...(apiHeaderFile ? ['--auth', String(apiHeaderFile)] : []),
        '--timeout-ms', String(timeoutMs),
      ],
      timeout: permissionRequestHookTimeoutS(timeoutMs),
      platform,
      execPath,
    })],
  };
}

const chosenArgs = (chosen) => {
  if (chosen === true) return ['--chosen'];
  return Array.isArray(chosen) && chosen.length ? [`--chosen-services=${chosen.join(',')}`] : [];
};

// The PreToolUse entry for hooks/connector-gate.mjs: every MCP call, with the
// connector allow-list baked into the command (see lib/claudeai-connectors.js).
// `settingsFile` (lib/integration-settings.js) can only take away from
// `gatePolicy`; without it the hook refuses every connector call.
export function connectorGateEntry({ hooksDir, gatePolicy, settingsFile = '', chosen = false, platform = process.platform, execPath = process.execPath }) {
  return {
    matcher: 'mcp__.*',
    // `onFailure: 'block'`: without it Claude Code lets the call through when
    // the hook times out, is killed or exits with anything but 2 (a missing
    // hook file exits 1).
    hooks: [{
      ...nodeHookEntry({
        hooksDir, name: 'connector-gate', platform, execPath, timeout: 10,
        args: ['--policy', encodeGatePolicy(gatePolicy), '--settings', settingsFile, ...chosenArgs(chosen)],
      }),
      onFailure: 'block',
    }],
  };
}

// The PreToolUse entry for hooks/foreign-gate.*: matcher on every tool.
// Port, room, flag path and token file are baked into the command (never env).
export const FOREIGN_GATE_HOOK_TIMEOUT_S = 30;
export function foreignGateEntry({ hooksDir, apiPort, roomId, foreignFlag, apiHeaderFile = '', platform = process.platform, execPath = process.execPath }) {
  return {
    matcher: '.*',
    hooks: [hookEntry({
      hooksDir, name: 'foreign-gate', platform, execPath, timeout: FOREIGN_GATE_HOOK_TIMEOUT_S,
      args: ['--port', String(apiPort), '--room', String(roomId), '--flag', String(foreignFlag), ...(apiHeaderFile ? ['--auth', String(apiHeaderFile)] : [])],
    })],
  };
}

// The POST /permission-check decision (what the gate hook asks). Same sequence
// as resolvePermissionRequest, but it never mints a card: a call that needs the
// user comes back as `ask`, which makes the CLI route it to the
// permission_request tool, which mints the card through POST /permission-request.
export function resolvePermissionCheck({ permAllowedTools, snapshot, toolName }) {
  const outcome = resolvePermissionRequest({ permAllowedTools, snapshot, toolName });
  if (outcome.kind === 'allow') return { body: { decision: 'allow' } };
  if (outcome.kind === 'deny') {
    return { body: { decision: 'deny', message: outcome.body.message }, notice: outcome.notice };
  }
  return { body: { decision: 'ask' } };
}

// Map the bridge's /permission-check response (or the lack of one) to the
// PreToolUse hook output. Fail CLOSED: anything but a well-formed allow or deny
// is `ask`, so an unreachable or confused bridge never lets a call through
// silently (the permission_request tool then denies if the bridge is still down).
export function permissionGateHookOutput(data) {
  const out = (permissionDecision, permissionDecisionReason) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  });
  if (data && data.decision === 'allow') return out('allow', 'Allowed by the Matron bridge permission policy.');
  if (data && data.decision === 'deny') {
    return out('deny', typeof data.message === 'string' && data.message ? data.message : DENY_MESSAGE);
  }
  if (data && data.decision === 'ask') return out('ask', 'Needs approval in Matron.');
  return out('ask', 'The Matron bridge permission check was unavailable, so this call needs approval.');
}
