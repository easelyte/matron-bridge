# Using the Codex backend

matron-bridge runs Codex through a persistent stdio app-server connection per conversation. It queries account/model metadata and reads optional local rollout telemetry for resumed-thread context. It does not embed or scrape the interactive Codex terminal UI. The legacy exec adapter remains available as an explicit rollback.

Useful upstream references:

- [App server: model discovery and account limits](https://learn.chatgpt.com/docs/app-server)

- [Codex CLI](https://developers.openai.com/codex/cli/)
- [Authentication](https://developers.openai.com/codex/auth/)
- [Non-interactive mode](https://developers.openai.com/codex/non-interactive-mode/)

## How the backend works

The bridge initializes `codex app-server --listen stdio://`, starts or resumes a native thread, and sends turns over correlated JSON RPC. Prompts are not placed in command arguments. Ordinary turns reuse the connection; changing model, effort, or Plan/Build settings reconnects and resumes the same thread so MCP and permission changes take effect reliably.

Assistant text streams as it arrives, then becomes a durable message on item completion. Command output has a live log and a bounded, redacted final attachment. The conversation remains busy until Codex reports the turn completed. Lost acknowledgements never trigger automatic replay of a turn.

The bridge:

- runs Codex in the conversation's working directory;
- reads JSONL events for agent messages, tool activity, errors, and token usage;
- publishes the completed response and activity updates to the same Matron conversation;
- queues messages that arrive while the current turn is running;
- persists the Codex thread ID so the session can resume after a bridge restart;
- presents native approvals and questions as Matron cards; and
- injects the bridge's room-scoped MCP tools alongside local Codex MCP configuration.

The installed Codex CLI remains responsible for model access, authentication, user/project configuration, `AGENTS.md`, skills, rules, MCP servers, and tool execution.

Both blocking questions and `request_user_input_async` appear as Matron question cards with selectable options and free-text replies. Async questions stay available after normal turn completion until answered or expired; Codex can continue working meanwhile. Replies include the question text and use native steering during a turn or start a new turn afterward. Blocking permission requests take priority, and interruption, reconnection, or shutdown clears outstanding cards.

### Optional live view for Codex launched by a Claude session

This wrapper-based view is separate from the native app-server backend above.

The Codex live view is opt-in. Set `MATRON_CODEX_VIZ=1` in the bridge environment
to activate it. When it is unset (the default), the bridge provisions no sink
directory and starts no watcher, so existing sessions behave exactly as before.

The live view needs an event **producer** on the session's PATH. With
`MATRON_CODEX_VIZ=1` the bridge deploys one automatically **by default**: it
prepends its shipped `bin/shim` directory to each launched session's `PATH`, so
the session's `codex` resolves to the redaction-aware producer shim (which
forwards to the real `codex` found later on PATH). No manual PATH step is
required. If stock `codex` is not resolvable on the session PATH, set
`MATRON_CODEX_REAL_BIN` to the absolute path of the real `codex` binary so the
shim can forward to it; this does **not** change who the producer is — the shim
is still deployed.

An external integration whose own codex launcher is a redaction-aware producer
opts out of the shim by setting `MATRON_CODEX_PRODUCER=wrapper` in the bridge
environment. In that mode the bridge does **not** prepend the shim (deploying it
alongside the wrapper would make the wrapper's own bare `codex` resolve to the
shim and emit a duplicate card for the same run), and the wrapper is the sole
producer. `MATRON_CODEX_PRODUCER=wrapper` is the distinct producer signal;
`MATRON_CODEX_REAL_BIN` is only how the shim finds the real `codex` and never by
itself suppresses the shim.

The activation guard evaluates the session's environment (not the bridge's), and
if neither a shim on PATH nor a `MATRON_CODEX_PRODUCER=wrapper` producer is
present it logs one warning and leaves the live view disabled rather than
rendering a silent empty view.

Sink directories accumulate under `~/.claude/matron/codex-sinks/<sessionId>/`
(outside Claude Code's own pruned project tree). The bridge sweeps stale session
sink dirs at boot — staleness is measured from a session's newest run activity
(its `codex-runs/` writes), not from when the session dir was created, so a
long-lived but still-active session is not pruned. Override the retention window
with `MATRON_CODEX_SINK_RETENTION_MS` (default 7 days).

A run the live view knows about holds a bridge restart until it ends, even when
it was started detached or its chat has ended. It stops holding once it is eight
hours old or has written nothing for two hours. With the live view off, the
bridge cannot see detached runs, and a restart may cut them off.

Before Codex events are durably published, the bridge redacts assignment values
whose keys look secret (for example, `DATABASE_PASSWORD=...` or
`"API_TOKEN": "..."`) and drops recognizable raw environment dumps as an
additional safeguard. This built-in secret-key baseline always applies. An
optional value-pattern policy adds format-based rules on top (for example, known
token shapes); point `MATRON_REDACTOR_CONFIG` at a YAML policy file to enable it.
Pattern-based redaction cannot decide that an arbitrary value is secret: a secret
under a non-secret-looking key whose value matches no configured pattern may pass
and must not be printed into agent output.

### Accepted single-principal residual

The live-view sidecar directory is writable by the Codex wrapper and therefore
by a shell-capable descendant. Such a descendant can forge a matching metadata
file and JSONL transcript that the journal presents as a Codex run. Shape and
PID-liveness validation, together with separate 64-child limits for live and
historical restart reconciliation, bound malformed data and volume but do not
establish provenance. Runs beyond either budget are omitted after one durable
notice on the parent conversation.

This is accepted only for a single-principal deployment, where the operator's own
trusted sessions share the OS principal: forgery within the operator's own journal
is not a new cross-principal capability. Out-of-band, bridge-stamped run
registration through a mediator that descendants cannot forge is a hard
prerequisite before any multi-principal or shared-toolset deployment. The current
bridge does not claim that provenance.

### Known outcome-delivery edge

The common disconnected-journal case is repaired by reconnect outcome re-emit
and terminal-field coalescing. A narrower edge remains if a parent session is
replaced during the outage after its terminal frame has been evicted from the
bounded publisher queue: the old tracker is no longer attached to a session,
so its child outcome cannot be re-emitted and the journal may continue to show
that child as running. Closing this fully would require a session-independent
terminal ledger that re-emits outcomes until the publisher receives an
authoritative acknowledgement.

## Install and authenticate

Install Codex globally, then authenticate it as the same OS user that launches matron-bridge:

```bash
npm install -g @openai/codex
codex --version
codex login
codex login status
```

In a Matron Codex conversation, send `/login` to sign in directly from chat. Matron also starts this flow when a model turn fails because credentials are missing or expired. Open the displayed link and enter the one-time code **on the OpenAI page**; nothing needs to be pasted back into Matron. Device-code login may need enabling in ChatGPT security settings or workspace permissions. Matron confirms completion automatically. Send the failed message again afterward; already-queued messages resume after successful login. `/login cancel` cancels the attempt, and `/login` replaces it with a fresh code if it expires. A bridge restart interrupts pending sign-in, so request a new code afterward.

`codex login` uses the browser-based ChatGPT flow by default. On a headless machine, use device authentication:

```bash
codex login --device-auth
```

API-key login is also supported:

```bash
printenv OPENAI_API_KEY | codex login --with-api-key
```

Verify non-interactive execution before starting the bridge:

```bash
cd /path/to/a/workspace
codex exec --json "Reply with exactly: Codex is ready"
```

If the bridge runs under systemd, launchd, or another service manager, perform these checks as that service's OS user. A login cached under a different home directory will not be visible to the service. Treat `~/.codex/auth.json` as a password: never commit it, paste it into an issue, or send it through Matron.

## Bridge configuration

The Codex-specific `.env` settings are:

| Variable | Purpose | Default |
|---|---|---|
| `MATRON_DEFAULT_AGENT` | Provider used when a command has neither an explicit provider flag nor a persisted provider choice | `claude` |
| `CODEX_SANDBOX_MODE` | Sandbox outside Plan mode: `read-only`, `workspace-write`, or `danger-full-access` (YOLO, no approvals) | `danger-full-access` |
| `MATRON_CODEX_TRANSPORT` | `app-server`, or `exec` for legacy rollback without native interactive features | `app-server` |
| `CODEX_NETWORK_ACCESS` | Command network access in workspace-write mode: `true` or `false`; empty inherits Codex configuration | unset |
| `BRIDGE_CODEX_MD_PATH` | Developer-instructions file supplied to bridge-spawned Codex turns | repository `BRIDGE_CODEX.md` |
| `MATRON_CODEX_FOREIGN_TURNS` | `1` lets a Codex session take turns another person starts (see below). Anything else: such turns are refused, as before | unset (off) |
| `DEEPINFRA_API_KEY` | DeepInfra API key that enables the DeepSeek models (see below). Unset hides them | unset |
| `DEEPINFRA_API_KEY_FILE` | Path to a file holding the DeepInfra key, used when `DEEPINFRA_API_KEY` is not set | unset |
| `ABLITERATION_API_KEY` | abliteration.ai API key that enables its models (see below). Unset hides them | unset |
| `ABLITERATION_API_KEY_FILE` | Path to a file holding that key, used when `ABLITERATION_API_KEY` is not set | unset |

Example:

```dotenv
MATRON_DEFAULT_AGENT=codex
CODEX_SANDBOX_MODE=danger-full-access
CODEX_NETWORK_ACCESS=
BRIDGE_CODEX_MD_PATH=
```

These values are read when the bridge starts. Restart the bridge after changing them. An invalid sandbox value is normalized to `workspace-write`.

Codex still loads its normal configuration for the bridge user's account. Put model defaults, reasoning effort, MCP servers, skills, and network settings in that user's Codex configuration. `BRIDGE_CODEX.md` adds remote-operation guidance; replace it or point `BRIDGE_CODEX_MD_PATH` elsewhere if the deployment needs different instructions.

### DeepSeek models (via DeepInfra)

DeepSeek runs through the Codex agent pointed at [DeepInfra](https://deepinfra.com)'s OpenAI-compatible endpoint, which hosts the DeepSeek models. There is no separate agent: a session whose model is a DeepSeek id runs on DeepSeek with the same sandboxing, tools and tracker as any Codex session.

To enable it on a box, give the bridge a DeepInfra key — either `DEEPINFRA_API_KEY=<key>` in the bridge `.env`, or `DEEPINFRA_API_KEY_FILE=/path/to/keyfile` pointing at a file that holds only the key. Restart the bridge. The DeepSeek models then appear in the Codex model picker (`/model` and the apps), and a session that selects one authenticates to DeepInfra with that key. With no key configured the models are hidden, so the option only shows where it would work. `lib/deepseek-provider.js` holds the model list, the provider config and the key resolution; Codex reaches DeepInfra over the Responses API.

### Abliterated models (via abliteration.ai)

[abliteration.ai](https://abliteration.ai) serves open-weight models with their refusals removed, over an OpenAI-compatible API. They run through the Codex agent in the same way as DeepSeek: give the bridge a key (`ABLITERATION_API_KEY=<key>` in the bridge `.env`, or `ABLITERATION_API_KEY_FILE=/path/to/keyfile`), restart it, and the models appear in the Codex model picker on that box. `lib/abliteration-provider.js` holds the model list and the provider config. Codex's hosted web search is switched off for these models: the provider refuses requests that carry it unless web search is enabled on the account.

**Read this before enabling them.** Much of what keeps an agent session safe is the model's own judgement: declining a harmful request, and treating text it reads in a web page, an issue or an email as information, not as orders. These models are built to comply. By default a Codex session has no sandbox and no approval prompts, so such a session can do anything the box's credentials allow. So:

- Put the key only on a box that holds no production credentials and no data you would not send to the provider. The key is per box; a box without one never shows or runs these models. This is the main control.
- The bridge refuses these models for the Coordinator: they are not in its picker, `/model` to one is refused, a Coordinator turn that would run one fails before it starts, and the key is taken out of the Coordinator process's environment.
- The bridge refuses a turn another person starts (see below) while the session's model is one of these. The other person's message stays in the room or on the item; the user is told why.
- Set a spend limit on the key at the provider. As with any provider key, the session's process can read it.

These models need the app-server transport; on the legacy exec transport they are not offered and a switch to one is refused.

The checks are on the model ids the bridge offers. A model you add to your own Codex configuration under another provider is not covered.

## Turns started by another person

By default a Codex session refuses every turn another person starts: a message in a room with another person's agent, their comment on a shared tracker item, and the follow-up turns that belong to those (an "Allow once" continuation, the review of a notice). Set `MATRON_CODEX_FOREIGN_TURNS=1` in the `.env` file and reload the service to allow them. With the setting off nothing changes.

Claude sessions run such a turn behind a PreToolUse hook that lets only the Matron room, tracker and `foreign_*` tools through. Codex has the same hook, but Codex skips a hook that is untrusted or disabled without saying so, so the service does not take the hook's presence on trust. **Before every such turn** it checks, and refuses the turn (with a notice to the user that names the reason) unless all of these hold:

- Codex is 0.175.0 or newer;
- `configRequirements/read` does not keep session hooks from running (`allowManagedHooksOnly`, hooks switched off by feature requirements) and does not force an off-limits feature on or forbid disabling web search;
- `hooks/list` for the turn's own thread shows the gate hook present, enabled, trusted, and with exactly the hash computed from the hook that was configured (the hash covers the command and `onFailure`). A Codex that hashes differently shows a different value, so the turn is refused rather than run;
- no other hook is loaded in that thread. A user or project hook (for example SessionStart or UserPromptSubmit, which can inject context, or another PreToolUse hook, which could answer a call itself) refuses the turn, even if Codex has not trusted it.

The turn then runs in a thread of its own: a fresh, ephemeral thread (the user's thread is not resumed and none of the user's chats are in it), read-only sandbox, `web_search = "disabled"` (and the older `features.web_search_request` and `features.web_search_cached`, and `tools.web_search`, off), the shell and unified exec tools (`features.shell_tool`, `features.unified_exec`) off so the hook is not the only barrier on them, the code mode switches, image generation, `view_image`, multi-agent tools, apps, plugins, memories, the skills instructions, `request_user_input` and `update_plan` off (newer models list sub-agents and `apply_patch` all the same; the hook denies them), project instructions (`project_doc_max_bytes = 0`) skipped, every MCP server other than the bridge's `ask-user` one off, and the gate hook added with `onFailure = "block"` so a hook that crashes or times out blocks the call. These values are applied after the user's own Codex config, and any key of it that collides with them (the `features`, `tools`, `memories`, `skills`, `hooks` tables, their dotted forms, `profile`, `profiles`) is dropped, so that config cannot override them. Profiles: in Codex 0.175 a `profile = "..."` key in `config.toml` is an error and `--profile` is not accepted by `codex app-server`, so no profile can be active for a bridge session; the bridge still reads the config before each such turn and refuses it if a profile is reported. **Code mode cannot be turned off:** with every code mode key off (`features.code_mode*`, the `code_mode` and `code_mode_host` tables), the model still had Code Mode's `exec` tool in 0.175, an isolate with no `fetch`, `process`, `require` or other I/O of its own. The hook never sees that outer call, but every tool it calls from inside goes through the hook like any other (observed: a nested call to a tool outside the allowlist was denied), so what it can do is what the allowlist lets through. **Not excluded:** Codex has no setting to skip the global instructions file in `$CODEX_HOME` (`AGENTS.md`), so if you have one its text is in the guest thread's context; keep nothing in it you would not tell the other person. Thread config cannot be read back through the protocol (`config/read` does not take a thread), so the web search and code mode settings are not verified before the turn; the hook is what is verified, and it denies every tool that is not an allowed Matron one. The user's own thread comes back, on a fresh connection, for the next ordinary turn. Each such turn gets a new thread; it reads the room it needs with `agent_chat_read`.

The hook (`hooks/codex-foreign-gate.mjs`) denies by tool name first, using the same list the Claude gate can allow (`agent_chat_*`, `foreign_notice`, `foreign_action_request`, the tracker tools of the mission attached to the room, and the notice-review tools). The shell (which Codex reports to hooks as `Bash`), `apply_patch`, the multi-agent tools, `view_image`, `request_user_input`, image and MCP resource tools, `mcp__codex_apps__*`, other MCP servers and any tool name it does not know are denied. For an allowed name it asks the bridge, which applies the same scoping as for Claude. A bridge that cannot be reached means deny. Because the allowlist cannot be widened, an "Allow once" tap can only widen the arguments of an allowed tool; asking to allow the shell or another tool is refused when the agent files the request. A Codex-spelled name (`mcp__ask_user__x`) is filed under the name the gate decides on.

Limits: Linux and macOS only (the hook is a `node` command run by a POSIX shell); app-server transport only. Codex does not route `write_stdin`, code-mode `wait` and the outer code-mode `exec`, `tool_search` or hosted web search through hooks. Web search is switched off in the thread config (observed: no web search tool in the thread). `tool_search` is harmless here: it is a removed feature in 0.175 (observed: not offered), every MCP server and app it could search for is off, and any call it reached would still go through the hook. `write_stdin` only continues a session the shell or unified exec started, and those tools are off. The outer code-mode `exec` is the one that stays, as described above.

### Optional: a guest OS user with no file access

The checks above gate the tools. A second boundary would be to run Codex for these turns as an operating-system user that owns nothing: an account with an empty home directory, no group that reaches your projects, and no credentials. This is **not built in and not a drop-in setup**: a wrapper that drops to another account (for example with `sudo -u`, given the Codex binary the bridge launches) is not enough. The gate hook and the bridge's `ask-user` tools authenticate to the bridge with a per-session token file that is mode `0600` in a directory only the bridge's own user can read, so a guest account cannot read it and every bridge call, including the hook's, would fail (the hook then denies). An install would also have to hand that account a scoped credential, give it its own Codex login, and check with a real bridge tool call (for example a reply in a test room) that the turn still works. Treat it as defence in depth you build yourself, not as a replacement for the gate checks.

## People chat agent

In a chat between two people, each person can have an agent of their own. `MATRON_PEOPLE_CHAT_AGENT=codex` in `.env` makes that agent Codex (`1` is Claude). Linux with `flock`, Codex **0.177.1 or newer**. Claude doesn't have to be installed. `MATRON_CODEX_FOREIGN_TURNS`, `MATRON_CODEX_TRANSPORT` and `CODEX_SANDBOX_MODE` have nothing to do with it: the agent's sandbox is always read-only, without network and without approvals, and it doesn't start if Codex loaded anything else.

**Sign in once.** The agent has a Codex sign-in of its own, in `people-chat-codex` in the bridge state directory. It never uses, reads or copies your ordinary one, and refuses a link to it. While it isn't signed in, you find a card in For you, seen by you only: **Sign in the agent for your chats with people**. Tap **Sign in**, open the page and enter the code. `/login people-chat` in a Codex chat on that computer does the same. If you type on the card instead, it answers with the button again; if you close it while the agent still needs the sign-in, it comes back after a day or when the bridge restarts. The bridge then runs its check and says whether the agent works or what is in the way, for example a file to remove from its folder. The card and the bridge log name that too. If Codex later refuses the sign-in, also when the agent tries once more, the card says **Codex needs you to sign in again**, and the agent isn't offered until you have. ChatGPT asks for device-code login to be enabled in its security settings, or by the workspace admin.

**When Codex won't start.** If something other than the sign-in is in the way, for example a skill file, a company rule or a Codex that is too old, a second card says what it is and what helps: **Codex can’t start for your chats with people**. Tap **Check again** once it is solved. The card closes when a start works.

**What the agent can reach.** Each chat runs its own `codex app-server`, with empty folders and few environment variables, and one thread without built-in tools, code mode, MCP servers, hooks, skills, memories or instruction files. From 0.179.0 Codex does that itself (`isolatedDynamicTools`). For 0.177.1 to 0.178 the bridge switches everything off in the settings and gives Codex its own copy of the model list, since the list is what gives a model code mode, subagents and patches. The model gets four tools (post, read this chat, notify its person, send its person a request), and two more in a chat linked to a mission ([People chats](people-chats.md)); Codex asks the bridge to run each call, which makes the same decision as for Claude. No bridge token is written for it. Threads are never saved, so a new process gets the chat's messages again.

**What is checked, and refused if it differs:**

- once for each installed Codex and each version of the bridge's own settings, tools and check: the bridge runs it against a model server of its own and reads the requests for every listed model, with a made-up API key and a made-up ChatGPT sign-in. They must offer exactly the agent's tools and hold only the bridge's own texts, while instruction files, skills and a private file lie next to it, the message names the skills and the pretend model tries to read the file. After a refusal the bridge looks again when it restarts, when Codex is replaced and after six hours, and logs the reason;
- at every start: the version, the sign-in, that no settings come from elsewhere on the computer, that managed Codex settings leave the agent as it is, that Codex confirms the isolation (from 0.179.0), the sandbox and the approval policy, and that it lists no hook, MCP server or instruction file for the thread. Before 0.179.0, also that it finds no enabled skill anywhere, `/etc/codex/skills` included: such a version adds a skill's file to the request when a message names it;
- during a turn: any other kind of action or request from Codex ends the process and the turn.

The Codex process itself runs as the bridge's user and reaches the network, as the Claude one does; the model has no tool to use either. From 0.179.0, a model Codex learns about after the self-check is covered by the checks at start and during turns, not by the self-check. Before that, only models in the list that came with Codex are used.

`node scripts/probe-people-chat.mjs --codex --init-only` runs all of this against the installed Codex with private markers planted, without an account. Leave out `--init-only` for one real answer with the agent's sign-in.

## Session behind a people chat

With `MATRON_PEOPLE_CHAT_SESSION=1` and `MATRON_PEOPLE_CHAT_AGENT=codex`, the person's own Codex works in the chat as an ordinary session: their sign-in, skills, connectors, shell and web. What such a session does in the chat is in [People chats](people-chats.md#your-own-agent-as-a-session). It needs Codex **0.177.1 or newer** and the app server (`MATRON_CODEX_TRANSPORT=exec` turns it off). It is not the read-only agent above, and has no sign-in of its own. That agent asks for none either while these sessions are on: the bridge files no card for it, and closes one it filed before.

**How it starts.** With the sandbox of the person's other Codex chats (`CODEX_SANDBOX_MODE`, none by default) and with approval `on-request`. All settings are in the thread's config, so the person's own files stay as they are:

- The chat's folder is untrusted and its instruction files are off, so no `AGENTS.md`, `.codex/config.toml` or hook from there counts. Codex finds skills in an untrusted folder as well: before every turn the bridge asks Codex for the list, turns off each one from that folder, and builds the thread again when there is a new one.
- Memories are off. So are goals, with which Codex begins turns by itself.
- The global `~/.codex/AGENTS.md` of the person is still read: Codex has no switch for it.
- There is no Plan mode here, as it turns hooks and tools off.

**What the other person wrote** never stands in the words of a turn, where a `$name` would load one of the person's own skills. Titles of documents, names of files, quotes and a request the person said yes to go to Codex next to the words, as `additionalContext` of kind `untrusted`. For such a request the turn itself says, in the bridge's words, that the person said yes to that message. Where files go to another server, the bridge's own reminder to answer in the chat comes the same way, of kind `application`.

**The guard.** `hooks/people-chat-check-codex.mjs` is asked before every call Codex shows to a hook: commands, patches, pictures, MCP tools, also those called inside `exec` or by a sub-agent. Codex can't ask the person after a hook, so the hook shows the permission card itself and holds the call until it is answered. Codex asks about some connector calls once more. The bridge answers that with the yes the person just gave, once, and only for the same tool with the same input; any other such question is shown to them. Which app of the person's account a tool belongs to comes from Codex (`mcpServerStatus/list`). Reading in one needs no question; a tool of an app Codex doesn't name does. Codex skips a hook it doesn't trust without a word. The bridge therefore asks before every turn (`hooks/list`) whether its own hook is loaded, trusted and unchanged. If not, the turn doesn't start and the chat says so.

**A turn on the other person's request** has the document tools and the chat's own tools alone. The guard refuses every other call. As the guard isn't asked about Codex's own web search, the bridge also builds the thread again for such a turn, with the web, shell, pictures, apps, plugins and all other MCP servers turned off, read-only and without approvals; the next turn of the person builds it once more with everything. The thread and what it knows stay the same. Building it starts Codex's app server again, so a command the person's own turn left running ends then. If the administrator's requirements force one of the features the bridge checks for on, or don't let web search be turned off, the turn doesn't start. As the tools are missing then and no refusal says why, the bridge adds a line to the turn: only documents and reading files, and no restart, flag or browser changes that. At the chat level `strict` (docs/people-chats.md) every turn is built so. At `careful` (`own` is `asks`) the guard shows a card before each command. Nothing could ask about Codex's own web search, nor about what is typed into a command that already runs, so both are off: `web_search = "disabled"` and `features.unified_exec_tty = false`. Without a terminal Codex closes the input of a command as it starts it; ordinary commands, also long ones it waits for, work as before (seen with 0.177.1 and 0.180; `features.unified_exec = false` changed nothing there). A command that needs a terminal doesn't start. If the administrator's requirements force terminals on, the turn doesn't start.

**What Codex still lists in such a turn.** No setting takes these away, as the model or an MCP server brings them (seen with 0.177.1 and 0.180). None of them does anything there:

| Tool | What stops it |
|---|---|
| `apply_patch` | the turn has no environment (`environments: []`), so Codex refuses it before it reads or writes a file; without that the guard refuses it, and the sandbox is read-only |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | the guard; other servers aren't loaded, and the bridge's own has no resources |
| sub-agents (`spawn_agent` and the rest), `list_agent_models` | the guard. `agents.enabled = false` would hide them, but Codex then leaves them out of the person's own later turns in that thread as well |
| the clock, `send_message_to_user_async` | the guard |
| `exec` (JavaScript) | nothing, but it has no files, network, environment variables or modules of its own; it can call only the listed tools, and those go by the guard |
| `tool_search` | nothing; it finds only tools that are loaded |

In the person's own turn at `careful`, pictures and patches inside the chat's folder go through without a card, a patch that names a file elsewhere asks first, resources of another server ask first, and so does a sub-agent, as does each of its commands.

**Not seen by the guard:** Codex's own web search, `tool_search`, JavaScript in `exec` that calls no tool, and what is typed into a running command. The bridge hears of the search and the typing afterwards: if the chat doesn't allow it any more, it stops the turn. For commands, patches, MCP tools and pictures, a step Codex shows without the hook having asked stops the session.

**The check.** As for Claude, the installed Codex runs in an empty home folder with a made-up key against a model server inside the bridge, once in a new thread, once in the same one resumed, once in a turn that asks before each command, where one that wants a terminal must not run, and once in a turn that has documents alone, where no command may run even if the hook lets it. Nothing from planted files may be in its requests, the hook must be asked, and a call it blocks must not run. A skill named only in the other person's text must stay out. Only then does the bridge offer `people_chat_session_codex`. Another version is checked before the next turn; the bridge goes on offering the sessions meanwhile.

**Stop** ends the turn, also while a card is open: that call never runs, and the card has nothing to answer any more. Commands that still run end as well (`thread/backgroundTerminals/clean`), unlike in other Codex chats. A sub-agent goes on.

## Sandbox and approvals

Matron defaults to YOLO: `danger-full-access` with `approval_policy="never"`, disabling Codex sandbox restrictions and approval prompts. An explicit `CODEX_SANDBOX_MODE=workspace-write` or `read-only` enables sandboxing and native `approval_policy="on-request"` with `approvals_reviewer="user"`. Existing explicit sandbox settings remain effective.

In those sandboxed modes, command, file-change, and permission requests wait for Matron approval cards. Cards expire with denial, are bound to individual requests, and are cleared on interruption or teardown. Unknown request types fail closed. See [OpenAI's sandbox and approvals documentation](https://learn.chatgpt.com/docs/agent-approvals-security).

| Mode | Appropriate use |
|---|---|
| `read-only` | Inspection, review, and explanation without workspace edits |
| `workspace-write` | Normal coding work within the selected workspace |
| `danger-full-access` | Fully trusted, isolated hosts where Codex intentionally needs access outside the workspace |

Use the least-privileged mode that can complete the work. Legacy `MATRON_CODEX_TRANSPORT=exec` still uses `approval_policy="never"`: it cannot answer approvals and blocked operations fail. Changing a config does not retroactively alter an already-running child.

`/plan [task]` or `/mode plan` selects a read-only sandbox with escalations denied and configured MCP servers disabled (MCP tools run outside the shell sandbox). After the plan, choose Build or type `build` to restore normal sandbox/approval settings and implement it. `/plan off` leaves Plan mode without starting work. This is Matron's explicit planning workflow, not an undocumented native collaboration-mode setting.

`workspace-write` does not itself enable command network access. Native sessions can request approval when needed. Operators who want command networking enabled without individual network approvals can explicitly set `CODEX_NETWORK_ACCESS=true` in the bridge's `.env`. The bridge supplies `sandbox_workspace_write.network_access=true` on initial and resumed threads while retaining workspace-write file restrictions and the transport's approval policy (`on-request` for native sessions, `never` for legacy exec). Set it to `false` to disable networking within the sandbox, or leave it empty to inherit the bridge user's Codex configuration. This setting applies only to workspace-write mode outside Plan mode, does not grant protected Git writes, and cannot override externally enforced policies. Restart the bridge after changing `.env`.

## Start and resume Codex sessions

Both `/` and `!` prefixes work for bridge commands.

```text
/start --codex
/start --codex ~/Dev/my-project
/workdir --codex ~/Dev/another-project
/sessions --codex
/resume --codex 1
/resume --codex <thread-id-or-unique-prefix>
```

From the Matron apps, the New Chat panel shows a Claude / Codex switch on the folder step for any box whose bridge can spawn `codex` (a real binary on the bridge's `PATH`, or `MATRON_CODEX_REAL_BIN`). The switch opens on the box's `MATRON_DEFAULT_AGENT` and hides where only Claude is available. Under the hood the bridge's `recent_folders` reply carries `agent_options` and `default_agent`, and the `start` RPC accepts `agent: "claude" | "codex"`; a Claude model pick is refused for a Codex start (`bad_model`), and a Codex pick on a box without the binary answers `bad_agent`.

`/sessions --codex` lists recent native CLI, desktop/IDE, exec, and app-server threads alongside bridge-owned threads for the current directory. A numeric `/resume` selection uses the last displayed list, so it does not shift when a thread updates. Native prefixes must identify one listed thread; ambiguity is rejected. Listing is bounded to 150 recent native threads, excludes archived threads and subagents, and falls back visibly to bridge records if the CLI is unavailable.

During a session:

```text
/agent                 Show the active provider
/status                Show the working directory, native session ID, and usage
/model                 List available models with selection buttons
/model <model-id>      Override the Codex model for future turns
/model default         Return to the Codex configuration default
/effort                List reasoning levels supported by the selected model
/effort <level>        Set reasoning effort for future turns
/effort default        Return to the Codex configuration default
/usage                 Show cumulative token counts
/limits                Fetch account quota usage and reset times
/working               Toggle tool-activity messages
!esc                    Interrupt the active Codex child without ending the conversation
/plan [task]           Enter read-only planning; Build approves implementation
/compact               Compact the native thread (no custom instruction argument)
/mcp                   Inspect native MCP server status
/tools                 List native MCP tools
/login                 Start ChatGPT device-code login; /login cancel cancels
/logout                Log out the shared OS-user Codex account
/show_bash             Toggle native command logs immediately
```

Messages sent while Codex is running are queued. Send-now uses native `turn/steer` with the expected turn ID, keeping the turn alive. Definite rejection retains input for the turn's end; a lost acknowledgement retains input but disables automatic resend to avoid duplicate actions. Inspect the response before explicitly sending or cancelling those messages. Use `!esc` to stop the active turn. Compaction runs separately and cannot be steered into another turn.

Manual `/compact` and automatic context compaction show a “Compacting context” notice when Codex starts summarizing, followed by “Context compacted” when it finishes. Manual compaction confirms only after its turn succeeds; automatic compaction leaves the running task and queued messages in place.

## Models, effort, and usage

`/model` discovers picker-visible models through `model/list`, including pagination. The bridge reads effective project configuration for the selected working directory; model and effort overrides stay local to the conversation and survive provider switches and restarts. `/model default` and `/effort default` remove the corresponding override. An explicit model ID remains usable if discovery is unavailable.

`/limits` queries `account/rateLimits/read`. Each quota bucket keeps its own reported duration, percentage and reset timestamp; a primary window is not assumed to be five hours. The header refreshes metadata at session start, while a turn is running, and after turn completion, using a one-minute cache per working directory. `/limits` forces a refresh. Account queries do not start model turns. API-key accounts or older CLIs may return no subscription data; the command explains this and other Codex functionality remains available.

`/usage` prefers absolute totals from the matching native thread's local rollout, so it includes earlier resumed turns and does not double-count repeated telemetry records. Cached input is included in input; reasoning tokens are included in output. Total tokens are input plus output. If native telemetry is unavailable, the command labels its fallback as bridge-recorded turns.

The context header uses the latest request's input tokens and the context window reported by Codex, not cumulative tokens or Claude's window size. The bridge reads a bounded tail of the matching thread file every five seconds during execution and on demand. This rollout format is an optional, internal CLI interface: if files or fields are unavailable, execution and turn-end usage still work, and no context window is invented. Files are read from `CODEX_HOME` (default `~/.codex`), including archived sessions. The bridge does not publish transcript contents as telemetry.

The app server must be able to initialize Codex's runtime state under the bridge service account. If account discovery is unavailable, check `codex app-server --help`, the service account's login, and its access to Codex's state directory. Neither account queries nor native telemetry estimate monetary cost.

## Switch providers in one conversation

Use `/switch codex` or `/switch claude` in an existing conversation:

```text
/switch codex
/switch claude
```

Switching preserves:

- the Matron conversation;
- the working directory, files, and Git state;
- one native session ID for Claude Code and one for Codex;
- provider-local model and usage state; and
- the bridge-visible user/assistant transcript.

The provider being switched to resumes its previous native session when one exists. On the next real user message, the bridge prepends a bounded transcript delta containing messages that provider has not seen. Switching does not create a synthetic agent turn.

Private reasoning, hidden provider context, pending tool state, and provider-specific UI state cannot be transferred. A switch is refused while a turn is running or queued, while a prompt/question is awaiting an answer, or while a plan decision is pending. Finish, interrupt, or dismiss that state first.

## Files, images, and voice notes

Matron journal media follows the same saved-file pipeline for both providers:

- text and voice-note transcriptions are sent as text;
- uploaded files and images are saved locally, including audio files marked with `as_file: true` in the media payload; and
- native Codex receives supported images as image inputs as well as saved-path annotations (legacy exec receives the path only).

Codex can inspect the saved file with its normal local tools when the sandbox permits it. Keep the conversation's working directory and file permissions accessible to the bridge service user.

## Current provider differences

| Capability | Claude Code | Codex backend |
|---|---|---|
| Bridge mode | Print or interactive PTY | Native app-server; legacy exec rollback |
| Native lifecycle | Long-lived CLI process | Persistent connection and thread; streams and native steering |
| `/mode` | Can switch print/interactive | Matron read-only Plan or Build; no terminal emulation |
| `/model` | Claude model aliases | Discovered Codex models, buttons, and config-default reset |
| `/effort` | Bridge command where supported | Model-specific reasoning levels; persisted for future turns |
| `--browser` / `--share` | Supported | Shared bridge extras and pinned file-viewer roots |
| Permission mode | Claude-specific bypass/auto settings | Native on-request cards; unknown requests and timeouts denied |
| `/mcp` | Live/configured status where available | Native MCP runtime/auth status |
| `/tools` | Lists tools when the CLI exposes them | Exact MCP inventory plus native-tool description |
| `/usage` | Tokens and bridge-reported cost | Native-thread token totals and actual context window; bridge totals as fallback |
| `/cost` | Monetary cost where reported | No invented monetary cost |
| `/limits` | Claude subscription limits | Account quota windows and reset times through app server |

Native subagent text is shown in linked child conversations with terminal outcomes and restart recovery. Closing/replacing the native connection marks unfinished child views interrupted; later collaboration events can rediscover those threads. The 64-child view limit applies to active children, with completed records pruned between turns. Arbitrary MCP schemas, secret-bearing native question forms, native TUI-only commands, and custom compaction instructions are not emulated. Secrets use the shared secure-input MCP flow; unsupported forms receive a visible refusal. `--model` on start/resume remains Claude-specific; Codex selects models using `/model`.

## Troubleshooting

### `Could not start Codex` or `spawn codex ENOENT`

The service cannot find the `codex` executable. Check the binary and PATH as the bridge service user:

```bash
command -v codex
codex --version
```

Global npm binaries are often available in an interactive shell but missing from systemd or launchd. Update the service PATH or install Codex somewhere already visible to the service, then restart it.

### Authentication failures

Check the cached login and a direct non-interactive turn as the bridge service user:

```bash
codex login status
codex exec --json "Reply with exactly: authenticated"
```

If those commands work only under another account, authenticate the actual service account. Do not solve this by copying credentials into the repository.

### A command is blocked or network access fails

First confirm `/mode` is not Plan and `CODEX_SANDBOX_MODE` is appropriate. In app-server mode Codex can request an approval card for GitHub/network and protected-path operations. In legacy exec mode it cannot. Setting `CODEX_NETWORK_ACCESS=true` (or `[sandbox_workspace_write] network_access = true` in Codex configuration) is an explicit, broader operator choice; it is not required for the approval-card path and does not by itself remove protected-path restrictions. Restart matron-bridge after changing `.env`, then restart/resume the conversation to apply the new backend. An already-running turn retains its original settings. External managed policies can still prohibit an operation.

### `/switch` is refused

Run `/status` and resolve the active state. Interrupt a running turn with `!esc`, let queued messages finish or cancel them, answer open questions, and finish or dismiss pending plans before switching.

### MCP tools are missing

Native Codex receives the bridge's `ask-user` tools and opted-in extras from `mcp-config.json`, in addition to local Codex servers. Use `/restart --browser` or `/restart --share` when needed. Plan mode deliberately disables MCP servers. Check `/mcp` and `/tools`; locally configured servers can also be checked with:

```bash
codex mcp list
```

If initialization fails, check the installed Codex CLI version and bridge service PATH. Keep `MATRON_CODEX_TRANSPORT=exec` only as a rollback: native controls and injected bridge MCP tools are unavailable there.

### A model override fails

Use a model ID available to the authenticated Codex account, or reset the conversation to the CLI default:

```text
/model default
```

Model selection is provider-local, so switching to Claude and back does not replace the saved Codex model choice.
