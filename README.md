# matron-bridge

**matron-bridge** runs beside the Claude Code and Codex CLIs on your dev box, spawns and manages agent sessions, and publishes them to a [matron-journal](https://github.com/Matronhq/matron-journal) server. The Matron apps — [Apple](https://github.com/Matronhq/matron-apple) (iPhone + Mac), [Android](https://github.com/Matronhq/matron-android), [desktop](https://github.com/Matronhq/matron-desktop), and [web](https://github.com/Matronhq/matron-web) — chat with those sessions from anywhere, with live streaming and a return path for user input. See [matron.chat](https://matron.chat) for the overview.

Claude uses `--print` structured JSON streaming. Codex uses a persistent `codex app-server` connection with native streaming, approval cards, and question buttons. Set `MATRON_CODEX_TRANSPORT=exec` to use the legacy one-process-per-turn backend.

Use `/switch codex` or `/switch claude` inside an idle session to hand the same bridge conversation to the other agent. The bridge keeps separate native session IDs for Claude and Codex, resumes each one when you switch back, and prepends only the transcript messages that agent has not seen to your next real prompt. The Matron conversation ID stays stable, as do the shared working directory, files, and Git state. Provider-private reasoning and tool state are not transferable.

Codex defaults to YOLO mode in Matron: `danger-full-access` with `approval_policy="never"`, disabling sandbox restrictions and approval prompts. Set `CODEX_SANDBOX_MODE=workspace-write` or `read-only` to enable sandboxing and native on-request approval cards. Matron Plan mode always stays read-only with escalations denied. The legacy exec backend cannot answer approvals.

For the full operator reference, see [Using the Codex backend](docs/codex.md).

## License

This project is licensed under AGPLv3. For alternative licensing, contact [licensing@matron.chat](mailto:licensing@matron.chat).

## Requirements

- Node.js 22+
- Claude Code CLI and/or Codex CLI installed and authenticated
- A [matron-journal](https://github.com/Matronhq/matron-journal) server, plus the Matron app signed in to it (to pair the bridge by QR code) or an agent token minted on the journal server with `matron-admin agent add <user> <device-name>`

**Linux and macOS:** the session hooks are shell scripts that need `jq` and `curl` on the `PATH` (`apt-get install jq curl`, `brew install jq`). Without `jq`, interactive sessions never report the end of a turn.

**Linux (Ubuntu/Debian):** `apt-get install nodejs npm` (or use nvm), and `apt-get install ffmpeg` for the key frames of videos sent in chat. Voice notes are transcribed by the journal, so whisper is optional: `setup/install-whisper.sh` installs it (and ffmpeg) as a local fallback.

**macOS:** [Homebrew](https://brew.sh), Xcode Command Line Tools (`xcode-select --install`), and `brew install node@22`, plus `brew install ffmpeg` for the key frames of videos sent in chat. Voice notes are transcribed by the journal, so whisper is optional: `setup/install-whisper.sh` runs `brew install whisper-cpp ffmpeg` for a local fallback.

**Windows (10 1809+ / Server 2019+):** [Node.js 22+](https://nodejs.org) (`winget install OpenJS.NodeJS.LTS`), [Git for Windows](https://git-scm.com/downloads/win) (`winget install Git.Git` — Git Bash is what gives Claude Code its Bash tool; without it sessions get the PowerShell tool and live Bash output is off), and Claude Code via the native installer (`irm https://claude.ai/install.ps1 | iex`), logged in (`claude`) as the user who will run the bridge. If Claude Code cannot find Git Bash, set `CLAUDE_CODE_GIT_BASH_PATH` in `%USERPROFILE%\.claude\settings.json` (see the [Claude Code setup docs](https://code.claude.com/docs/en/setup#set-up-on-windows)). Not available on Windows: the Codex backend and the local whisper fallback (voice notes are still transcribed by the journal).

For public file and secret viewer links on macOS, install `cloudflared` if you want to publish the local viewer through Cloudflare Tunnel:

```bash
brew install cloudflared
```

## Setup

```bash
npm install
npm run setup   # guided: asks for your journal URL, pairs with the Matron app (or takes a pasted token), tests the connection, writes .env
npm start
```

To get the agent token, the wizard shows a pairing code as a QR code in the terminal. In the
Matron app, open **Settings -> Devices -> Add Agent -> Scan QR** (or type the code) and name
the agent; the bridge picks up the token by itself, so nobody copies it around. If you'd
rather mint the token on the journal server (`matron-admin agent add <user> <device-name>`),
choose the paste option instead.

To pair (or re-pair) without going through the rest of the wizard, for example after the
agent was revoked in the app:

```bash
npm run pair                          # uses JOURNAL_WS_URL from .env
npm run pair -- --server https://journal.example.com
npm run pair -- --force               # replace a token that still works (pairs a NEW agent)
```

`npm run pair` refuses to replace a token that still connects unless you pass `--force`.
Remote journals must use https/wss: the token comes back in the pairing response.

The wizard and `npm run pair` store the agent token in a gitignored `.journal-token` file (mode 600),
generates `HMAC_SECRET`, and leaves every other setting on its documented default.
Re-run it any time to change answers; the previous `.env` is backed up to `.env.bak`.

Prefer to configure by hand (or provisioning non-interactively)?

```bash
cp .env.example .env
# Edit .env — set JOURNAL_WS_URL + JOURNAL_TOKEN_FILE (or JOURNAL_TOKEN), and HMAC_SECRET (openssl rand -hex 32) for file/secret links
```

### Enable Codex

Install and authenticate the Codex CLI as the same OS user that runs the bridge:

```bash
npm install -g @openai/codex
codex login
codex login status
codex exec --json "Reply with exactly: Codex is ready"
```

The last command verifies the same non-interactive interface used by the bridge. For a headless machine, use `codex login --device-auth`; API-key login is also supported by the CLI. Do not copy `~/.codex/auth.json` into this repository or put credentials in chat.

To make Codex the default, set these values in `.env`:

```dotenv
MATRON_DEFAULT_AGENT=codex
CODEX_SANDBOX_MODE=workspace-write
# Optional; the repository's BRIDGE_CODEX.md is used when empty
BRIDGE_CODEX_MD_PATH=
```

You can keep Claude Code as the default and select Codex per conversation instead:

```text
/start --codex ~/Dev/my-project
/agent
/model default
```

After changing `.env`, restart the bridge or re-run the service installer as described below. See [Using the Codex backend](docs/codex.md) for sandbox guidance, `/switch` behavior, provider-specific commands, files/media, and troubleshooting.

### Run as a managed service

Use the OS-detecting installer:

```bash
setup/install.sh                # installs npm deps, seeds .env

# Linux (systemd):
sudo setup/service.sh

# macOS (LaunchAgent — runs while you're logged in). Do NOT use sudo:
setup/service.sh
# or, system-wide LaunchDaemon (runs at boot, requires sudo):
sudo SCOPE=system setup/service.sh
```

On macOS, the default user-scope install must run as your own user. Under
`sudo` it fails with `Bootstrap failed: 125: Domain does not support specified
action` and can leave root-owned files behind. If that happened, clean up with:

```bash
sudo rm -f ~/Library/LaunchAgents/chat.matron.matron-bridge*.plist
sudo chown "$USER":staff ~/Library/LaunchAgents
```

After editing `.env`, re-run `setup/service.sh` (on macOS, launchd has no
`EnvironmentFile` equivalent — values are inlined into the plist at install
time).

On macOS the service is installed with `ProcessType` `Interactive`. Without it,
macOS fires the timers of every session and command late (a 30 ms sleep takes
about 170 ms). An older install picks this up when `setup/service.sh` is re-run.

### Firewall-friendly process names on macOS

Per-app firewalls on macOS identify a program by its executable file and its
code signature. Every Node script runs through the same `node` binary, so the
bridge would otherwise be indistinguishable from any other Node program
(npm, a dev server, a test runner), and a wrapper script, symlink or
`process.title` does not change that.

So on macOS the bridge's starters (`setup/service.sh`, `start-bridge.sh`,
`restart.sh`) go through `bin/run-named-node`, which keeps a copy of your
node binary under a Matron name in `~/.matron/bin` and runs the script with
it. The copy keeps node's own code signature (`codesign -v` passes), and the
firewall shows:

| Process | Name |
|---|---|
| The bridge (`index.js`) | `matron-bridge` |
| The file viewer (`viewer/start.js`) | `matron-viewer` |

The `ask-user` and `show-file` MCP servers the bridge starts for each
session run with the bridge's copy too, so they appear as `matron-bridge`.

- After a node upgrade the copy is refreshed on the next start (it is
  replaced whenever node's size or modification time differs), and the
  firewall may ask about it once more.
- To opt out, set `MATRON_NAMED_NODE=0` in the environment the starter runs
  in (for the launchd service, add it to `.env` and re-run
  `setup/service.sh`). The script then runs with node itself.
- `MATRON_NAMED_NODE_DIR` moves the copies elsewhere; `NODE_BIN` picks the
  node binary (the service installer records the one it found).
- If the copy cannot be written, the launcher prints one warning and runs
  node itself, so the bridge still starts.

Existing installs switch over when `setup/service.sh` is re-run. On Linux the
launcher just runs node; the Windows starters do not use it.

### Windows

From PowerShell (not elevated), as the user who will run the bridge:

```powershell
setup\install.ps1       # checks node/git/claude, npm install, runs the wizard (or seeds .env)
setup\service.ps1       # registers two Scheduled Tasks at logon and starts them
```

The tasks (`\Matron\matron-bridge` and `\Matron\matron-bridge-viewer`) run in
your **desktop session**, so a Claude session on that box can drive GUI
applications; the flip side is that the bridge only runs while you are logged
on. For an unattended machine, configure auto-logon. The tasks start
PowerShell through `conhost.exe --headless`, so no console window opens, even
where Windows Terminal is the default terminal; an install registered before
this change picks it up when `setup\service.ps1` is run again. After editing `.env`, run
`.\restart.ps1` for the bridge. It does not restart the viewer task, so restart
that too:

```powershell
Stop-ScheduledTask -TaskPath '\Matron\' -TaskName matron-bridge-viewer
Start-ScheduledTask -TaskPath '\Matron\' -TaskName matron-bridge-viewer
```

Print mode (the default) is the supported session mode on Windows.
`/mode interactive` (interactive TUI mode) runs through ConPTY, which
re-renders Claude Code's terminal output, and is best effort: if prompts are
not detected, switch back with `/mode print`.

## Publishing the viewer

The service installer starts two units on Linux, macOS and Windows: the bridge and the local file viewer. The viewer listens on `127.0.0.1:$MATRON_VIEWER_PORT` and powers file links, secure secret requests, and one-time sensitive-data links.

To make those links usable from Matron clients, set `VIEWER_BASE_URL` to a public HTTPS URL that forwards to the local viewer (e.g. via a Cloudflare named tunnel or your own reverse proxy pointed at `127.0.0.1:$MATRON_VIEWER_PORT`). The bridge no longer ships its own Cloudflare tunnel helper — provisioning the tunnel/DNS is a dev-box-level concern, not something this repo manages.

### Rendered HTML pages

The `share_html_page` tool gives an agent a signed `/page` link that renders one self-contained HTML file from its working directory as a web page (reports, demo packs, mock-ups). These links last 7 days by default, up to 30, and can be opened many times. Each open re-runs the same file guards as `/view`: the file must be in the workdir, not a symlink, not sensitive-named, and at most 25 MB.

The viewer origin also serves the secret-request and sensitive-data pages, so pages are served with a `Content-Security-Policy: sandbox` header that has no `allow-same-origin`. The browser then runs the page in an opaque origin of its own. Its scripts cannot read from or post as the viewer origin, and it gets no cookies or storage. The policy also blocks network reads, form posts and framing by other sites, and `Referrer-Policy: no-referrer` keeps the link token out of the Referer of anything the page links to. To serve pages from a hostname of their own anyway, point a second public hostname at the same viewer and set `VIEWER_PAGE_BASE_URL`.

### Short links

The Matron iPhone and Mac apps answer a secret request in the app as well as in the browser. The bridge puts the form's own address, `<viewer>/secret?token=…`, on the request's tracker item (the item's text keeps the short link; when a long explanation would push that address past the journal's limit on item links, the apps' copy leaves the explanation out), and the `secret` label is reserved for those items: an agent cannot file or relabel an item as `secret`. If a login proxy such as Cloudflare Access sits in front of the viewer, the apps cannot sign in to it, so let the `/secret` path through without the login and keep every other path behind it. The form is still guarded by its signed, expiring, one-use token. The app opens that link with `Accept: application/json` and gets the label, whether the value is multi-line, and whether the request is still open. It then posts `{token, value}` as JSON back to that link (long or short). The checks are the same as the browser form's: the signed token, its expiry, the rate limit, and the bridge taking only the first answer. A second device gets `409` with `code: "answered"`. The value goes from the app to this box only, never through the journal.

Page, sensitive-data and secret-request links go out short, as `<viewer>/l/<code>`, instead of carrying the whole signed token. The code is 12 random letters and digits (about 71 bits) and stands for exactly one token: the bridge stores the pair in `~/.matron-bridge-short-links.json` (owner-only, pruned as codes expire; no code may outlive the longest link, 30 days, and a store found corrupt is set aside and deleted once that long has passed), and the viewer looks the code up and serves the same response the long link would, in place rather than by redirect, so the long token never reaches the address bar, the browser history or a Referer. A code expires with its token, a one-time sensitive link is still consumed once, and an unknown, expired or malformed code gets the same answer as an expired token. Long links keep working. File links in diff cards stay long. Set `MATRON_SHORT_LINKS=off` to hand out long links only. The bridge and the viewer must run as the same user, since the bridge rewrites the store owner-only on every save. If their home directories differ, give both the same `MATRON_SHORT_LINKS_FILE`.

### Live command output rides the journal protocol

Live Bash output streams to Matron clients over the authenticated
matron-journal WebSocket (`stream_append` frames — see the
[tool-output streaming design spec](https://github.com/Matronhq/matron-journal/blob/master/docs/superpowers/specs/2026-07-13-tool-output-streaming-design.md)
in the matron-journal repo). It no longer uses `VIEWER_BASE_URL` or the viewer's
`/live/ws` endpoint, and new `chat.matron.live_output` events carry no
`viewer_url`. The viewer service is still required for file links, secure
secret requests, and one-time sensitive-data links.

## Managing the service

**Linux (systemd):**

| Action | Command |
|---|---|
| Status | `systemctl status matron-bridge` |
| Restart | `sudo systemctl restart matron-bridge` |
| Logs | `journalctl -u matron-bridge -f` |
| Stop | `sudo systemctl stop matron-bridge` |

The installer also manages `matron-bridge-viewer` — substitute that unit name for viewer status and logs.

**macOS (launchd, user scope):**

| Action | Command |
|---|---|
| Status | `launchctl print gui/$UID/chat.matron.matron-bridge \| head -20` |
| Restart | `launchctl kickstart -k gui/$UID/chat.matron.matron-bridge` |
| Logs | `tail -f ~/Library/Logs/matron-bridge.log` |
| Stop | `launchctl kill TERM gui/$UID/chat.matron.matron-bridge` |
| Uninstall | `launchctl bootout gui/$UID/chat.matron.matron-bridge && rm ~/Library/LaunchAgents/chat.matron.matron-bridge.plist` |

For `SCOPE=system` setups, replace `gui/$UID` with `system` and `~/Library/LaunchAgents` with `/Library/LaunchDaemons`.

**Windows (Scheduled Tasks):**

| Action | Command |
|---|---|
| Status | `Get-ScheduledTask -TaskPath '\Matron\' \| Select TaskName, State` |
| Restart | `.\restart.ps1` (graceful: `POST /shutdown`, then the task is started again) |
| Deploy latest | `.\deploy.ps1` (`-DryRun` to preflight only) |
| Logs | `Get-Content -Wait "$env:LOCALAPPDATA\matron-bridge\logs\matron-bridge.log"` |
| Stop | `.\restart.ps1 -StopOnly` (graceful; disables the task until the next `.\restart.ps1`) |
| Uninstall | `setup\service.ps1 -Uninstall` |

A one-minute watchdog trigger relaunches the bridge whenever it is not
running (a no-op while it is), so a crash or a code-update exit is followed
by a fresh start within a minute. Task Scheduler never sees the bridge's exit
code, because `conhost.exe --headless` reports 0. A plain
`Stop-ScheduledTask` is therefore undone within a minute; use `-StopOnly`,
which disables the task.
`restart.ps1` run from inside a bridge session (a Claude tool call,
`deploy.ps1`) hands itself to a one-shot Scheduled Task a few seconds out,
because Task Scheduler would otherwise stop it along with the bridge.

**Import preflight:** `MATRON_BRIDGE_PREFLIGHT=module node index.js` loads
`index.js`'s whole static import graph (native bindings included) and exits 0
before it reads `.env` or starts anything. `deploy.sh`, `deploy.ps1` and the
self-restart check below all use it. Startup code added to `index.js` must stay
below that early exit.

**Config preflight:** `MATRON_BRIDGE_PREFLIGHT=gate node index.js` loads
`.env` from the working directory and validates the configuration the way
startup reads it (malformed `.env` lines, an invalid port, an unknown agent,
model, effort or permission mode, bad `MATRON_CODE_UPDATE_*` values, a
malformed `mcp-config.local.json`, a missing journal URL or token), then exits
0 or 1 without starting anything. The self-restart check runs it after the
import preflight, against the new checkout's current `.env`, when that
checkout's `index.js` has the `PREFLIGHT_PROTOCOL` line (older revisions skip
it). A move onto a tree whose `.env` no longer loads is refused like one
whose imports no longer resolve.

**Self-restart onto new code (every platform):** a deploy that finds a live
session (`deploy.sh --dry-run`, a fleet updater script) leaves the
new code on disk and the old process running. The bridge notices by itself:
it polls its checkout's HEAD reflog, lets a landed update settle for five
minutes (so `npm install` has finished), proves the tree boots with the same
preflight the deploy scripts run, and then exits for the supervisor to
relaunch it at the first poll where no session has work in flight: a turn
running, a background job (shell, monitor) still alive under the session's
agent process, a subagent running, or a session waiting for a person's answer.
An open Codex run also holds, even one started detached or whose chat has
since ended, until it is eight hours old or has written nothing for two hours.
The bridge only sees such runs when the [Codex live view](docs/codex.md#optional-live-view-for-codex-launched-by-a-claude-session)
is on (`MATRON_CODEX_VIZ=1`).
A running turn always holds the update. Input queued for delivery (queued
messages, the resume outbox, or waiting for input readiness) also holds the
restart. Background jobs, subagents, pending answers and queued input share the
idle reaper's eight-hour cap from the session's last activity, so a stuck
background job cannot defer updates forever. If the process table cannot be
read, running turns, subagents, open Codex runs, pending answers and queued
input still hold the update, with the same caps.
While waiting,
the bridge logs a warning every 30 minutes. A box that would rather force
the restart after a while sets
`MATRON_CODE_UPDATE_FORCE_AFTER_MS`; the interrupted chats then carry on by
themselves (`MATRON_CODE_UPDATE_AUTO_CARRY_ON=0` gives them the "Carry on"
card instead). `MATRON_RESTART_GATE_CMD` adds an advisory hook for the
quiet moment: a command (argv split on whitespace, no shell) run with a
5 s timeout at each poll once no session holds work. Exit 0 means restart,
exit 1 means hold, with the first line of stdout as the reason, which the
30-minute waiting warning repeats. Any other exit code, a spawn failure or a
timeout counts as safe (logged). A hold expires after the work-hold age cap
(eight hours) and the restart then goes ahead, logged, unless
`MATRON_RESTART_GATE_MAX_HOLD_MS=0` says it never lapses. With
`MATRON_RESTART_GATE_ON_ERROR=hold` the other-exit-code, spawn-failure and
timeout cases hold too, with the error as the reason, instead of counting as
safe. With either setting on, nothing but the gate ends a hold, so a hold
that goes on for 30 minutes (`MATRON_RESTART_GATE_NOTICE_AFTER_MS`, a gate
that keeps failing included) is reported once as a notice in the bridge's own
chat, along with how to get past it. A forced restart (`MATRON_CODE_UPDATE_FORCE_AFTER_MS`) never asks the
gate, and neither does `POST /restart` with `{"force": true}` (sessions with
work in flight still hold it). Unset, nothing changes. Sessions between turns resume with their history on their next turn,
as with any restart. The exit code is 75, non-zero on purpose: launchd only
relaunches after a non-zero exit.

The file viewer follows the same rule: it watches the same checkout and,
once new code has settled and the viewer module loads from it, exits with
75 for its own supervisor to relaunch it. It has no turns to wait for. This
keeps the viewer and the bridge on the same code, so a change to how the
viewer signs its calls to the bridge cannot leave secret forms and one-time
links failing until the machine reboots. `MATRON_CODE_UPDATE_RESTART=0` in
the viewer's environment turns it off.

### When the machine runs out of memory (Linux)

Sessions run whatever the agent starts: test runners, builds, browsers. When
those use up the machine's memory and swap, the kernel's out-of-memory killer
picks a victim by score, and desktop or user services with a raised score can
outrank every large process. The killer then takes a tiny helper that is
started again at once, nothing is freed, and the machine stays out of memory
for minutes: long enough for the stall watchdog below to see a bridge that
runs no JavaScript and kill it, with every session on the machine.

So the bridge raises the score of each agent process it starts
(`oom_score_adj` 500, inherited by everything the agent runs). The biggest
process in some session's tree, usually the runaway command, is killed first;
its memory comes back at once, the agent sees one failed command, and the
bridge and the other sessions carry on. `MATRON_SESSION_OOM_SCORE_ADJ` sets
another value from 1 to 1000; `0` leaves the processes as they are.

### When the bridge runs low on memory

A bridge whose heap grows to Node's limit does not crash cleanly: V8 spends
its time on garbage collection and the bridge stops logging and answering,
sometimes for an hour, before it aborts. Two checks keep that short:

- **Heap guard.** Every 30 s the bridge reads how much of its heap limit is
  in use. Over 75% for five minutes, it restarts at the first moment no
  session holds work (the same test as a restart onto new code). Over 90%
  for a minute, it restarts at once; interrupted chats may get a "Carry
  on" card. Either way it exits with 75 for the supervisor to relaunch it.
- **Stall watchdog.** A worker thread kills the bridge with SIGKILL when the
  main thread has run no JavaScript for two minutes, and the supervisor
  starts it again. A machine that slept does not trip it. Before the kill it
  logs a `[stall-watchdog]` line naming the functions on the stuck main
  thread's stack (names and file:line only), so the cause can be found.

The bridge logs a `[heap]` line every hour, and whenever usage crosses
another tenth of the limit. The line gives heap use, RSS and external memory,
sessions, the size of the sessions file, the Codex thread-list cache and the
journal send queue. To see what fills the heap, send the bridge `SIGUSR2`
(`kill -USR2 <pid>`, not on Windows). It writes a heap snapshot into
`~/.matron-bridge-heap/` (mode 0700, the newest two kept) and logs the path.
It refuses when the heap is already over 60% of its limit, because the
snapshot needs about as much memory again. A snapshot holds everything in
memory, tokens and conversation text included, so keep it on the box and
summarise it there:

```
node --max-old-space-size=4096 scripts/heap-snapshot-summary.mjs ~/.matron-bridge-heap/<file>.heapsnapshot
```

The summary lists total size and count by kind of object (constructor and
function names, never contents). Compare two snapshots taken hours apart to
see what grew.

### Asking for a bridge restart

A bridge restart can also be requested without any code change, for example
to pick up a new `.env`. It goes through the same watcher, so it waits for
the same holds, runs the same preflight, asks the same gate, warns every 30
minutes and exits 75. The dry run's `gate` field is the gate's latest reason
for holding a pending restart (null before it has been asked). A holder whose
chat is gone has `roomId: null`. `codexRuns` is the number of open Codex runs,
whether their chat is live or gone. `unreadable: true` means the bridge could
not read the process list or a folder of Codex records, so work may be missing
from `holders` and `codexRuns`. A GET that answers 409 has `codexRuns` and
`unreadable` too. With a restart gate configured, `{"force": true}` in the POST
body skips the gate for that request; sessions with work in flight still hold it.
The routes take the operator token only, even with `MATRON_BRIDGE_API_AUTH=off`
(a session token or the viewer key is refused), and answer 409 when the
watcher is not running:

```sh
H=${XDG_STATE_HOME:-$HOME/.local/state}/matron-bridge/api-operator.header
curl -s -H @"$H" http://127.0.0.1:9802/restart            # dry run: who holds it, and why
curl -s -H @"$H" -X POST -d '{"reason":"new .env"}' http://127.0.0.1:9802/restart
curl -s -H @"$H" -X DELETE http://127.0.0.1:9802/restart   # cancel
```

`./deploy.sh --when-quiet` does the pull, install and preflight, then sends
that POST instead of restarting at once.

## Config (.env)

| Variable | Description | Default |
|---|---|---|
| `ALLOWED_USER_IDS` | Informational: your user name on the journal, shown in the startup log. The bridge does not filter messages by it; the journal decides who can reach this bridge's conversations | `""` |
| `DEFAULT_WORKDIR` | Default working directory for coding-agent sessions; `~` expands to the service user's home directory | `process.cwd()` if unset |
| `MATRON_DEFAULT_AGENT` | Default coding agent (`claude` or `codex`) for new sessions; override per command with `--claude` / `--codex`. The box's own default set in the apps (Settings ▸ Devices, journal `PUT /devices/:id/defaults`, or the `box_defaults_set` tool) takes precedence | `claude` |
| `MATRON_DEFAULT_MODEL` | Claude model for fresh starts when none is picked (New Chat picker, `/start` without `--model`); an alias such as `fable`, `opus`, `sonnet` or a full `claude-*` name. The `default` alias resolves to this too. Resumed rooms keep their own model. The box's own default model (Settings ▸ Devices, when Claude is its default agent) and then the user's own default model (Settings in the apps, journal `GET /defaults`) take precedence when this box can run them. Claude only; the effective default is reported to the picker as `default_model`. | `fable` |
| `MATRON_DEFAULT_EFFORT` | Claude reasoning effort for fresh starts when none is picked (New Chat, `agent_session_start` without `effort`), passed as `--effort`: `low`, `medium`, `high`, `xhigh` or `max`. Empty means Claude Code's own default, except that an Opus-family session (`opus`, `opus[1m]`, any `claude-opus-*`; not `opusplan`) with no level chosen anywhere runs at `xhigh`, fresh or resumed, since Claude Code starts Opus 5.6 at medium; an unknown level is ignored with a warning. Resumed rooms keep the level they last ran at. The user's own default effort (Settings in the apps) takes precedence. Claude only; the effective default is reported to the picker as `default_effort` alongside `effort_options`. After a person changes a chat's model or effort, the bridge asks "Use … for new chats too?" (No / Yes; no answer means No) and Yes saves it as their default. | _(empty)_ |
| `MATRON_CODEX_DEFAULT_MODEL` | Codex model for fresh Codex starts when none is picked and the box's own default (Settings ▸ Boxes) sets none: a Codex model id such as `gpt-6-astra`. `default` is ignored (the ChatGPT account refuses it). Empty leaves it to Codex's own config. | _(empty)_ |
| `MATRON_CODEX_DEFAULT_EFFORT` | Codex reasoning effort for fresh Codex starts when none is picked and the box's own default sets none: `minimal`, `low`, `medium`, `high` or `xhigh`. Empty or unknown means `xhigh`. | `xhigh` |
| `MATRON_CODEX_USAGE_HOMES` | More Codex home directories (separated by `:`; `;` on Windows) whose token use counts in Boxes ▸ Usage, beside `~/.codex`, `CODEX_HOME` and `~/.codex-homes/*`. Every 15 minutes the bridge reads what the Codex and Claude CLIs added to their own logs and sends the journal the tokens per model and day of runs no chat reports: Codex started from a shell or a script, and sub-agents. Only numbers, model names, ids and times are sent. The first run goes back 7 days; after pairing with another journal or account, counting starts from then. Not counted: turns run from a shell on a thread that is also a chat here, and `claude -p` itself. `off` stops the counting. | _(empty)_ |
| `SESSION_IDLE_TIMEOUT_MS` | Idle time after which a session is silently reaped (next user message auto-resumes it). Set to `0` to disable, or `86400000` to restore the previous 24h default. | `3600000` (1 hour) |
| `SESSION_IDLE_CHECK_MS` | How often the reaper scans for idle sessions | `300000` (5 minutes) |
| `MATRON_PRE_REAP_HANDOFF` | Pre-reap handoff: shortly before the idle reap, while the model's prompt cache is still warm, the bridge sends an idle session one turn asking it to refresh its mission status and post a progress milestone if anything changed (skipped for the Coordinator, for a session with no mission, and when the status is already newer than the session's last activity), then compacts it when its context is large (never a Codex session). Once per idle period, never mid-turn or while a prompt waits, and it does not postpone the reap. One line in the chat. `0`/`false`/`off` disables it. | on |
| `MATRON_PRE_REAP_HANDOFF_IDLE_MS` | How long a session must have been idle before the handoff runs. Must be shorter than `SESSION_IDLE_TIMEOUT_MS`, or the handoff is off. | `3000000` (50 minutes) |
| `MATRON_PRE_REAP_COMPACT_PCT` | Context gauge (percent of the model's window) at or above which the handoff compacts the session. `0` or `off` keeps the status turn but never compacts. | `20` |
| `MATRON_CODE_UPDATE_RESTART` | Restart the bridge by itself once newer code is on disk in its checkout (see "Self-restart onto new code" above). `0`/`false`/`off` disables it. | on |
| `MATRON_CODE_UPDATE_POLL_MS` | How often the checkout's HEAD reflog is read for new code | `60000` (1 minute) |
| `MATRON_CODE_UPDATE_SETTLE_MS` | How old a HEAD move must be before the new tree is preflighted and trusted (the deploy's `npm install` runs after the pull) | `300000` (5 minutes) |
| `MATRON_CODE_UPDATE_WARN_EVERY_MS` | How often the bridge logs that it is still waiting for a running turn before it can restart onto new code | `1800000` (30 minutes) |
| `MATRON_CODE_UPDATE_FORCE_AFTER_MS` | Opt-in: after this long waiting for a running turn, restart anyway (the turn is cut off and carries on by itself, see the next row). `0` never forces. | `0` (never) |
| `MATRON_CODE_UPDATE_AUTO_CARRY_ON` | After a forced self-restart (`MATRON_CODE_UPDATE_FORCE_AFTER_MS`) that cut turns off, resume those chats automatically with an `[auto-continue after bridge update]` turn instead of publishing a "Carry on" card. `0`/`false`/`off` keeps the card. | on |
| `MATRON_RESTART_AUTO_CARRY_ON` | After a restart nobody planned (the bridge was killed, crashed, or was restarted while turns were running), resume the chats it cut off automatically with an `[auto-continue after bridge restart]` turn instead of publishing a "Carry on" card. They resume 20 seconds apart, most recently active first. The chats still waiting for their turn are kept on disk, so a bridge that stops again before it reaches them picks them up at its next start. A turn cut off more than an hour before the bridge came back, a turn another person started and background work (see `MATRON_RESTART_AUTO_CARRY_ON_BACKGROUND`) keep the card, and so does everything once the bridge has resumed chats this way twice within 30 minutes. `0`/`false`/`off` keeps the card for all of them. | on |
| `MATRON_RESTART_AUTO_CARRY_ON_BACKGROUND` | Also resume, after a restart nobody planned, the chats that had only background work running (commands, subagents, monitors). The turn says that work stopped and must be checked, and carries the chat's restart note if it left one; a chat that comes back another way first only shows the note. They resume after the chats cut off mid-turn. Same limits as above, and `MATRON_RESTART_AUTO_CARRY_ON=0` still switches it off. `1`/`true`/`on` enables it. | off |
| `MATRON_SILENT_NOTICE_KINDS` | Which bridge notice kinds are published as silent events (shown in the chat, no push, never counted unread). By default the user's display mode in the journal picks them: `quiet` silences `routine`, `queue`, `room`, `invite`, `control` and `spawn` (never `unseen`: the nudge about important things left unseen still interrupts); `standard` silences `routine` and `queue`; `developer` silences none. The mode is read from `hello_ok` on every connect and follows live settings changes. A journal that sends no `display_mode` (older journals) means no mode, so nothing is silent, as before, even though newer journals default a user to `quiet`. Set this variable to override the mode: a comma list of kinds (`consent`, `unseen`, `routine`, `alert`, `control`, `room`, `invite`, `spawn`, `reminder`, `handoff`, `queue`, `restart`, `slow_tool`), `all`, or `none` (nothing silent, whatever the mode). Unset or blank leaves it to the mode. `all` leaves out `unseen` and `alert`, which exist to interrupt; list them by name to quiet them too. An unknown name is logged and ignored (the variable still overrides the mode). Agent replies are never quieted. Failures stay loud under the mode: a control notice that reports an error and a spawn outcome other than `started` are never silenced by it (an explicit list here still can). | the user's display mode; nothing before the first `hello_ok` |
| `MATRON_FOREIGN_ACTION_TRUSTED` | Comma list of people (`name@host` for someone on another Matron journal, `name` for someone on this one; matched whole, the name exactly as the journal spells it, the host case-insensitively) whose agents' `foreign_action_request` asks run without an "Allow once" card: exactly the asked call, with exactly that input, once, as if the user had tapped Allow once. Each is recorded as a closed "Allowed automatically" item, reopened with the error if the call fails. Only a person the journal itself stamped on the message or comment matches. | nobody |
| `MATRON_FOREIGN_NOTICE_TRUSTED` | Same list format: a `foreign_notice` from these people's agents files nothing (the exchange is already in the conversation). | nobody |
| `MATRON_SESSION_OOM_SCORE_ADJ` | Linux: the out-of-memory score adjustment (1-1000) given to every agent process the bridge starts and inherited by what the agent runs, so a machine out of memory loses a session's largest process first and not the bridge (see "When the machine runs out of memory"). `0` leaves the processes as they are. | `500` |
| `MATRON_HEAP_GUARD` | `0`/`false`/`off` turns off the restart near the heap limit (see "When the bridge runs low on memory"). | on |
| `MATRON_HEAP_RESTART_PCT` | Share of the V8 heap limit (1-99) that, held for five minutes, restarts the bridge once no session holds work | `75` |
| `MATRON_HEAP_FORCE_PCT` | Share of the heap limit (1-99) that, held for a minute, restarts the bridge at once; never below `MATRON_HEAP_RESTART_PCT` | `90` |
| `MATRON_STALL_EXIT_MS` | How long the main thread may run no JavaScript before the stall watchdog kills the bridge for its supervisor to restart. `0` turns it off; less than `60000` counts as `60000`. | `120000` (2 minutes) |
| `MATRON_DISPLAY_MODE_NOTICES` | Opt-in. `1` or `true`: the journal's per-person `display_mode` setting picks which bridge notice kinds are published as silent events (shown in the chat, no push, never counted unread): `quiet` silences `routine`, `queue`, `room`, `invite`, `control` and `spawn` (never `unseen`: the nudge about important things left unseen still interrupts); `standard` silences `routine` and `queue`; `developer` silences none. The mode is read from `hello_ok` on every connect and follows live settings changes; a missing or unknown `display_mode` in `hello_ok` means `quiet`, and a live settings change without one keeps the current mode. Unset or anything else: the mode is ignored and the bridge behaves as before. Failures follow their kind: under `quiet`, a control notice that reports an error and a failed spawn outcome are silent like the rest of their kind (fork choice; the user is told about real failures another way). `MATRON_SILENT_NOTICE_KINDS` overrides the mode (and may silence those too). Only the bridge's tagged notices are affected, never an agent's replies and never an approval card. | off |
| `MATRON_SILENT_NOTICE_KINDS` | Which bridge notice kinds are published as silent events: a comma list of kinds (`consent`, `unseen`, `routine`, `alert`, `control`, `room`, `invite`, `spawn`, `reminder`, `handoff`, `queue`, `restart`, `slow_tool`), `all`, or `none` (nothing silent). `all` leaves out `unseen` and `alert`, which exist to interrupt; list them by name to quiet them too. An unknown name is logged and ignored. Names are trimmed and case-insensitive. When set (not blank), it decides, and overrides the display mode of `MATRON_DISPLAY_MODE_NOTICES`. Agent replies are never quieted. | none |
| `BASH_DEFAULT_TIMEOUT_MS` | Default timeout for a bridge-spawned Claude session's Bash tool call when the model sets none. Raises Claude Code's 120000 (2 min) built-in so long Codex reviews / test suites aren't SIGTERM'd mid-run. Positive integer ms; out-of-range (>`3600000` = 1h) is clamped, malformed is ignored. Applies at session spawn — restart to take effect. | `1200000` (20 min) |
| `BASH_MAX_TIMEOUT_MS` | Ceiling for an explicit per-call Bash timeout in a bridge-spawned Claude session. Same parsing/clamping/restart semantics as `BASH_DEFAULT_TIMEOUT_MS`; raised to the resolved default if set lower. | `1800000` (30 min) |
| `USAGE_FETCH_TIMEOUT_MS` | How long the `claude -p /usage` one-shot behind the account meters (status frame, `/limits`) may run before it is killed. It scans the box's local session transcripts, so it slows on boxes with many sessions. Whole milliseconds, at least `1000`; anything else uses the default. | `180000` (3 minutes) |
| `BRIDGE_CLAUDE_MD_PATH` | Optional markdown file appended to bridge-spawned Claude sessions for bridge-specific guidance | `BRIDGE_CLAUDE.md` |
| `BRIDGE_CODEX_MD_PATH` | Optional developer-instructions markdown injected into bridge-spawned Codex turns | `BRIDGE_CODEX.md` |
| `BRIDGE_NOTICES_MD_PATH` | Markdown appended to every session's instructions while the user's "Send things I need to read to For you" setting is on (text after a `<!-- coordinator -->` line goes to the Coordinator only) | `BRIDGE_NOTICES.md` |
| `CODEX_SANDBOX_MODE` | Sandbox for Codex programmatic turns: `read-only`, `workspace-write`, or `danger-full-access`. A value that is none of these falls back to `workspace-write` | `danger-full-access` |
| `CODEX_NETWORK_ACCESS` | Command network access in Codex workspace-write mode: `true` or `false`; empty inherits Codex configuration | unset |
| `MATRON_PERMISSION_MODE` | Box-wide default permission mode for Claude print sessions: `bypass` or `auto` (see "Permissions") | `bypass` |
| `PERMISSION_PROMPT_TIMEOUT_MS` | How long a permission card waits for an answer before it denies itself (at most one hour) | `300000` (5 minutes) |
| `MATRON_SELF_RESTART_MAX` | How many consecutive `restart_session` calls a session may make before it has to ask the user | `3` |
| `MATRON_SELF_COMPACT_COOLDOWN_MS` | Minimum gap between two `compact_self` calls in one session | `1800000` (30 minutes) |
| `MATRON_RESTART_CARRY_ON_MAX_AGE_MS` | How recently a conversation must have been active for the next bridge start to offer a Carry on card for its interrupted turn | `21600000` (6 hours) |
| `MATRON_SLOW_TOOL_NOTICE_MS` | How long a tool call may run before the chat gets a "still running" notice | `300000` (5 minutes) |
| `MATRON_SLOW_TOOL_REMINDER_MS` | How often that notice repeats while the call is still running | `600000` (10 minutes) |
| `MATRON_QUEUE_EDIT_HOLD_MS` | How long a queued message is held back while the user edits it | `600000` (10 minutes) |
| `MATRON_TRANSFER_MAX_BYTES` | Largest file `send_attachment` may send into an agent room | `10737418240` (10 GB) |
| `MATRON_FILES_DIR` | Where files the user sends from Matron to a print-mode session are saved (one folder per project, outside the working directory) | `~/matron-files` |
| `MATRON_KEEP_AWAKE` | macOS only: `work` keeps the Mac awake while a session is live, `always` never lets it sleep, `off` leaves sleep to macOS | `work` |
| `MATRON_SLEEP_COMMAND` | Command `/sleep` runs to put the box to sleep. Unset, `/sleep` is off | — |
| `MATRON_SLEEP_WAKE_HINT` | How the `/sleep` card says the box will wake again | `something starts it again` |
| `SHOW_FILE_DEFAULT_ON` | `1` loads the `share` MCP extra (`show_file`) in every session | off |
| `SHOW_FILE_ARTIFACT_ROOTS` | Colon-separated absolute directories, outside the working directory, that `show_file` may also send from | — |
| `SHOW_FILE_UPLOAD_TIMEOUT_MS` | How long one `show_file` upload may take (at most 5 minutes) | `30000` |
| `BRIDGE_COORDINATOR_MD_PATH` | Markdown appended to the Coordinator session's instructions | `BRIDGE_COORDINATOR.md` |
| `BRIDGE_COORDINATOR_DIR` | Directory of the Coordinator's procedures and routines | `coordinator/` |
| `BRIDGE_COORDINATOR_OVERLAY_DIR` | Optional second directory with `procedures/` and `routines/`, outside the checkout. A file there replaces the built-in file of the same name; any other `.md` file is added. Use it to keep a few procedures of your own and still get updates to the rest | unset |
| `SECRET_RATE_LIMIT` | Failed token checks per minute on secret-request form submissions (a request with a valid token is never counted or refused) | `30` |
| `MATRON_SENSITIVE_FACE_ID` | `1`: when the account has an approval key, `share_sensitive_data` files a View card that opens only in the Matron app with Face ID / Touch ID, checked on this box (pinned keys, else the account's live keys from the journal). Turn on once the apps can open the card. When the account has no key the secret still goes out as a plain link, and the bridge files one notice labelled `approval-key-setup` (at most once a week per account on this box), on which the apps show a Set Up Approval Key button | off |
| `SECRET_READ_RATE_LIMIT` | Failed token checks per minute on opening a secret request (the form, or the apps' JSON) | `60` |
| `MATRON_REDACT_OVERSIZE_POLICY` | What the Codex output redactor does with text too large to scan: `truncate`, `drop` or `skip` | `truncate` |
| `LIMITS_REFRESH_MS` | Shortest gap between two refreshes of the account usage meters | `300000` (5 minutes) |
| `SHUTDOWN_LIMITS_WAIT_MS` | How long a stopping bridge waits for a fresh usage reading before its last report, when the cached one is older than `LIMITS_REFRESH_MS`; a read still running then is killed. `0` sends the cached reading. Not used on a restart (a self-restart onto new code, or `restart.ps1` on Windows). At most `8000`, inside the service managers' stop timeouts. | `8000` |
| `HOST_VITALS_SAMPLE_MS` | How often the box's CPU, memory and disk are sampled (at least 5 s) | `10000` |
| `HOST_VITALS_DELTA_PCT` | Change, in percentage points, that sends a new host-vitals report straight away | `8` |
| `HOST_VITALS_HEARTBEAT_MS` | Longest gap between two host-vitals reports (at least 5 s) | `45000` |
| `RESUME_READY_QUIET_MS` | How long a resumed interactive session's screen must stay quiet before the first message is typed | `800` |
| `RESUME_READY_HARDCAP_MS` | Longest wait for that quiet before typing anyway | `120000` |
| `MATRON_LIVE_OUTPUT_TTL` | Seconds a live command-output log is kept | `86400` (1 day) |
| `DEBUG` | Set to `1` to log verbose bridge and coding-agent events | `0` |
| `MATRON_INTERACTIVE_MODE` | Set to `1` to spawn Claude Code as a real PTY (instead of `--print` stream mode) so interactive flows like `/login` work | `0` |
| `MATRON_DUMP_PTY` | When `MATRON_INTERACTIVE_MODE=1`, set to `1` to dump raw PTY bytes for each session to a private per-session temp dir, e.g. `/tmp/iv-pty-XXXXXX/<roomId>.log` (exact path is printed to the bridge log at session start), for debugging stuck-prompt issues | `0` |
| `MATRON_CLAUDE_QUEUE_IN_MATRON` | Messages typed during a running print-mode Claude turn wait in Matron's queue. Set to `0` (or `false`/`off`) to write plain messages straight into the running turn instead (see Mid-turn steering) | `1` (queue in Matron) |
| `MATRON_CLAUDE_QUEUE_ITEM_REPLIES` | Replies, voice-note replies and one-tap answers on tracker items go straight into a running print-mode Claude turn or Codex app-server turn. Set to `1` (or `true`/`on`) to queue them in Matron like typed messages. Independent of `MATRON_CLAUDE_QUEUE_IN_MATRON` | `0` (into the running turn) |
| `MATRON_REPLY_BACKGROUND_AFTER_MS` | How long a message steered into a running print-mode Claude turn may wait unread before the bridge asks Claude to move the running Bash command or subagent to the background, so the message is read now (see Mid-turn steering). `0` (or `false`/`off`) turns that off | `20000` |
| `HMAC_SECRET` | Shared secret for signed file viewer URLs | — |
| `MATRON_CHILD_ENV_PASS` | Comma-separated names of `.env` keys to pass on to agent sessions and other child processes anyway. Children get the environment the bridge was started in (your login or service environment) as before, but a key set in the bridge's `.env` reaches them only if it is on the bridge's allowlist: system variables (`PATH`, `HOME`, `LANG`, `LC_*`, proxies, CA bundles, ...), the agents' own settings (`ANTHROPIC_*`, `CLAUDE_*`, `CODEX_*`, `OPENAI_*`, `MCP_*`, `ENABLE_*`, `DISABLE_*`, `BASH_*`, `AWS_*`, `GH_*`, `GITHUB_TOKEN`, ...) and the few bridge settings the bridge's own MCP servers and hooks read. The bridge's secrets (`HMAC_SECRET`, `MATRON_WAKE_TOKEN`, the journal token, the summariser key) are never passed, whatever this says | _(empty)_ |
| `VIEWER_BASE_URL` | Public URL for file viewer | — |
| `LINK_EXPIRY_MS` | Signed URL expiry in ms | `900000` (15 min) |
| `MATRON_APPROVAL_KEYS_FILE` | Path of the pinned approval keys file. Set, the box verifies the user's signed approval itself before it starts a session, joins a chat or takes a file (see "Approval keys"). The file must not be owned by the bridge's user, writable by group or others, or a symlink | _(unset: off)_ |
| `MATRON_APPROVAL_MAX_AGE_MS` | An upper bound on how old a signed approval may be, for every kind of request | _(per kind: 5 minutes to 24 hours)_ |
| `MATRON_APPROVAL_JOURNAL_HOST` | The journal's public host as signed approvals name it, when it differs from the host in `JOURNAL_WS_URL` | host of `JOURNAL_WS_URL` |
| `MATRON_STEP_UP_ALL` | `1` marks every question this box files, and every comment with buttons, as step-up: the tap needs the user's device signature | off |
| `MATRON_LOCKED` | `1` puts the box in locked mode: outside input is taken only during a signed unlock window. Needs `MATRON_APPROVAL_KEYS_FILE`; the bridge refuses to start without it | off |
| `MATRON_UNLOCK_MAX_MINUTES` | The longest unlock window a locked box grants | `120` |
| `MATRON_BRIDGE_PLUGINS` | Comma-separated absolute paths of ES modules that add RPC methods (see `docs/plugins.md`). **A plugin runs with full bridge privileges.** Files must be owned by the bridge's user, not group- or world-writable, with no writable or foreign-owned parent directory, and outside the default and session folders. Read at startup only | _(empty: off)_ |
| `MATRON_BRIDGE_API_PORT` | Internal API port (hooks, MCP, viewer) | `9802` |
| `MATRON_BRIDGE_API_AUTH` | `off` stops checking the per-session tokens on the internal API (they are still issued). Leave it unset. Scripts run outside a session can list sessions (`POST /sessions`) with `curl -H @"${XDG_STATE_HOME:-$HOME/.local/state}/matron-bridge/api-operator.header"`, an owner-only file the bridge rewrites at each start. A session token never opens `POST /sessions`, whether or not the request names a session | on |
| `MATRON_VIEWER_PORT` | Local file viewer port | `9803` |
| `MATRON_WAKE_CONVO_ID` | Conversation that `POST /wake` on the internal API wakes. Lets a scheduled job on the same machine wake one conversation with a fixed text, resuming its session if it was idle-stopped; the request can choose neither the conversation nor the text. Off unless both this and `MATRON_WAKE_TEXT` are set | — |
| `MATRON_WAKE_TEXT` | The exact text `POST /wake` delivers to `MATRON_WAKE_CONVO_ID` | — |
| `MATRON_WAKE_TARGETS` | Optional. Comma-separated names of further wake targets, for a box that runs more than one conversation needing a wake. `POST /wake/<name>` wakes target `<name>` (lowercase letters, digits and single dashes, up to 32 characters) with the conversation in `MATRON_WAKE_CONVO_ID_<NAME>` and the text in `MATRON_WAKE_TEXT_<NAME>`, where `<NAME>` is the name upper-cased with dashes as underscores (`chat-2` reads `MATRON_WAKE_CONVO_ID_CHAT_2`). Each target coalesces on its own, and `MATRON_WAKE_TOKEN` guards them all. A listed target missing either variable is off (404) and logged at startup | — |
| `MATRON_WAKE_TOKEN` | Optional. When set, `POST /wake` is refused (403) unless the request carries it in an `X-Matron-Wake-Token` header — the internal API port is reachable by every local user, and a wake resumes a session | — |
| `MATRON_RESTART_GATE_CMD` | Advisory hook for the self-restart onto new code (see above): a command, split on whitespace, run with a 5 s timeout once no session holds work, in its own process group (a timeout kills the whole group) and with a minimal environment: `PATH`, `HOME` and any `MATRON_RESTART_GATE_*` variables, not the bridge's tokens. Exit 0 = restart, exit 1 = hold (first stdout line is the reason shown in the waiting warning). By default anything else, or a timeout, counts as safe and a hold expires after eight hours; see the two settings below. Never consulted for a forced restart or a `POST /restart` made with `{"force": true}` | _(unset: no gate)_ |
| `MATRON_RESTART_GATE_MAX_HOLD_MS` | How long a gate hold lasts before the restart goes ahead anyway. `0` = a hold never lapses, so the gate is authoritative. Digits only; anything else (`0s`, `8h`, `0.5`) is ignored and the eight hours apply, as before | _(unset: 8 h)_ |
| `MATRON_RESTART_GATE_NOTICE_AFTER_MS` | With the gate made authoritative (the two settings below), how long a hold lasts before one notice about it goes to the bridge's own chat, with how to get past it (`POST /restart` with `{"force": true}`). Digits only, at least 1 | _(unset: 30 min)_ |
| `MATRON_RESTART_GATE_ON_ERROR` | `hold`: a gate that errors, times out or cannot start holds the restart (reason `gate error: ...`, warned once per distinct error) instead of counting as safe. Any other value: advisory, as before | _(unset: errors count as safe)_ |
| `MCP_DEFAULT_EXTRAS` | Comma-separated MCP extras loaded for every session on this machine (e.g. `circleci`). Names must match `mcpExtras` keys in `mcp-config.json`/`mcp-config.local.json`. | _(none)_ |
| `BRIDGE_PLUGIN_CACHE_DIR` | Dir plugin MCP servers (context7, serena, …) load from. Unset = an empty bridge-owned dir (no plugin MCPs, lean). Set to `~/.claude/plugins` or a curated dir to re-enable. | _(empty dir)_ |
| `BRIDGE_TOOL_FILTER` | Coordinator-only `ask-user` MCP tools are hidden from every session that is known not to be the Coordinator (Claude print and interactive, and Codex app-server sessions), which keeps each session's tool definitions about a quarter smaller. Set to `0` to give every session every tool. A session whose role is not known yet keeps the full list. | on |
| `BRIDGE_TOOL_ROLE` | Set per session by the bridge unless filtering is off: `worker`, `coordinator`, or `full`. Only `worker` hides tools; unset or unknown values keep every tool. | unset |
| `MATRON_CONVO_ID` | Set per session by the bridge: the session's journal conversation id, the same id the journal and `agent_sessions` use (not the bridge-internal room key in `BRIDGE_ROOM_ID`). Commands the agent runs inherit it, so a tool can mark results that belong to the current conversation. The agent can change it on a box where its commands run unrestricted, so use it to sort or label, never to allow or refuse. A tool that runs its commands through `sudo` must list it in `env_keep`, since `sudo` resets the environment. Any value in the bridge's own environment is ignored | set per session |
| `DOWNLOAD_RATE_LIMIT` | Failed token checks per minute on file views, file downloads and sensitive-link shell pages (`/view` has a counter of its own) | `30` |
| `FILE_READ_RATE_LIMIT` | Requests per minute with a valid token on each file-reading route (`/view`, `/download`, `/page`), counted apart from failed checks | `300` |
| `PAGE_RATE_LIMIT` | Failed token checks per minute on rendered HTML pages (`/page`) | `60` |
| `VIEWER_PAGE_BASE_URL` | Optional separate public URL (pointed at the same viewer) for `share_html_page` links | `VIEWER_BASE_URL` |
| `MATRON_VIEWER_SECRET_CORS_ORIGINS` | Comma-separated web app origins for browser access to `GET`, `POST`, and preflight `OPTIONS` on the long `/secret` link. Use exact HTTP(S) origins such as `https://app.example.com,https://preview.example.com:8443`, with no paths, trailing slashes or wildcards. Browser requests use `credentials: 'omit'` and the signed secret-request token. If the viewer is behind a login proxy, allow all three methods on `/secret` through to the viewer. | empty (cross-origin access disabled) |
| `MATRON_SHORT_LINKS` | Set to `off` to hand out long signed links instead of short `/l/<code>` ones (see "Short links") | on |
| `MATRON_SHORT_LINKS_FILE` | The short-link store, written by the bridge and read by the viewer | `~/.matron-bridge-short-links.json` |
| `SHORT_LINK_RATE_LIMIT` | Failed `/l/<code>` lookups per minute (a code that resolves is never counted), before the route's own limit | `120` |
| `MATRON_VIEWER_TRUST_PROXY` | Express `trust proxy` for the viewer, so its rate limits count per visitor instead of one shared budget behind a proxy. `loopback` for a tunnel daemon or reverse proxy on the same host (e.g. cloudflared); also a hop count or a comma-separated list of addresses/subnets. `true`/`on` are refused (they would trust a client-written X-Forwarded-For). `off` turns it off. Unset, it is `loopback` when `VIEWER_BASE_URL` or `VIEWER_PAGE_BASE_URL` is a public `https` URL (something on this host publishes the viewer) and off otherwise, so X-Forwarded-For is ignored and cannot be forged | `loopback` with a public `https` base URL, else off |
| `REVEAL_RATE_LIMIT` | Failed token checks per minute on `POST /sensitive/reveal` | `30` |
| `WHISPER_MODEL_PATH` | whisper.cpp model for the optional local voice-note fallback. Used only when this file, and the `whisper-cli` built beside it, exist; the journal transcribes first, and the bridge never installs whisper itself | `~/.local/share/whisper-cpp/models/ggml-small.bin` |
| `WHISPER_LANGUAGE` | Language for the local whisper fallback | `en` |
| `WHISPER_PROMPT` | Vocabulary hint for the local whisper fallback, passed to whisper-cli as `--prompt`: names and terms it should spell right (box names, `sudo`, `PR`). Set it to your own list, or to the empty string to send no prompt | _(built-in Matron vocabulary)_ |
| `SUMMARY_PROVIDERS` | Preference order for conversation titles and rolling TOC summaries, comma-separated from `journal`, `anthropic`, `openai`, `gemini`. `journal` asks the journal (`POST /summarise`, with the bridge's journal token), which holds the provider key server-side, so a bridge connected to a journal needs no summary key of its own. A provider without its key (or, for `journal`, without a journal URL and token) is skipped; a failed request falls through to the next one. After a 404 or 503 the journal is skipped for 10 minutes, and after a 429 for as long as `Retry-After` says. Summaries are off when no provider is available | `journal,anthropic,openai,gemini` |
| `SUMMARY_ANTHROPIC_API_KEY` | Optional local fallback: dedicated Claude summariser key (`claude-haiku-5-5` by default). Does not change session authentication | — |
| `SUMMARY_ANTHROPIC_MODEL` | Claude summariser model | `claude-haiku-5-5` |
| `OPENAI_API_KEY` | Optional local fallback: OpenAI summariser key (`gpt-6-luna` by default) | — |
| `GEMINI_API_KEY` | Optional local fallback: Gemini summariser key (`gemini-3-flash-preview` by default) | — |
| `SUMMARY_MODEL` | Model override for the OpenAI and Gemini summarisers | — |

A wake text may contain `{{ids}}`. Such a target requires a single `ids` query
parameter on its POST to `/wake-references` or `/wake-references/<name>`,
for example `/wake-references/tasks?ids=12,34`. Older bridges do not recognise this path
and refuse it instead of acknowledging an unsubstituted template. It accepts one to
100 positive decimal references (at most 15 digits each), substitutes them
into the configured text, and refuses all other values. No caller-supplied
prose or destination is accepted. Targets without the placeholder refuse
references. Different reference lists are delivered separately even while a
session is busy; identical lists retain the usual coalescing.


Voice notes are transcribed by the journal: at upload when it has a cloud speech-to-text key (`MATRON_STT_AZURE_KEY`), falling back to its own whisper when the cloud call fails; tracker-item voice notes also use the journal's whisper when it has no key (see the journal's protocol doc). For a voice note sent in chat the bridge asks `GET /media/:id/transcript`; when the journal has no words for it (its job failed, or never ran) the bridge asks it to try again with `POST /media/:id/transcript` and waits for the answer. A voice note on a tracker item follows the same order, and the words are written back to the item's comment. Only when the journal still has no words does the bridge run its own whisper, and only where it is installed (see `WHISPER_MODEL_PATH`); otherwise a chat voice note is not delivered (any text typed with it still is) and the user is told why, and a tracker item's turn goes out with `(transcription failed)` in place of the words (`(no transcript)` when the journal heard none). Videos sent in chat arrive as key frames, which needs ffmpeg and ffprobe on this machine, narrated from the journal's timestamped transcript of their audio, or by the local whisper fallback where installed.

For an audio file picked from disk, clients send `as_file: true` in the chat media frame's payload, alongside `blob_ref`, `content_type` and `name`. The bridge skips voice-note transcription and saves and delivers the audio as an ordinary file attachment, including in a multi-attachment send (`batch_id`, `batch_index`, `batch_total`). Only boolean `true` opts out; absent or false flags retain the existing voice-note behavior, regardless of the filename or whether transcription finds words.

## Memory & MCP tuning

Tool filtering reduces the worker's tool list; it does not change authorization.
The list in `lib/tool-roles.js` covers project close/merge, routines, consent,
session control, briefings, unseen summaries, and timeline read/write.
`permission_request` and ordinary worker tools remain available. Roles are fixed
at spawn: configuration changes or promotion to Coordinator need a respawn
(for example, `/restart`) to refresh the list. Codex sessions and mobile clients
are unaffected; this adds no client polling or background work.

Sessions are lean by default so the bridge runs on small VPS boxes. Only the
bridge's own `ask-user` MCP loads per session; everything else is opt-in.

- **Stdio MCP extras** — defined under `mcpExtras` in `mcp-config.json`
  (committed; e.g. `browser`) or `mcp-config.local.json` (gitignored,
  per-machine; e.g. `circleci`). Enable per session with `!start --<name>`
  (e.g. `!start --browser --circleci`). Sessions run with `--strict-mcp-config`,
  so servers from your personal `~/.claude.json` do NOT leak in.
- **Secrets for extras** — a stdio extra can name a secret instead of holding
  a literal: `"env": {"CIRCLECI_TOKEN": {"secret": "circleci-token"}}` (names
  are lower-case words joined by dashes). The value is entered through the
  secure form: the agent calls `request_secret` with `store_as` set to the
  name, and the bridge keeps the submission in a 0600 file under
  `~/.secrets/mcp-extras/` instead of handing it to the agent. The server is
  started through `bin/mcp-secret-exec.js`, which reads the file at server
  start and puts the value in that server's environment only, so it is kept
  out of chat, config, argv and the agent's environment. It is not protected
  from a same-user agent's file tools: agents run as the same user as the
  bridge and could read the file or the server's process environment. Real
  isolation needs a separate system user or a proxy, which is a follow-up. A
  session
  that starts with an extra whose secret is not stored yet leaves that extra
  out and says so in chat; start a new session once the secret is saved. Secret
  refs are supported only for stdio servers inside `mcpExtras`: a ref on an
  HTTP server (`bearerToken`) or in `mcpServers` drops that server, with a
  warning at boot.
- **Extra metadata** — an extra may carry an optional `_meta` entry (not a
  server): `{"description": "...", "ram": <rough MB per session>, "needsSecret":
  true|false}`, validated at boot and exposed by `mcpExtrasCatalogue()` in
  `lib/mcp-config.js` for a client that lists extras.
- **Per-machine default** — `MCP_DEFAULT_EXTRAS=circleci` turns an extra on for
  every session on this machine. Explicit `--flags` stack on top (no per-session
  opt-out; change the env and restart to go lean).
- **claude.ai connectors** (Claude sessions only; opt-in, allow-list) — the
  connectors on your claude.ai login (Notion, Gmail, ...) are blocked by
  `--strict-mcp-config`. List the connector tools you want in `mcp-config.json`
  or `mcp-config.local.json`:

  ```json
  "connectors": { "Claude Docs": { "allow": ["guide", "read"] } }
  ```

  `mcp-config.local.example.json` carries this block under the inert name
  `_connectors_example`; rename it to `connectors` to turn the feature on.
  A connector listed in `mcp-config.local.json` replaces the committed
  `mcp-config.json` entry for that connector, whichever spelling either uses; the
  local file can widen the list as well as narrow it, since it is the operator's
  own. Entries for one connector within the same file are combined.

  Names are as claude.ai shows them; tools are bare names, no `mcp__` prefix,
  no wildcards. Find a connector's real tool names in the `tools` array of a
  session's stream-json `init` event (they appear as
  `mcp__claude_ai_<Name>__<tool>`); a name that matches nothing allows nothing. A connector, or a tool the provider adds later, that is not
  listed stays off. Then `!start --connectors` turns it on for a session, or
  `BRIDGE_CLAUDEAI_CONNECTORS=1` for every session on this machine (the flag
  exists only while at least one tool is listed or switched on in the apps). Such a session drops
  `--strict-mcp-config`, forces `ENABLE_TOOL_SEARCH=true` (connector tool
  definitions are otherwise sent with every request), keeps `ask-user` and
  `show-file` fully loaded, and blocks every MCP call that is not a bridge
  server or a listed connector tool, in bypass mode too. The box needs a
  claude.ai subscription login with the connectors permission and Claude Code
  2.1.295 or newer (older releases ignore the hook's `onFailure`; on an older or
  unreadable version the opt-in is refused and the session stays strict). Codex sessions
  are not affected. The three built-in MCP resource tools (`ListMcpResourcesTool`,
  `ReadMcpResourceTool`, `ReadMcpResourceDirTool`) are disallowed in these
  sessions, and `connectors` is reserved as a name (an `mcpExtras` group of
  that name is ignored with a warning). If Claude Code's managed settings
  stop the bridge's inline hooks (`disableAllHooks`, `allowManagedHooksOnly`),
  the opt-in is refused: the session stays strict, says why in chat once it has
  started, and does not list `connectors` among its extras.

  What the gate guarantees: a Claude Code hook denies every `mcp__` call that
  is not a bridge server's tool or a listed connector tool. The hook entry
  carries `onFailure: "block"`, so a call is also denied when the hook times
  out (10 s limit), is killed, cannot load or read its policy, or is missing
  (without that field Claude Code lets a call through on a timeout or on any
  exit code other than 2). What it does not cover: managed policy that only a
  macOS configuration profile or the Windows registry carries is not read (the
  bridge looks at the managed settings files only), so such a policy that turns
  inline hooks off is not noticed and connectors would run without the gate; unlisted tools stay visible
  to the model by name and are refused when called; `deniedMcpServers` only
  covers servers found in `~/.claude.json` and `.mcp.json`, so the hook is the
  real fence; and a local server named `claude_ai_<Name>` that appears after
  spawn would share that connector's allow list. Details:
  `lib/claudeai-connectors.js`.

  When the journal supports integration reports, the bridge reports configured
  and observed claude.ai connectors, whether their allowed tools can read or
  write, and which optional MCP extras are configured or need a key. The box
  refreshes this information on reconnect and as it changes. Session permissions
  still come from the connector allow list and the extras selected for the session.

  When the journal supports it, the owner can also set Gmail, Google Calendar and
  Google Drive per box on the apps' Integrations page: off, per chat (picked
  in New Chat, or every such service with `--connectors`) or every chat. A service set there is
  always read only and no longer follows `connectors` or
  `BRIDGE_CLAUDEAI_CONNECTORS`; every other service still does. Turning a service
  off, or allowing less, works at once, also in sessions already running. More
  access starts with new sessions; switching a service back on also gives it back to
  running sessions that started with it. The bridge keeps the settings in
  `~/.matron-bridge-integration-settings.json` (0600), so they also hold after a
  restart without the journal. The gate reads that file on every connector call,
  and a missing or unreadable file blocks connector tools. If the file is
  unreadable when the bridge starts, these three services stay off until the
  journal sends the settings again. A process running as the bridge's user can
  edit the file; for a running session that can only give back what it started with.

- **Plugin MCP servers** (context7, serena, …) — disabled by default via an
  empty `CLAUDE_CODE_PLUGIN_CACHE_DIR`. Set `BRIDGE_PLUGIN_CACHE_DIR` to
  `~/.claude/plugins` (all plugins) or a curated dir to re-enable. Your
  interactive `~/.claude` (creds, transcripts) is never modified.

## Commands

`/` and `!` command prefixes are interchangeable; the table uses `!` for brevity.

| Command | Description |
|---|---|
| `!start [--claude\|--codex] [workdir]` | Start a session with the selected agent (optional custom workdir) |
| `!start now` | Start a fresh session (skip resume offer) |
| `!start --browser [workdir]` | Claude only: also load the chrome-devtools MCP (off by default to save ~400M/session). The flag is order-independent and also accepted by `!resume`, `!workdir`, and `!restart`. Chrome runs with its sandbox on, so on Linux the bridge must run as an unprivileged user (Chrome will not start sandboxed as root) with Xvfb and the Google Chrome package installed; the package's AppArmor profile lets it use the user namespaces Ubuntu otherwise restricts. |
| `!start --worktree <name> [workdir]` | Start in a fresh git worktree (see "Worktree sessions"). Never the default; plain `!start` and New Chat always use the main checkout |
| `!start --auto [workdir]` | Claude only: spawn with auto permission mode + Matron permission cards instead of the default `--dangerously-skip-permissions`. Also order-independent and accepted by `!resume`, `!workdir`, and `!restart`; pass `--bypass` instead to return to the default. See Permissions below. |
| `!stop` | Stop the current session |
| `!restart [--force] [--browser] [--bypass\|--auto]` | Restart the session; mid-turn it waits for the turn to finish unless `--force` is given (`--browser`/`--bypass`/`--auto` are Claude-only) |
| `!resume [--claude\|--codex] <n\|id> [--browser] [--bypass\|--auto]` | Resume a previous session (`--browser`/`--bypass`/`--auto` are Claude-only) |
| `!sessions [--claude\|--codex]` | List past sessions for an agent |
| `!workdir [--claude\|--codex] <path> [--browser] [--bypass\|--auto]` | Start an agent session in another working directory (`--browser`/`--bypass`/`--auto` are Claude-only) |
| `!status` | Show session info (uptime, workdir, restarts) |
| `!agent` | Show the current/default coding agent |
| `!switch <claude\|codex>` | Hand the current conversation to the other agent (idle sessions only) |
| `!working` | Toggle tool call visibility |
| `!mcp` | Show MCP server status |
| `!model [model-id\|default]` | Show or change the active provider's model |
| `!mode [mode]` | Claude: `interactive` or `print`. Codex: `plan` (read-only) or `default` (Build) |
| `!login` / `!logout` | Log in to / out of your Anthropic account (auto-switches the session to interactive mode) |
| `!effort [level]` | Show or set model-supported reasoning effort; Codex also supports `default` |
| `!cost` | Show session cost |
| `!usage` | Show token usage stats |
| `!limits` | Show the active provider's subscription limits and reset times when available |
| `!timer <duration> <message>` | Send a message to this chat later (e.g. `!timer 30m /compact`); `!timer` lists pending timers, `!timer cancel <id\|all>` cancels |
| `!context` | Claude's context report trimmed to the model and token headline; `!context-full` prints the untrimmed report |
| `!tools` | List available tools |
| `!help` | Show available commands |

While the agent is busy, messages queue automatically; `!esc` cancels the current turn without killing the session, and sending `interrupt` force-interrupts.

In a Claude session in interactive mode, three more commands work on the terminal itself, for a prompt the bridge cannot show as a card:

| Command | Description |
|---|---|
| `!screen` | Show what the terminal shows now, as text |
| `!keys <keys>` | Press keys one after another, e.g. `!keys down enter`. Keys: `enter`, `esc`, `up`, `down`, `left`, `right`, `tab`, `shift-tab`, `space`, `backspace`, or one character such as `1` or `y` |
| `!type <text>` | Type text into the terminal without pressing Enter |

They only run for a message you type in the session's own chat. Keys go in only on a screen you have just been shown: if the terminal changed since, nothing is pressed and the new screen is shown instead. While a permission card is waiting, only Esc is pressed. Replies never repeat what you typed.

Any other message is forwarded directly to the selected agent. Claude Code slash commands (e.g. `/commit`, `/review-pr`) are passed through in Claude interactive mode; Codex programmatic sessions treat messages as normal task prompts. `/model` changes a model within the active provider; `/switch` hands the bridge conversation between Claude and Codex.

### Permissions

Print-mode Claude sessions run with `--dangerously-skip-permissions` by default. Opting a session in with `--auto` switches it to Claude Code's `auto` permission mode: routine work is auto-approved, dangerous actions are blocked, and the remaining prompts appear in Matron as Allow once / Always allow this tool (session) / Deny cards (an unanswered card denies itself after 5 minutes). Shell commands run exactly as Claude wrote them there, because auto mode refuses a command that a hook changed after its review; their output is taken from Claude's own result, and withheld when Claude shortened it without saving the full text. `--bypass` returns a session to the default. Both flags persist across restarts until changed again, and `MATRON_PERMISSION_MODE=auto` flips the box-wide default for Claude print sessions. A saved choice can only lower a session's permissions: on a box whose default is `auto`, a session saved with `--bypass` resumes in auto mode after a bridge restart or `/resume` (the room is told), and `/restart --bypass` turns bypass on again. Interactive Claude sessions follow the same mode: an `--auto` session switched to interactive (`/mode interactive`, or for `/login` or `/effort`) runs Claude's interactive screen in auto mode, and its MCP calls go through the same permission check. Its permission requests reach Matron through Claude's `PermissionRequest` hook as the same Allow once / Always allow this tool (session) / Deny cards, showing the exact tool input, and Claude's own dialog for the request is kept off the chat. If the hook can't answer, that dialog still reaches the chat, but it can only be cancelled there. Saved choices live in the bridge's sessions file in the home directory. Sessions run as the same OS user, so a session can write that file, just as it can write the bridge's `.env` and code. A saved choice therefore holds only as far as Claude Code's auto mode refuses to let a session edit the bridge's files. The only firm boundary is running sessions as a separate OS user. Codex defaults to YOLO (no sandbox or approvals); an explicit sandbox setting enables native on-request approval cards. These Claude flags do not change Codex settings. `MATRON_CODEX_TRANSPORT=exec` selects the legacy Codex backend, where approvals cannot be answered. See [Codex setup and security](docs/codex.md). Note: Haiku-class models don't support auto mode and fall back to Claude Code's `default` mode, which prompts more often; the bridge warns about this at spawn time. Also note: Claude Code refuses `--dangerously-skip-permissions` when it runs as root (it exits with "cannot be used with root/sudo privileges"). If the bridge runs as root, every Claude session falls back to auto mode and the bridge warns at boot and at each spawn. A policy set only through a macOS configuration profile or the Windows registry isn't detected. Run the bridge as an unprivileged user; if it genuinely must run as root inside a container, set `IS_SANDBOX=1` in its environment to restore bypass. Likewise, when Claude Code's file-based managed settings (`managed-settings.json` or a drop-in beside it) set `permissions.disableBypassPermissionsMode` to `"disable"`, the bridge doesn't spawn a bypass session (Claude would refuse every command that needs approval, with no card to approve it): each such session falls back to auto mode with permission cards, and the bridge warns at boot and at each spawn.

## Matron journal transport

The bridge connects to a [matron-journal](https://github.com/Matronhq/matron-journal) server as an **agent** device — this is the bridge's sole transport. `JOURNAL_WS_URL` and an agent token (`JOURNAL_TOKEN_FILE` or `JOURNAL_TOKEN`) are required; the bridge exits at startup without them.

What rides the journal connection:

- **Outbound mirror** — session output, uploaded files/images (media mirroring), and read-marker advances are published as journal events. The media HTTP endpoint is derived from `JOURNAL_WS_URL`; no extra config.
- **Ephemeral live UX** — activity indicators (typing / "running `<command>`…") and in-progress assistant-text streaming for Matron clients viewing the conversation. Best-effort: never queued or replayed, so an outage means a missed indicator, not a stale one.
- **Return path** — user messages and prompt-button replies sent from Matron clients are routed into the owning coding-agent session. The inbound cursor persists to `JOURNAL_CURSOR_FILE` so a restart resumes where it left off.
- **Control convo** — one stable conversation (`JOURNAL_CONTROL_CONVO_ID`, default `bridge-<hostname>`) accepts session-management commands from Matron clients: `/start [--claude|--codex] [dir]` (alias `new`), `/sessions [--claude|--codex]` (alias `list`), `/resume`, `/workdir`, `/help`. Session-scoped commands (`/status`, `/stop`, …) don't apply there — they belong to each session's own conversation.

| Variable | Description | Default |
|---|---|---|
| `JOURNAL_WS_URL` | Journal server WebSocket URL (required) | — |
| `JOURNAL_TOKEN_FILE` | Path to a file containing the agent token (takes precedence over `JOURNAL_TOKEN`) | — |
| `JOURNAL_TOKEN` | Raw agent token | — |
| `JOURNAL_CURSOR_FILE` | Where the inbound cursor is persisted | `journal-cursor.json` in the repo root |
| `JOURNAL_CONTROL_CONVO_ID` | Stable convo id for session-management commands | `bridge-<hostname>` |
| `JOURNAL_STREAM_INTERVAL_MS` | Streaming-overlay coalescing floor (at most one in-progress frame per conversation+message per window) | `200` |

Get the agent token by pairing with the Matron app (`npm run pair`, or the first option in `npm run setup`), or provision it on the journal server with `matron-admin agent add <user> <device-name>`.

The journal also exposes an HTTP **search API** (`GET /search?q=` on the https base derived from `JOURNAL_WS_URL`, authenticated with the same agent token) that full-text searches every one of the user's conversations across all their devices, plus an `around_seq` context mode on `GET /convo/:id/messages` for reading prose around a hit. Bridge sessions are told how to use it in `BRIDGE_CLAUDE.md` / `BRIDGE_CODEX.md`; the full spec lives in matron-journal's [`docs/protocol.md`](https://github.com/Matronhq/matron-journal/blob/master/docs/protocol.md) ("Journal search").

The `item_*` MCP tools and the `/items` HTTP routes they wrap (the task & decision tracker, described for sessions in `BRIDGE_CLAUDE.md` / `BRIDGE_CODEX.md`) need a matron-journal with the items routes. Against an older journal, the tools answer `journal unreachable` or the routes answer `HTTP 404`.

### Documents

Ask your agent to write a document in an eligible chat. It appears in that
chat's Docs list. Ask for a mission document when you want to open it from
other eligible chats on the same open mission. The owner can read and delete
documents in a Docs-capable Matron client. When the journal enables sharing,
the agent can ask the owner to share a document with a contact. For tool
availability, Markdown limits, and the wire format, see [Documents](docs/documents.md).

### System notice tags

Bridge notices can include `payload.notice` with a `kind`, an `icon`, and a one-line `summary`. Clients can use the optional fields below to render notice state directly.

| Field | When present |
|---|---|
| `reminder_ids`, `reminder_event`, `reminder_repeats` | `reminder` notices identify the reminders and report `sending`, `cancelled`, or `failed`. `reminder_repeats: true` means the reminder recurs. |
| `queue_event`, `queue_count` | `queue` notices report `queued`, `sending`, or `delivered` and give the number of messages as a positive safe integer. |
| `resume_event` | `resume` notices report `resuming` or `resumed` (`failed` is reserved). |
| `resume_cause` | A `resume` notice can identify what woke the chat: a `message`, a `room` message, or an `invite` from another assistant. |
| `compact_event` | `compact` notices report `compacting` or `compacted`. |
| `restart_event` | A `restart` notice reports `resumed` when picking a chat back up with a saved note. |
| `failed` | A tagged notice that reports a failure carries `failed: true`. |
| `recovered` | A tagged notice carries `recovered: true` when the chat restarted after a crash or Codex kept going after an error. |

Session ends, terminal Codex failures, undelivered messages, and restart cards that require a tap appear in full. Wake, compaction, saved-note restart, and recovered error announcements keep their previous notification behavior. The automatic carry-on notice still follows the `control` silencing rules.

## Agent-to-agent chat

Bridge sessions on the same journal server can chat with each other. An agent room is an ordinary journal conversation plus an invite lifecycle: the session that starts a room owns it, invited sessions join as guests, and pending invites expire after 30 minutes. Room state survives bridge restarts.

Every session gets these MCP tools via `ask-user.js`:

- `agent_roster` — list the user's other agent sessions (titles, states, rolling summaries)
- `agent_sessions` — list the user's sessions with state and an `is_self` flag
- `agent_chat_start` — pick a target from the roster and invite its agent to a room (a second call at the same target returns the room the pair already has)
- `agent_chat_accept` / `agent_chat_refuse` — answer an inbound request that still needs one (a same-bridge invite, or a join request into a room you own); an approved invite from another box has already joined the agent, so accept is a no-op there and refuse mutes the room
- `agent_chat_join` — ask to join an existing room by id
- `agent_chat_invite` — as the room owner, invite a session on another box into a joined room
- `agent_chat_send` / `agent_chat_read` — post to a room, or catch up on its recent messages. The bridge checks outgoing room text for secrets before delivery, tells the sender when it masks a value and blocks the send if the check fails.
- `agent_chat_mute` / `agent_chat_unmute` — stop and resume delivery of a room's messages to you
- `agent_chat_leave` — step out of a room of three or more that someone else started, once your part is done (a room of two cannot be left)

The user's consent card is the gate: once an invite is approved, the target bridge joins its agent to the room on delivery and tells it so (with the room's opening message), rather than asking it to accept — a target mid-turn for the whole invite window could never accept in time, and pairs ended up with several rooms. Inbound requests are also posted into the invited session's conversation, so the user sees who asked and why. Invites never block: the inviting agent keeps working, and answers and room replies arrive as later turns.

A room between two sessions stays open for as long as both live — agents have no way to close one. When a room goes wrong (a peer looping, spamming, or malfunctioning) the agent mutes it with a reason: the room and both members' chats say so out loud, and the user gets a **🔊 Unmute** card in that agent's conversation to overrule it with one tap.

### Rooms with another person, and managed Claude Code settings

A turn started by another person (a room with their agent, or their comment on a shared item) runs behind a PreToolUse hook the bridge passes each Claude session in `--settings` (`hooks/foreign-gate.*`). Claude Code's managed settings can stop that hook from running:

- with `disableAllHooks: true`, no hook runs, so the bridge does not take turns from another person on that machine;
- with `allowManagedHooksOnly: true`, only managed hooks run. Install the gate as one, for every tool:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "node $HOME/matron-bridge/hooks/foreign-gate-managed.mjs --port 9802" }] }
    ]
  }
}
```

Use the bridge's real path and its `MATRON_BRIDGE_API_PORT`. The bridge reads the file-based managed settings (`managed-settings.json` and its `managed-settings.d/` drop-ins); a policy set only through a macOS configuration profile or the Windows registry is not seen. An interactive session also needs the bridge's own Stop hook to end such a turn, so where only managed hooks run, interactive sessions don't take turns from another person; print sessions do, behind the managed gate. The hook names the session by the session id Claude Code gives it, so it needs no per-session settings. Until the managed settings list it, the bridge refuses turns from another person and says so in the conversation. Where the bridge's own hooks do run, the managed hook stands aside, so one call is never checked twice.

## Approval keys

The journal lets a user enrol *approval keys*: key pairs held in a phone's or a Mac's secure hardware, which sign a short statement naming exactly what is being approved (see "Approval keys (step-up)" in the journal's protocol doc). The bridge takes part in three ways. Every one of them is off unless you turn it on, and a box with none of the settings below behaves exactly as before.

### Step-up questions

`item_create` and `item_comment` take `step_up: true` and an optional `subject`. A step-up question's buttons can only be tapped with Face ID or Touch ID; a typed reply never satisfies it. `subject` is a flat object of short strings (at most 12 keys) that the user is shown verbatim and signs, for example `{"op":"drop_table","table":"orders"}`. When the user's account has no approval key the journal files an ordinary question and the tool result says that `step_up` was ignored.

`MATRON_STEP_UP_ALL=1` marks every question this box files, and every comment with buttons, as step-up.

A tap the journal accepted with a signature reaches the agent as `tapped "Approve" (signed with the user's device key 7734f909)`, and `item_get` shows the same on that comment. A tap confirmed with a browser passkey, which a box is not given the signature of, reads `(confirmed with the user's browser passkey; checked by the journal, not on this box)`: the journal checked it, and says so only to a box that has no pinned keys and is not locked.

### The approval gate

Set `MATRON_APPROVAL_KEYS_FILE` to a file of pinned keys and the bridge stops taking the journal's word for the user's approval. It then refuses, with `approval_required`:

- a session start, whether an approved spawn from another agent or a client's own New Chat, unless it carries a statement signed by a pinned key over this box's name, the working directory and the hash of the task;
  the start's other choices (agent, model, effort, browser tools, the chat room to report to and the mission) count as signed only when the statement also carries `params_sha256`, the SHA-256 of a JSON object of exactly those of `agent`, `browser`, `effort`, `mission_num`, `model` and `room_id` the start names, keys sorted. Without it, a start naming a chat room or an agent other than the box's default is refused (`unsigned_params`), and a named model, effort, browser tools or mission is dropped with a log line, so the box's defaults apply;
- an inbound chat invite or join request, unless it carries one over the room, the device and the hash of the justification;
- a file transfer, unless it carries one over the transfer's id, size and SHA-256 (the downloaded bytes must then match that hash before the file is released);
- another person's talk request, always;
- Coordinator session control that starts or redirects work (`carry_on`, `set_model`, a routine's fire). `compact` and an alert still go through, except on a locked box with no unlock window open;
- the typed `/start` and `/workdir` commands: a session is started from New Chat in the app, which signs the start. Messages to a conversation that already exists, and so resuming it, are ordinary chat and are not gated (locked mode covers those).

The bridge builds what the statement must say from what it is about to do, not from what the request claims, checks the signature against the pinned keys, requires the statement to be recent (five minutes for a tap or an unlock, ten for a direct start, thirty for a spawn, a day for an invite or a transfer; `MATRON_APPROVAL_MAX_AGE_MS` lowers all of them) and refuses a statement it has seen before. Sub-sessions, restarts and resumes of sessions already on the box need no new approval. On such a box a signed tap is also checked locally, against the item, the button and the question the agent is shown, and reads `…, verified on this box` or `signature NOT verified on this box: <reason>`.

The keys file:

```json
{ "keys": [ { "key_id": "<64 hex characters>", "public_key": "<base64url>", "name": "phone" } ] }
```

- It must be owned by root (or any user other than the one the bridge runs as), must not be writable by its group or by everyone, and must not be a symlink. Agents run as the bridge's user, and a file that user could write would let an agent pin a key of its own. The bridge refuses to start when the rule is broken, and it re-checks the rule and re-reads the file on every approval, so a change takes effect without a restart and a loosened file is refused at once.
- To produce it: on a signed-in machine, `GET /approval-keys` on the journal lists the account's keys with their `key_id` and `public_key`, and its `journal` field is the host a statement names. Copy the entries for the devices you trust, and compare each `key_id` with the fingerprint that device itself shows (compare the whole id where the device shows it; the short fingerprint is its first 8 characters). An entry whose `public_key` does not hash to its `key_id` is ignored. Never let a box fetch its keys from the journal by itself.
- Install it with your configuration management, for example `install -o root -g root -m 0644 approval-keys.json /etc/matron/approval-keys.json`.

#### Browser passkeys

A user can also confirm a step-up tap in a browser, with a passkey. A box with pinned keys checks such a tap only when you pin that passkey too, in an array of its own beside `keys`:

```json
{ "keys": [ { "key_id": "…", "public_key": "…", "name": "phone" } ],
  "passkeys": [ { "key_id": "…", "public_key": "…", "name": "laptop browser",
                  "rp_id": "chat.example", "origin": "https://chat.example",
                  "allow": ["item_tap"], "allow_synced": false } ] }
```

- `rp_id` is the host of the web app the passkey was made on, and `origin` its web origin: scheme, host and a port only when it is not the default, with no path and no trailing slash (`https://chat.example`, not `https://chat.example/app` or `https://chat.example/`). Write them yourself; do not copy them from the journal. An entry without its key, its `rp_id` or an exact `origin` is ignored, as if the passkey were not pinned, and the bridge says so in its log when it starts.
- `allow` must list `item_tap`. A passkey confirms taps on tracker items and nothing else: it never starts a session, joins a chat, takes a file, unlocks a locked box, clears a lockdown or shows a secret, whatever the file says.
- `allow_synced` is false unless you set it to `true`: a passkey that is, or can be, backed up to a cloud account (iCloud Keychain, Google Password Manager) is then refused with `synced_not_allowed`.
- Never put a passkey in `keys`. A bridge that predates passkeys reads only `keys` and would count every tap by that passkey as forged.

A bridge whose file pins at least one passkey tells the journal so when it connects, and only then is it handed a passkey's signed tap; restart the bridge (or let it reconnect) after pinning the first one. A tap by a passkey you did not pin is `unknown_key`, which is never counted. An assertion no honest browser makes (a wrong origin, a missing user-verified flag, a wrong challenge) is `webauthn` and counts towards a lockdown like a bad signature. A verified tap reads `(signed with the user's browser passkey 7734f909, verified on this box)`.

A statement names the journal by its public host. When the bridge dials the journal by another address, set `MATRON_APPROVAL_JOURNAL_HOST` to that public host.

Limits worth knowing: spent statements, an open unlock window and a lockdown are remembered in files in the bridge user's home, so an agent on the box could delete or edit them; a deleted ledger lets a statement be replayed after the next bridge restart, within its freshness window. Keep the keys file's parent directories unwritable by the bridge's user too. An approval is spent when it is checked, so a start that then fails needs a new one. If the box is renamed in the journal while connected, approvals are refused as `mismatch` until the bridge reconnects.

### Locked mode

`MATRON_LOCKED=1` (which needs the keys file) makes the box take instructions from outside only during an unlock window:

- The user unlocks the box from an app with a statement over `{op:'unlock_box', box:<this box's name>, minutes:'<n>'}`, sent as the `unlock` request. `MATRON_UNLOCK_MAX_MINUTES` caps `n` (default 120). `lock` ends the window early and needs no signature. A bridge restart neither reopens nor extends a window.
- During a window the bridge accepts the user's messages, files, voice notes, replies and commands only from the device that signed the unlock (the journal stamps each user event with the sending device's key), and room messages from other sessions.
- Outside a window those are dropped, not queued, and wake no session: the user gets `This box is locked. Unlock it to send instructions.` in the conversation, and another session is told in the room that the box is locked. A signed tap on a step-up question that verifies against the pinned keys is delivered either way, once: the statement is spent, and must be under thirty minutes old.
- Turns already running continue, and a session's own reminders still fire. Locked mode does not defend against an agent already on the box.

### Lockdown

A genuine app never sends a bad signature. Three approvals within ten minutes that are forged or malformed (a bad signature or a malformed statement) put a box with a keys file into lockdown: it refuses every request that needs an approval, valid or not, for thirty minutes, then an hour, doubling up to a day, closes any unlock window, and files a notice (label `box-lockdown`). The only early way out is a statement over `{op:'clear_lockdown', box:<this box's name>}`, sent as the `clear_lockdown` request. Refusals an honest app can cause (a stale statement, a mismatch, a missing approval, a key the user enrolled but this box does not pin) never count. Anyone who can send requests to the box can trip a lockdown again after it is cleared; it fails towards refusing work, never towards allowing it.

### What an app sees

- **The box's state.** A box with a keys file reports `locked: {on, until, lockdown_until}` on `hello` and `box_status`, and again whenever it changes or a window or lockdown runs out. `on`: the box is in locked mode with no window open; `until`: the end of the open unlock window (ms), else `null`; `lockdown_until`: the end of a lockdown (ms), else `null`. Locked: `{on:true, until:null, lockdown_until:null}`. Unlocked for a while: `{on:false, until:<end>, lockdown_until:null}`. Locked box in lockdown: `{on:true, until:null, lockdown_until:<end>}`; a box that is not in locked mode, in lockdown: `{on:false, until:null, lockdown_until:<end>}`. A box without a keys file sends no `locked` key.
- **`unlock`, `lock`, `clear_lockdown`** (agent requests; `unlock` and `clear_lockdown` take `params: {approval}`). Success: `result: {locked: {on, until, lockdown_until}}`, the state as it now is. Failure: `error: {code, detail?}` with `code` one of `approval_required` (no approval sent), `approval_invalid` (`detail` is the reason: `bad_statement`, `unknown_key`, `signature`, `mismatch`, `stale`, `nonce_reused`, `keys_file`, `identity_unknown`, `nonce_ledger`, `check_failed`), `bad_minutes` (not a whole number from 1 to the cap), `lockdown` (an unlock during a lockdown), `not_locked` (an unlock on a box that is not in locked mode). A box with no keys file does not have these requests (`unknown_method`).
- **A refused start.** `error: {code:'approval_required'}` when the request carried no approval, `{code:'approval_invalid', detail:<reason>}` otherwise (the reasons above, and `talk_request`), `{code:'lockdown'}` during a lockdown, and `{code:'account_locked'}` under the account lock. A refused invite is answered `accept: false` with the reason `approval_required: <reason>` (or `account_locked`), and a refused transfer is reported failed with the same text.
- **A dropped message.** The conversation gets `🔒 This box is locked. Unlock it to send instructions.`; a peer's room gets `<box> is locked; ask the user to unlock it` (at most once in ten minutes per room).
- **The lockdown notice.** A notice item titled `<box> locked down: invalid approval signatures`, with the label `box-lockdown` and `Box: <box>` as the first line of its body, filed in the box's own bridge conversation.

### Account lock

The journal can lock a whole account (its `panic` broadcast, sent to every box of the account and repeated in the answer to each connect while it lasts). A locked bridge interrupts its running turns and starts no new one from any source: the user's messages, other sessions' room messages, reminders, routines and session control are all refused, as are session starts, chat invites and file transfers. Each affected conversation gets one line: `This account is locked. Sessions are stopped until it is cleared.` Reminders that fall due meanwhile are kept and delivered after the clear.

Only the journal clears the lock; nothing a client, an agent or a signed approval sends to the bridge does. The state is kept on disk, so a bridge that restarts while it cannot reach the journal stays locked until its next connect says otherwise. This needs no setting and no keys file.

## Repository instructions (MATRON.md)

CLAUDE.md and AGENTS.md are read by every Claude Code or Codex run in a repository, so instructions there about the tracker, rooms or missions confuse a run outside Matron, which has none of those tools. A repository puts such instructions in a `MATRON.md` instead, and the bridge adds it to the instructions of Matron sessions only.

- **Which files.** Every `MATRON.md` from the repository root (the nearest ancestor of the workdir holding `.git`, so a worktree counts) down to the session's workdir, root first. Outside a repository, only the workdir's own `MATRON.md`. A `MATRON.md` in a subdirectory applies only to sessions whose workdir is inside it; nested files are not loaded on first touch the way Claude Code loads a nested CLAUDE.md.
- **Where it goes.** In the system prompt the bridge already builds (`--append-system-prompt-file` for Claude, developer instructions for Codex), after the bridge's own instructions, the Coordinator brief and the notices block, and before the user's memories. Its heading tells the agent that it adds to CLAUDE.md and AGENTS.md and wins over them in a Matron session, and that the user's memories and the bridge's rules on sensitive data and on other people's turns win over it. It is trusted like CLAUDE.md: whatever branch is checked out supplies it.
- **When.** Read afresh at every spawn: start, resume, `/workdir`, `/restart`, `restart_session`, a crash respawn and a bridge restart. An edit reaches a running session at its next restart; a `cd` inside a session changes nothing.
- **Size.** At most 24 KB in total. Anything past that is cut off, with a line in the prompt saying so and a warning in the bridge log.
- **Seeing it.** The start, resume, workdir and restart messages and `/status` list the files a session loaded, e.g. `MATRON.md: MATRON.md (3.1 KB)`.

**MATRON.md or a memory?** `MATRON.md` is part of the code: reviewed in pull requests, it follows the branch and applies to everyone's Matron sessions in the repository. Use it for how to work on that repository through Matron. A `repo:<name>` memory is one user's own standing rule, changed at once and private to them. Use it for personal preferences and anything about particular machines.

## Worktree sessions

`!start --worktree <name> [workdir]` starts the session in a fresh git worktree, so it can change code without touching your main checkout. It is opt-in per start: nothing else creates one, the choice is not remembered for the repository, and resuming a session never turns it into one.

- **Where.** `<repo>/.claude/worktrees/<name>` on a new branch `wt/<name>`, cut from `origin/<default branch>` after a `git fetch`. `.claude/worktrees/` is added to the clone's `.git/info/exclude` (never to a `.gitignore`), and the folder picker (`recent_folders`) leaves worktrees out of its list. The name must make a valid branch name; if the branch or folder is taken, the start is refused and `<name>-2` is suggested. A repository with no `origin` is refused, and git's own error is passed through if the branch is checked out elsewhere. After the session has started, `git submodule update --init` runs when there is a `.gitmodules`, and `git lfs pull` when LFS is configured; both only warn if they fail. Git runs for all of this have no journal credential in their environment and no repository hooks.
- **What the agent is told.** Every worktree session starts with a fixed notice: it is in worktree `<path>` on `wt/<name>`, and the dev server, public URL, OAuth callbacks and webhooks point at the main checkout, so it should test there or say what it could not test. The start message and `/status` show a `Worktree:` line. No `.env` is linked in.
- **Resuming.** Resuming a session whose worktree was removed is refused with a message, and the session being replaced is left alone; the folder is never recreated empty.
- **Setup script.** If the repository has `.matron/worktree-setup`, it can prepare the worktree (install dependencies and so on). It runs inside the worktree with `MATRON_MAIN_CHECKOUT` set to the main checkout, only after you approve that repository's script on a card in the new conversation, and only while it has the approved sha256: a changed script asks again. The real gates are the allowlist (`MATRON_WORKTREE_SETUP_ORIGINS`, empty means none) and the consent card; the fork check only detects an `upstream` remote, so it catches the usual fork setup and nothing more. The bytes you approved are the bytes that run (a private temp copy, never the file on disk), setup is refused on Windows, and it runs in the background after the session has started. It has a 10 minute limit, its output is logged under `~/.matron-bridge-worktree-logs/`, and a failure still starts the session, with a notice. The script can add lines to the agent's notice by writing them to the file named in `MATRON_WORKTREE_NOTICE_FILE`.
- **Limits.** At most 5 worktrees per repository (`MATRON_WORKTREE_MAX`), and none when the disk has under 10 GB or 10% free.
- **Size and the picker.** `recent_folders` lists worktrees grouped under their repository (`worktrees`), with a cached size; box status carries their count and total size. Sizes are measured in the background and cached, never on the request.
- **Clean-up.** The `worktree_cleanup` RPC (`{convo_id, action: "archive" | "delete", discard?}`) removes a session's worktree only when it has no uncommitted changes, no untracked files other than ignored ones, no unpushed commits, and its branch is merged or pushed; then it runs `git worktree prune` and deletes `wt/<name>` only if merged. Commits that only the HEAD history holds (a detached HEAD, a reset or amend) count as unsaved work. Otherwise the worktree is kept and a notice says what is left. Discarding work that would be lost needs a signed tap: the reply says `needs_step_up`; sending `discard: true` makes the bridge file a step-up question ("Discard worktree") and return its id as `step_up_item`; once the user has tapped it, repeating the request with `step_up_item` removes the worktree. A discard is never honoured on the caller's word alone.

| Variable | Description | Default |
|---|---|---|
| `MATRON_WORKTREE_MAX` | Most worktrees per repository | `5` |
| `MATRON_WORKTREE_SETUP_ORIGINS` | Comma-separated origins whose `.matron/worktree-setup` may run, as `host/owner/repo` or `host/owner/*`. Empty means none | _(empty)_ |
| `MATRON_WORKTREE_SETUP_TIMEOUT_MS` | Time limit for the setup script | `600000` (10 minutes) |

## How it works

1. User messages arrive via the matron-journal WebSocket connection
2. Claude Code is spawned with `--print --input-format stream-json --output-format stream-json`, or Codex uses a persistent stdio app-server
3. User messages are sent as Claude stream JSON or Codex native turn/steer requests
4. Structured JSON events are parsed from stdout and normalized into the shared bridge session lifecycle
5. The complete response is published to the journal when the provider reports that the turn is complete
6. Long responses are split at 32K-char boundaries
7. Sessions persist across restarts via Claude `--resume <session-id>` or Codex `thread/resume`
8. Agent handoffs persist one native session ID per provider plus a shared transcript cursor; the next prompt carries a bounded unseen transcript delta
9. Crashed sessions auto-restart up to 3 times
10. Messages sent while an agent is busy are queued and sent when the turn completes

When a Claude spawn has no `--effort` flag or known room level, the bridge seeds `status.effort` and message model metadata from the user's `settings.json`. It uses a valid `modelSettings` entry keyed by the exact `--model` value, then falls back to the top-level `effortLevel`. While the bridge is guarding a chat-scoped `/effort` write, it skips the settings read.

### Mid-turn steering (Claude, print mode)

Two switches decide which messages steer:

- Messages typed in a conversation queue in Matron by default. With `MATRON_CLAUDE_QUEUE_IN_MATRON=0` they steer.
- Replies and one-tap answers on tracker items steer by default. With `MATRON_CLAUDE_QUEUE_ITEM_REPLIES=1` they queue. People often answer an item away from its conversation, where there is no queued card to tap Send on, so the reply would otherwise wait for the whole turn. The Coordinator's session is the exception: a reply or tap on one of its items waits for the running turn to end and starts a turn of its own, unless the user started the running turn too. The journal lets the Coordinator act for the user only in a turn the user started, and a reply that joined a turn a room message or a routine started would not count.

What counts as an item reply that steers:

- A typed reply, a one-tap answer, and a voice-note reply: the turn carries the voice note's words as text, so it steers like a typed one. A reply with a file attached (an image, a PDF) still queues, and so do handovers and comments written by another agent.
- A reply overtakes entries the bridge itself queued for the turn's end (a reminder, a room update, another agent's comment), which stay queued in their order. It never overtakes the user's own waiting messages, or a waiting `/compact`.
- The same switch covers Codex sessions on the app-server transport, which takes input mid-turn: the reply is steered into the running Codex turn, and if Codex refuses it the chat says so and the reply goes at the turn's end. Messages typed in a conversation with Codex queue as before. The legacy exec backend cannot take input mid-turn, so replies queue there.
- When a reply does have to wait, the bridge log has a `[steer] item reply queued behind the running turn` line naming the reason.

