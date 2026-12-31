// Work in flight keeps a session — and its box — up.
//
// The bridge's idle reaper kills a claude process after SESSION_IDLE_TIMEOUT_MS
// (an hour) without assistant text or user input. That clock knows nothing
// about a turn still running or a background job the agent started: a
// colleague's hour-plus `rake test`, launched from a chat session, was cut
// off at the 60-minute mark — in interactive mode the PTY
// hang-up took the test run with it, the load fell, and the host's
// vm-idle-stop wound the box down 90 minutes later. The host probe's own
// signals (logins, ssh, a `claude` process, load ≥ 0.5, a hold_awake
// reminder) are all either gone or unreliable at that point.
//
// Work-in-flight signals:
//   - the session is mid-turn (`session.busy`);
//   - input is queued for delivery (`queuedInput`, restart checks only);
//   - the claude process has a live descendant that is not one of the
//     servers claude spawns for itself (MCP servers, the headless browser
//     stack) — a shell running a tool call, a background Bash task, and
//     whatever they spawned.
// A running subagent also counts as work in flight, and so does a Codex run
// the agent started detached: it is nobody's descendant, but it dies with the
// bridge's service all the same (`codexRuns`, from lib/codex-open-runs.js,
// which has caps of its own).
// Restart callers can also opt in to holding while awaiting a person's answer
// or while input is queued for delivery.
// While any reaper signal holds, it skips the session and index.js leases the
// guest-side keep-awake marker (the same ~/.matron-bridge-keepawake.json the
// hold_awake reminders use, read by the host's vm-idle-stop probe) so the box
// stays up even if the job's load dips below the probe's threshold — a test
// suite waiting on a lock, say. Holds are bounded by WORK_HOLD_MAX_MS from the
// session's last activity so a wedged job cannot pin a session or a box for
// good; the lease is short and re-issued every tick so a crashed bridge
// cannot either.
//
// Pure: the process table, the clock and the session fields are injected.

export const WORK_HOLD_MAX_MS = 8 * 3600 * 1000;
// Re-issued every reaper tick (SESSION_IDLE_CHECK_MS, 5 min); three ticks of
// slack so one slow tick does not let the host's 10-minute probe see a lapse.
export const WORK_HOLD_LEASE_MS = 15 * 60 * 1000;

// What claude spawns for ITSELF, present for the whole session and never
// evidence of work: the MCP servers in the config it was started with — the
// bridge's own (ask-user, show-file, chrome-devtools behind
// hooks/xvfb-wrap.sh), any mcp-config.local.json extra — and whatever those
// start (the Xvfb + Chrome stack under the browser server). Anything else
// under the claude process is a tool call or a background task, which is
// exactly the work this exists to keep alive.
//
// A server is known by its own identity, not by name patterns (Bugbot on
// #289: a chrome/xvfb denylist matched a tool call running a browser test
// suite, and missed every server that was not a stock one). Its signature
// is the distinctive tokens of `command` + `args` — flags and generic
// launchers dropped — and a process is that server when its argv carries
// every one of them as a whole token. That survives the ways a server's
// argv differs from its config: `npx -y pkg` runs as `npm exec pkg`, a
// shebang script shows its interpreter first, uvx/pipx exec into the tool's
// own binary (matched by basename).
const LAUNCHERS = new Set([
  'node', 'nodejs', 'npx', 'npm', 'bun', 'bunx', 'deno', 'uvx', 'uv', 'pipx',
  'python', 'python3', 'sh', 'bash', 'zsh', 'env', 'exec', 'run',
  // Windows spellings (argv carries the extension there).
  'node.exe', 'npx.cmd', 'npm.cmd', 'bun.exe', 'deno.exe', 'uvx.exe', 'uv.exe',
  'python.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'bash.exe',
]);

