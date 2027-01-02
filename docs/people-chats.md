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

# Your own agent as a session

With `MATRON_PEOPLE_CHAT_SESSION=1` (and `MATRON_PEOPLE_CHAT_AGENT=1` for Claude, or `codex` for Codex), the journal can run a person's agent in a people chat as an ordinary session of theirs, with its skills, web, shell, files and connectors. Its conversation is hidden; the app draws its steps, questions and Stop inside the people chat, for that person alone. What follows describes Claude where it names a setting; [Codex](codex.md#session-behind-a-people-chat) does the same in its own way. A chat that has such a session never gets the chat agent above as well.

**What is different at the start.** The session works in `~/.matron-people-chats/<chat>`, which holds the other person's files too, so Claude is kept from taking one for instructions: `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` keeps out every `CLAUDE.md`, and `--setting-sources user` the skills, settings and hooks of that folder. The person's own skills load; their own global `CLAUDE.md` and memories don't. It always runs in print mode. It runs in auto mode, whatever the person's other chats do: Claude's own safety check then stands between the other person's words and a command. `MATRON_PEOPLE_CHAT_MODE=box` in `.env` gives it the permission mode of the other chats (`MATRON_PERMISSION_MODE`) instead, for a computer where that safety check doesn't run. The guard below asks in either mode. A restart or resume gives it all of this again. A week after the chat ends, the folder goes. No list to pick a folder or a session from offers it: not the folders for a new chat, not `/sessions` and `/resume`.