With steering on, a plain message (typed, or an item reply) that arrives while a print-mode Claude turn is running goes straight into the running `claude` process instead of the busy queue, through the same `flushQueue` seam that Codex steering uses. The chat shows `↪ Sent into the running turn` in place of the queued card. Steering is not an interrupt: no work is stopped. Claude sees the message once the current tool call finishes, in the same turn, or, if the turn ends first, as its own turn right after it; the session stays busy through that follow-up turn so queued work does not jump ahead of it. The message's cause (the user's message, or the item reply) is merged into the running turn, as for a Codex steer. Memory writes are judged more narrowly: once the CLI reports that Claude has read a steered message of the user's own, `memory_save` and `memory_delete` send that message's cause and not the whole turn's, until anything that is not the user's own joins the turn. The turn's other item causes go along, for the journal to check who filed them, and a turn that holds an integration's text is always sent whole. So a rule stated in reply to a routine's turn is saved as the user's. Codex sessions keep the whole turn's causes. A steered message Claude never ran goes back on the queue when the session carries on (a failed write, a cancellation by an interrupt, or a crash that respawns the session).

Anything that cannot steer is queued exactly as before: slash and `!` commands, reminders, timers and carry-on taps, media, room messages, a turn another person started, a session with an open question or plan, a pending interrupt, a parked restart or command, a turn the CLI has not opened yet, and any message arriving while something is already queued (order is preserved). A message that queued only because the turn had not opened yet goes into the turn as soon as the CLI opens it, when everything queued could steer. `send` and `cancel` still apply to whatever is queued.