// Windows argv carries backslash paths (C:\\…\\node.exe); strip either separator.
const basename = (tok) => tok.slice(Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\')) + 1);

function serverSignature(server) {
  if (!server || typeof server.command !== 'string') return null;
  const args = Array.isArray(server.args) ? server.args : [];
  const anchors = [server.command, ...args]
    .filter((t) => typeof t === 'string' && t && !t.startsWith('-') && !LAUNCHERS.has(basename(t)));
  return anchors.length ? anchors : null;
}

// [{command, args}] or {name: {command, args}} -> [[anchor, …], …], one per
// stdio server with something distinctive to match on; url-only servers have
// no process.
export function mcpServerSignatures(servers) {
  const list = Array.isArray(servers) ? servers : Object.values(servers || {});
  const out = [];
  const seen = new Set();
  for (const server of list) {
    const sig = serverSignature(server);
    if (!sig || seen.has(sig.join('\0'))) continue;
    seen.add(sig.join('\0'));
    out.push(sig);
  }
  return out;
}

// A path anchor must appear in full (a stray `node server.js` is not the
// configured /abs/circleci-mcp/server.js); a bare one may also be the
// basename of a path token (uvx exec'd into /cache/…/bin/some-mcp).
function hasAnchor(tokens, anchor) {
  if (anchor.includes('/') || anchor.includes('\\')) return tokens.includes(anchor);
  return tokens.some((t) => t === anchor || basename(t) === anchor);
}

export function isMcpServerProcess(args, signatures) {
  if (typeof args !== 'string' || !args || !Array.isArray(signatures) || !signatures.length) return false;
  const tokens = args.split(/\s+/).filter(Boolean);
  return signatures.some((sig) => sig.every((anchor) => hasAnchor(tokens, anchor)));
}

// A server can rename itself once it is running: chrome-devtools-mcp sets
// `process.title`, and the process table then shows `chrome-devtools-mcp`
// with no arguments where the configured script path used to be. Under the
// framebuffer wrapper that is hidden (the wrapper matches and its subtree is
// skipped), but where the bridge unwraps it (macOS, Windows) the renamed
// server is claude's own child, matched nothing, and held every restart.
// Such a process is known by the one thing left: a bare title equal to a
// configured server script's name, extension dropped. Only a script anchor
// lends its name (a directory or package argument proves nothing), and
// liveWorkChildren asks this of claude's direct children only, since a tool
// call always sits under a shell.
const SCRIPT_EXT = /\.(?:[cm]?[jt]s|py|sh)$/i;
export function isRenamedMcpServerProcess(args, signatures) {
  if (typeof args !== 'string' || !Array.isArray(signatures) || !signatures.length) return false;
  const title = args.trim();
  if (!title || /\s/.test(title)) return false;
  return signatures.some((sig) => sig.some((anchor) => {
    const name = basename(anchor);
    return SCRIPT_EXT.test(name) && name.replace(SCRIPT_EXT, '') === title;
  }));
}

// `ps -axo pid=,ppid=,args=` (Linux and macOS alike) -> [{pid, ppid, args}].
export function parseProcessTable(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  // CRLF-tolerant: the Windows table comes from PowerShell (`.` does not
  // match \r, so a stray CR would drop every line that carries one).
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    out.push({ pid: parseInt(m[1], 10), ppid: parseInt(m[2], 10), args: m[3].trim() });
  }
  return out;
}

// Windows gives every console program a console host of its own: a
// `conhost.exe 0x4` (or `0xffffffff -ForceV1`) child that lives as long as its parent. The claude
// process has one for its whole life, so counting it would hold every
// Windows session as busy. A conhost started on purpose (`conhost.exe
// --headless …`) has other arguments and still counts.
// The executable is matched on its own (a quoted path, or an unquoted one
// with no spaces), so `cmd.exe /k echo …\conhost.exe 0x4` is not a host.
const CONSOLE_HOST = /^(?:"(?:\\\?\?\\)?(?:[^"]*\\)?conhost\.exe"|(?:\\\?\?\\)?(?:[^\s"]*\\)?conhost\.exe)\s+0x[0-9a-f]+(?:\s+-ForceV1)?\s*$/i;
export function isConsoleHostProcess(args) {
  return typeof args === 'string' && CONSOLE_HOST.test(args.trim());
}

// codex app-server starts one `codex-code-mode-host` at a thread's first tool
// call and keeps it for the rest of the session, idle between calls. Counting
// it held every codex session that had run a tool as busy, up to the age cap,
// and left a "background work stopped" card after a restart. Matched on the
// executable and codex's own launch arguments, so a job that only names it,
// or runs under its name, still counts.
const CODEX_TOOL_HOST = /^(?:"(?:[^"]*[\\/])?codex-code-mode-host(?:\.exe)?"|(?:[^\s"]*[\\/])?codex-code-mode-host(?:\.exe)?)\s+--listen\s+grpc\+stdio:\/\/\s*$/i;
export function isCodexToolHostProcess(args) {
  return typeof args === 'string' && CODEX_TOOL_HOST.test(args.trim());
}

