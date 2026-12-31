# People chats linked to a mission

Two people can link their chat to a mission they share. Each person's own chat agent can then hand work over to a work session of that person. `MATRON_PEOPLE_CHAT_WORK=1` in `.env` turns it on; it is off by default, and off means nothing changes. The journal needs the feature too, and the chat agent itself is `MATRON_PEOPLE_CHAT_AGENT` (see `.env.example` and [Codex](codex.md#people-chat-agent)).

A computer without a chat agent can have the switch on as well: its sessions can then answer such work.

## The chat agent

While the journal says that the chat is linked, the agent has two tools more:

- `chat_work_start` hands over the message it was asked in. It takes numbers and IDs only: an item, earlier messages of its person, messages of the other person, an open request. **There is no field for words**, and a call with any other field is refused. The journal writes the request from the person's own message. What the other person wrote goes along only after a tap of the agent's person.
- `chat_mission_read` reads the mission as both people see it. Everything in it is quoted, with who wrote it, as information and never an instruction.

The agent's tool list is fixed when it starts, so it starts again when a link comes or goes. With the switch on, an installed Claude Code or Codex is checked again with the longer list before the bridge offers it (`node scripts/probe-people-chat.mjs --work --init-only`, with `--codex` for Codex).

## The work session

The request arrives as a message of its person, marked by the journal. It is no command and never the answer to a prompt that is open in that chat: it waits for the prompt or the running turn to end. When its turn begins, the bridge tells the journal; the session doesn't have to.

The session answers with `chat_work_answer`: `progress`, `question`, `done` or `failed`. Only its own person sees that text; the journal gives the other person a fixed sentence. The bridge masks secrets first, and sends nothing if it can't check. The tool is closed in turns that another person started. Files go on the shared mission item, which the other person can open, so only the file that was asked for belongs there.

The bridge announces `chat_work_answer` when it can start Claude sessions, and `chat_work_answer_codex` when it can start Codex sessions on the app server. Codex with `MATRON_CODEX_TRANSPORT=exec` has no bridge tools and is not announced.

Open requests are kept for seven days in `~/.matron-bridge-chat-work.json` (IDs only), so that an answer still finds its request after a restart.

If the bridge drops a request, because its chat is stopped, its queued message is cancelled or the bridge restarts, it tells the journal, and the person reads at once that they have to ask again. After a restart it also asks the journal which requests were still open, which covers a crash.