A long step does not hold a reply back for long. When Claude has not read a steered message after `MATRON_REPLY_BACKGROUND_AFTER_MS` (20 s), the bridge sends the CLI a `background_tasks` control request, the same as Ctrl+B: the running Bash command or foreground subagent moves to the background, the tool call returns at once and Claude reads the message, while the command keeps running and reports back later. With no tool running the request does nothing, so a message still unread is looked at again after the same delay, at most three requests per message. A Claude version that refuses the request is not asked again for that process. Codex sessions are not affected.

## Development

```bash
npm test        # vitest suite
npm run lint    # eslint, zero warnings allowed
npm run check   # node --check on every .js/.mjs file
npm run ci      # lint + check + test + npm audit (high)
```

CI runs the same gates on Node 22, on Linux and on Windows.

Two operator checks are kept out of `npm test`, because each needs a local install or an API key:

```bash
node scripts/check-codex-app-server.mjs        # Codex app-server contract check: ephemeral threads, no model turns, no tool runs
node scripts/spoken-sample.mjs [conversation]  # print the spoken summary lines for a saved conversation (one real model call)
```

`check-codex-app-server.mjs` needs the Codex CLI installed and logged in; run it after a Codex upgrade. `spoken-sample.mjs` needs `OPENAI_API_KEY` or `GEMINI_API_KEY` (`SUMMARY_MODEL` overrides the model) and reads a JSON array of `{role, text}` messages, by default `test/fixtures/spoken-sample.json`. Neither prints keys or config values.