// Every descendant of `pid` (children, grandchildren, …) that counts as work:
// all of them but the configured MCP servers (`signatures`, from
// mcpServerSignatures) and their subtrees — the browser under the
// chrome-devtools server is not work either — nor a direct child that is one
// of them renamed (isRenamedMcpServerProcess), and no Windows console host
// (isConsoleHostProcess) or codex tool host (isCodexToolHostProcess), though
// what runs under one still counts. With no signatures everything else is
// work: an unknown config never hides a job.
export function liveWorkChildren(pid, table, signatures = []) {
  if (!Number.isInteger(pid) || !Array.isArray(table) || !table.length) return [];
  const byParent = new Map();
  for (const p of table) {
    if (!p || !Number.isInteger(p.pid) || !Number.isInteger(p.ppid)) continue;
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid).push(p);
  }
  const work = [];
  const seen = new Set();
  const stack = [pid];
  while (stack.length) {
    const parent = stack.pop();
    for (const child of byParent.get(parent) || []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (isMcpServerProcess(child.args, signatures)) continue;
      if (parent === pid && isRenamedMcpServerProcess(child.args, signatures)) continue;
      // Neither host is work, but anything below one still is.
      if (isConsoleHostProcess(child.args) || isCodexToolHostProcess(child.args)) { stack.push(child.pid); continue; }
      work.push({ pid: child.pid, args: child.args });
      stack.push(child.pid);
    }
  }
  return work;
}

// The reaper's decision for one session: {reason} to keep it, or null to let
// the idle clock rule. `idleSince` is the session's last activity stamp.
export function workHold({ busy = false, awaitingAnswer = false, queuedInput = false, children = [], subagentCount = 0, codexRuns = 0, idleSince = 0, now = Date.now() } = {}) {
  // Open Codex runs come already capped, each from its own start and last
  // output, so a chat's idle time does not end their hold: a chain of runs can
  // outlast the turn that started it by hours.
  const codex = codexRuns > 0 ? { reason: `${codexRuns} Codex run${codexRuns === 1 ? '' : 's'} still open` } : null;
  if (now - idleSince >= WORK_HOLD_MAX_MS) return codex;
  if (busy) return { reason: 'turn in progress' };
  if (queuedInput) return { reason: 'input queued for delivery' };
  const running = Number.isInteger(subagentCount) ? subagentCount : 0;
  if (running > 0) return { reason: `${running} subagent${running === 1 ? '' : 's'} still running` };
  if (codex) return codex;
  const live = Array.isArray(children) ? children : [];
  if (live.length) {
    const first = String(live[0].args || '').slice(0, 160);
    return { reason: `${live.length} child process${live.length === 1 ? '' : 'es'} still running (${first})` };
  }
  // Last, so this reason means nothing else is running: a restart loses no
  // work, only the prompt on screen.
  return awaitingAnswer ? { reason: 'waiting for an answer' } : null;
}

// The marker's `until`: whichever of the hold_awake reminders and the work
// lease ends later, or null when neither is in force (the file is removed).
export function keepAwakeUntil({ timerUntil = null, workUntil = 0 } = {}) {
  const t = Number.isFinite(timerUntil) ? timerUntil : 0;
  const w = Number.isFinite(workUntil) ? workUntil : 0;
  const until = Math.max(t, w);
  return until > 0 ? until : null;
}

// Room file transfers in flight (lib/transfer-sender.js uploads,
// lib/transfer-receiver.js downloads) run in the bridge itself, not under
// any session, so they lease the same marker on their own: `update(count)`
// with the number active on both sides -> the lease's end (epoch ms), or 0
// when nothing is active. A burst of activity is held for at most
// WORK_HOLD_MAX_MS, like a session's work, so a transfer that never settles
// cannot pin the box; the clock starts again once activity has dropped to 0.
export function createTransferHold({ now = Date.now, maxMs = WORK_HOLD_MAX_MS, leaseMs = WORK_HOLD_LEASE_MS } = {}) {
  let since = null;
  return {
    update(count) {
      const t = now();
      if (!(typeof count === 'number' && count > 0)) { since = null; return 0; }
      if (since === null) since = t;
      return t - since >= maxMs ? 0 : t + leaseMs;
    },
  };
}