**Files that would give it instructions.** Before every start, resume and restart the bridge also looks at the real folder and at every folder above it. If one has `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `MATRON.md`, `.mcp.json`, a file in `.claude`, `.codex`, `.agents` or `.claude-plugin`, or if the chat's folder has a Git repository whose settings or hooks run something, the session doesn't start, and the chat names the file. With Codex that comes before every turn. What lies right in the home folder is the person's own and stays, as in the paragraph above, unless another user of the computer owns it or everybody may write it. Folders below the chat's folder don't count, as neither agent takes instructions from there: a repository the person's agent works on may have such files. The agent can't write one of these files to the top of the folder with its file tools.

**What it isn't told.** An ordinary session keeps records by itself: it looks through the tasks first, opens a mission, posts milestones, saves memories. Reading those makes a turn private, so in a people chat a plain answer would stay with its own person. The parts of `BRIDGE_CLAUDE.md` and `BRIDGE_CODEX.md` between `<!-- not-in-people-chats:start -->` and `<!-- not-in-people-chats:end -->`, and the notices block, are left out there, and the session is told to use those tools only when its person asks. So is what they say about `/restart --browser` and `--share`: where a chat allows only documents and files, a restart changes nothing, and the agent is told to say so instead. An instruction file of your own can use the same two lines. The tools stay. A session with a mission is still asked to bring its status up to date before it sleeps; nothing of that turn goes to the chat. A Codex chat that began before this keeps the instructions it began with.

**The check.** Before the bridge offers `people_chat_session`, it runs the installed CLI once with these options, in an empty throwaway home folder with a made-up key, against a model server inside the bridge, and reads what the CLI sends: nothing from planted instruction files, skills or hooks may be in it, and a call its hook leaves to the person must not run. It takes about a second and costs nothing. The version it passed for is kept in `people-chat-session-check.json` in the bridge's state folder; another version is checked before the next start. While that runs, a bridge whose last check passed keeps offering the feature, because the journal fails every open request of a computer that stops offering it; starts wait for the result. If the check fails or can't run, the bridge offers nothing and refuses to start such a session.

**A request.** What the person writes to their agent arrives as an ordinary message of theirs, with one line after it: the documents in the chat, and how many messages the other person wrote since. `chat_read` shows those, quoted, when the agent needs them. Commands, Stop and answers to questions work as in any chat. Text of the other person loses its hidden characters first.

**The answer.** The agent answers with `chat_post`; the result tells it who sees the message. Secrets are masked first, and nothing is sent if that can't be checked. A turn that posted nothing leaves its last words for its own person alone, once nothing it started still runs, or after about a minute. The answer to a request of the other person is addressed to them unless the agent says otherwise. When a turn holds more than one request, its posts answer them in the order they came, each once the agent has read it. One that Codex took into a running turn and never read gets a turn of its own, also when the session is restarted meanwhile, or no answer when its person stopped the turn. A post whose turn ends before it is sent is refused. Where files can go to another server by themselves (below), the agent's instructions also say that an answer is for both, unless its person asked for something for themselves or the answer would tell the other one something private, and that an image, a document or a file somebody asked for goes into the chat with a short line. What used something private stays with its person whatever the agent chooses. When auto mode could not check a command and refused it, the last words say that too, and the bridge's log names the switch. The bridge tells the journal when a request starts and how it ends (`done`, `failed`, `no_answer`), also after a lost connection.

**After a restart** the session carries on by itself. When it doesn't, such as after several restarts in a short time, the chat gets one card with "Carry on", and the request stays open until its person taps it or asks something else. The chat no longer says "Working" then, as in any other chat with that card. A request that still waited in the queue is lost, and the journal says so.

**The guard can't be switched off quietly.** It refuses a step whose path or command shows that it changes the bridge's folder, with the hooks in it, the services switched on or off for the computer (`~/.matron-bridge-integration-settings.json`), or the agents' settings (`~/.claude/settings.json`, `~/.claude.json`, `~/.codex/config.toml`, `hooks.json`). A command can hide that, and an emptied hook lets every call through. So the hook names each call to the bridge, and the bridge compares that with what the agent shows as run, sub-agents included. A step it was never asked about stops the session at once, the chat says why, and the check above runs again before the next start.

**What stays private.** Before every tool call, also one of a sub-agent, a hook asks the bridge; without an answer the call is blocked. When a turn used something private, everything it posts goes to its own person alone, who can show it on with a tap: memories, search, other chats and rooms, items, missions and projects, a document that isn't in this chat, a connector and its resources, or a file in the folders of the agents and the bridge (`~/.claude` except its skills and plugins, `~/.codex`, `~/.matron*`, other chats). So is a message of this chat that stayed with its person, once `chat_read` showed it. The model has no say in this.

The marks belong to the turn. A turn that runs while an earlier one still has something running has the marks of that one as well, to its own end. A document or a file made in a marked turn stays private in later turns, and marks a turn that reads or changes it. For files the bridge compares the time of their last change with those turns, in the chat's folders and the temporary folder. It is no wall: a shell command can reach private files, or copy a marked one, in ways its text doesn't show; a later turn may remember what an earlier one read; and files in ordinary work folders don't count.

**What asks every time**, on the ordinary permission card and without "Always allow": a connector call that sends or changes something, saving or deleting a memory, writing to another chat, sharing a mission, session, page or secret. Whether a connector call only reads is told by its name: it begins with search, list, get, read, fetch or find, and holds no word such as create or send. Any other name asks. Reading follows the rules of any chat.

**What asks after something private:** a change to a document somebody else can open, and a write to an item, mission or project that is shared. When the bridge can't tell whether it is shared, it asks; with a linked GitHub account it never can. What files a card of its own in every chat still does. Where `posts` is `ok`, such a change or write asks every time, and so does a change to a document in a post the other person doesn't see yet: its own person may be reading it before they tap.

**Documents.** `chat_post` takes the ids of the person's own Matron documents; the other person can then open and change them. A change goes to the document itself: no new card, no line in the chat. Its own person sees each save as a step (`docs_create`, `docs_edit`, `docs_shared_edit`, with the title), which ordinary chats leave out. If the other person saved first, the agent gets the newest text, makes its change on that and saves again, up to five times, and says nothing about it unless it still fails.

**Files.** The files of a request are saved in the session's download folder before its turn starts, and the turn names them; a voice note arrives as its words. Files in older messages and those of the other person are only named: `chat_file_get` saves one when the agent needs it. The bridge chooses the name on disk, so a `CLAUDE.md` or `AGENTS.md` from someone else is never saved as one. `chat_post` takes paths of files in the chat's folder or its downloads, no links, up to 50 MB each. If one looks like it holds a secret, the whole post goes to the agent's own person alone; if one can't be sent, nothing is.

**Files to another server.** When the other person is on another server (the chat's id begins with `fr_`), a file goes there only when its person has looked at it, or at once when the agent made it for them in this turn. The bridge says which these are, with `made: true` on a file of the post; the agent can't. The result tells the agent whether the other person gets the file (`files_cross`), or only once its person shows it (`why: "file"`).

A file counts as made when all of this holds:

- it lies in the chat's folder, or among the pictures Codex drew in this thread (`generated_images` in its folder, which `chat_post` takes as well); it is a plain file with one name, and it came or changed in this turn, which is on a request of its own person;
- the turn used nothing private, by the same guard that decides for the text of a post;
- no step of the turn named a file or folder of this computer outside the chat's folder. That goes by the paths a file tool was given, and by the paths written in a command and in the programs and pages in the folder that came or changed in this turn: whole ones, with `~` or `$HOME`, with `..`, after a `cd`, or the home folder by the name a language has for it. Only what exists counts. Programs and fonts of the system don't, nor does what the turn itself put into the temporary folder;
- it didn't come with the chat, and isn't a file its person sent;
- it is still the same file after the upload. The bridge reads it once, without following a link, and sends those bytes.

Everything else waits. Other old files in the folder don't matter. A link that leads outside counts as outside, and so does a file from a turn that used something private or named something outside: the session keeps the times of such turns (`peopleChat.outside`), so a later turn can't pass that file on under a new name. Writing over such a file names it too, so that waits as well; a new file doesn't.

- A program that puts a path together by itself isn't noticed.
- Nor is a path typed in parts into a program that already runs.
- A file that somebody else puts into the chat's folder while a turn runs counts as one of that turn.
- While something still runs that a private or outside turn started, no file counts; the bridge looks again at each post. A process that was cut loose from the agent is found by the folder it works in, on Linux only.
- A turn that a crash or restart cut off counts for nothing, and neither does the one that goes on with it.
- There is a limit to the looking: 5000 files in the folder, and 20 programs of 256 KB each that changed in the turn. Over it, the file waits. On Windows every file waits.

A file the other person sent from another server stays there until its person opens it. The agent only learns its name; the bridge never downloads it.

**Another agent on this computer.** A session of a chat belongs to the agent it began with. When `MATRON_PEOPLE_CHAT_AGENT` changes, the old one doesn't start again, as nothing checked it; the chat gets a new session.

**What the other person asks.** When the journal asked its person and they said yes, the other person's words arrive as a quote. They are never a command and never the answer to an open question: they wait for the running turn. No tool takes them for the person's own order, with one exception: the turn may change the documents of this chat that the other person lets them change.

Such a turn can do less than the person's own, to its very end: it has the document tools (`docs_create`, `docs_read`, `docs_edit`, `docs_shared_read`, `docs_shared_edit`) for documents that both can open in this chat and those it made on such a request, `chat_post` with the same documents, `chat_read`, `chat_file_get`, and with Claude the file tools that read, inside the chat's folder and among the files that came with its messages. Links are followed first. It writes no file. Every other call is refused with a reason the agent can pass on: commands, the web, connectors, sub-agents, skills, memories, items, other chats, other documents and files, and any tool the bridge doesn't know. Its own person's words never join such a turn, nor the other way round: they wait, also after "Send now". The limit is saved with the session. A turn that a restart or a usage limit cut off keeps it when it goes on by itself, also when the person wrote something in between, until nothing is left that would take it up. If their own turn was cut off as well, what the bridge carries on with by itself still has the limit. What they write never has it. A sub-agent the person's own turn left running keeps what that turn had.

**How much a turn may do** also depends on three limits, which the journal says in `GET /conversations/<convo>/chat` and with each request (`people_chat_work`), as `limits: {own, theirs, posts}`:

| | | |
|---|---|---|
| `own`: the person's own request | `anything` | everything |
| | `asks` | everything; a card comes first for some of it, as below |
| | `files` | documents, and reading the chat's files, as above; also the documents its own requests made here |
| `theirs`: the other person's, after a yes | `files` | documents, and reading the chat's files, as above |
| | `never` | refused |
| `posts`: what is meant for both | `itself` | crosses by itself |
| | `ok` | `chat_post` is for its own person, who shows it with a tap; a card comes first for a change to a document the other person can open |

Beside them is `level`: `open` is `anything`, `files`, `itself`; `careful` has `asks` instead of `anything`; `strict` is `files`, `never`, `ok`. The bridge goes by `limits` when all three are there and known, else by `level`, else it is `strict`.

**At `asks`** a card comes first for:

- a command, the web, a connector that may change something, and a sub-agent that runs in the cloud, where the guard isn't asked;
- writing a file outside the chat's folder, also with a patch of Codex; links are followed first;
- a comment on an item that another session made, or whose session isn't known: it starts a turn there. The session's own items go without one;
- each of the bridge's own tools that isn't in this list. These go without a card: all that only read; `docs_create`, `docs_edit`, `docs_shared_edit`, `chat_post`; `item_create`, `item_comment`, `item_close`, `item_reopen`, `item_reorder`, `item_move`, `milestone_post`, `mission_start`, `mission_create`, `mission_join`, `mission_leave`, `mission_update`, `mission_status`, `mission_close`, `project_create`, `project_update`, `project_status`, unless they are about something another person shared (`shared_by`); `reminder_create`, `reminder_cancel`, `unseen_flag`, `compact_self`, `send_attachment`, `show_file`; and those that show a card of their own (`request_secret`, `permission_request`, `docs_ask_share`, `docs_ask_google_share`);
- any other tool the bridge doesn't know.

Claude's `SendMessage` asks at every level, as `agent_chat_send` does, because it reaches the person's other Claude sessions too. Words for a sub-agent this session started go without a card.

The bridge asks the journal before every step (`GET …/chat?docs=own`, which needs no other journal). What counts is the strictest, part by part, of its first answer in this turn, its answer now, and what came with every request that is still open. So less counts at once, also for a card answered late, and more counts from the next turn on. A question asked with other limits than the running turn has, in any of the three, never joins it: it waits for the next one. For as long as something an earlier turn started still runs, the limits of that turn count as well, and so do the last turn's in one that begins by itself. A step Codex takes without asking a hook (its own web search, words typed into a running command) ends the turn if the chat doesn't allow it any more. While the journal doesn't answer, also not on a second try two seconds later, the first answer stands for what only reads, and everything else is refused; without a first answer it is `strict`. A card answered with yes meanwhile stays answered, and counts once the journal can say what the chat allows. The journal also says which requests are still open (`work`): one of the other person that isn't among them has no yes any more, so it doesn't start, and a running one gets nothing further. The agent can't set them, and nothing in the bridge's configuration does. The bridge says that it keeps to them with the features `people_chat_levels` and `people_chat_limits`, next to the one for the session; the journal gives a chat to no bridge without the first, and only `open` or `strict` to one without the second.


An `@` in the other person's words, in a title or in a file name is written as `＠`: Claude would put the file behind it into the turn without asking the guard.