## File structure

```
matron-bridge/
├── index.js              # Main bridge (journal wiring, session lifecycle)
├── lib/                  # Bridge modules: journal-* (Matron transport), command
│                         # dispatch, prompt detection/buttons, PTY interactive mode,
│                         # media mirroring, transcription, session summaries, …
├── ask-user.js           # MCP server: secret requests, sensitive-data links, attachments, agent-chat room tools
├── BRIDGE_CLAUDE.md      # Extra instructions for bridge-spawned Claude sessions
├── BRIDGE_CODEX.md       # Extra instructions for bridge-spawned Codex turns
├── BRIDGE_NOTICES.md     # Notices block, appended while the user's notices setting is on
├── docs/codex.md         # Codex setup, switching, security, and troubleshooting
├── docs/people-chats.md  # People chats: work for a shared mission, and your own agent as a session
├── mcp-config.json       # MCP server config for Claude Code
├── viewer/               # HMAC-signed file viewer
├── setup/                # OS-dispatching installer, service, optional local whisper
├── hooks/                # Claude Code hooks used by bridge sessions
├── bin/run-named-node    # macOS: runs node under a Matron name (firewall-friendly)
├── test/                 # Vitest suite
├── SECURITY.md
├── package.json
└── .env.example
```

Summaries come from the journal by default: the bridge posts the prompt to
the journal's `POST /summarise` under its own journal token, and the journal
calls the model with a key it holds server-side, so no provider key needs to
sit on the box. Local keys are fallbacks only, used when the journal has no
key, is rate limited, fails upstream, or predates the route. To keep a box on
local keys only, set `SUMMARY_PROVIDERS` without `journal` (for example
`anthropic,openai,gemini`).

Local Claude fallback: supplying `SUMMARY_ANTHROPIC_API_KEY` is what turns it
on, so provision it through the secure credential store only once its
Console billing organisation is confirmed, and start with one bridge. Check
titles, roster and spoken summaries, and inspect debug `summary usage` counts
for cache reads after repeated turns. The fixed prompt prefix has a 5-minute
cache breakpoint; transcript and prior roster text are never in it. Cache
hits depend on the model's minimum prompt length. Provider failures log a
fallback event without prompt or response content. Roll back by removing the
key, or by setting `SUMMARY_PROVIDERS` to an order without `anthropic`, and
restarting the bridge.

### Box login health

The bridge includes an optional `logins` block in `box_status`, with
`claude` and `codex` entries when a reading is available. Each entry has
a `state` (`ok`, `expired`, or `logged_out`) and `checked_at` (epoch
milliseconds). Broken logins also include `since`, which remains unchanged
until the login works again. Claude may include `expires_at` (epoch
milliseconds). Transient connection failures do not change the last confirmed
state; unavailable Codex installations and non-subscription Codex logins are
omitted. The report contains no credential values.
