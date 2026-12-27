# Documents

Docs hold Markdown that an agent writes for the owner. Every document has a
permanent home, either its chat or the chat's current open mission at creation.
An eligible chat's list includes its own documents and those of its current
eligible mission, newest edit first.

## Agent tools

Claude Code and Codex app-server sessions get the Docs tools when the journal
announces support and confirms access to the chat at tool server startup.
Detached sessions spawned by another agent use their own chat. The bridge
rechecks an initial journal 404 once during startup to give the journal time
to register the new chat.
Restart the session if it started before Docs became available. Each call
uses the authenticated session's conversation and checks current eligibility.
Docs are unavailable in Coordinator, system, inbound, integration, child,
agent-room, person-room, and federated-room conversations, and in turns
started by another person. Private-box visibility applies to chat and mission
documents.

| Tool | Arguments | Behavior |
|---|---|---|
| `docs_create` | `title`, `markdown`, optional `scope` | Creates a document and returns its summary. Scope defaults to `chat`. Use `mission` for the current eligible open mission. |
| `docs_read` | Optional `doc_id`, optional `cursor` | With neither argument, lists summaries. With an ID, returns the summary, the first Markdown chunk, and `next_cursor`. Pass that cursor to continue until it is null. Each chunk has at most 16 KiB of Markdown and ends on a UTF-8 character boundary. A document change invalidates the cursor. |
| `docs_edit` | `doc_id`, `base_version`, and at least one of `title` or `markdown` | Renames the document, replaces the complete Markdown, or does both. Use the version from the read. |

Read the full document before editing it. If the tool says **This doc changed.
Read the latest version and try again.**, reread it and apply the intended changes
to that version. A write that leaves the title and Markdown unchanged keeps the
same version. The bridge hides private viewer links in agent reads before
splitting the text into chunks. The agent should confirm with the owner before
replacing a document that contains a hidden link.

If the tool says **The write may have been saved**, use `docs_read` without arguments to check for a created
document, or with the document ID to check an edit. This can happen when a
reply is lost or the turn, session, or Docs access changes after the bridge
sends the write. The unconfirmed result contains no document data. If the chat
has moved to another mission since, the list no longer shows documents saved in
the earlier one: ask the owner to check there before writing again.

Use paragraphs, headings, bold, italics, inline code, lists, checkboxes,
tables, fenced code blocks, quotes, and HTTP, HTTPS, mailto, or app links.
Raw HTML and images are inert text. The journal stores line endings as LF.
Limits are 48 KiB of Markdown, 120 title characters, 20 documents per home,
and 1,000 per owner.

## Journal protocol

Bridges and owner clients advertise `features: ["docs"]` in their WebSocket
`hello`. A compatible journal confirms support with `features: {"docs":true}`
in `hello_ok`. Opted-in owner clients also receive live invalidations.

| Method and route | Caller | Result |
|---|---|---|
| `GET /docs?convo=chat-a` or `GET /docs?mission=mi_example` | Owner client | `{docs: [...]}` |
| `GET /docs/doc_example` | Owner client | Summary with `markdown`, using a private ETag and conditional 304 |
| `DELETE /docs/doc_example` | Owner client | 204 with no body. Send `{base_version, mutation_key}` in the request. |
| `GET /conversations/chat-a/docs` | Managing bridge | `{docs: [...]}` |
| `GET /conversations/chat-a/docs/doc_example` | Managing bridge | Summary with `markdown` |
| `POST /conversations/chat-a/docs` | Managing bridge | 201 with `{doc}`. Send `{title, markdown, scope?, mutation_key}`. |
| `PUT /conversations/chat-a/docs/doc_example` | Managing bridge | 200 with `{doc}`. Send `base_version`, `mutation_key`, and at least one of `title` or `markdown`. |

A summary has `id`, `title`, `home: {kind, id}`, `version`, `updated_at`,
`updated_by`, and `bytes`. Versions start at 1. The journal keeps the head
and trims earlier versions on writes to 50 entries, 1 MiB, and 90 days.

Missing and inaccessible resources both return 404. Invalid input returns 400
with a plain reason. Caps return 413 with `{error, limit}`. A stale write
returns 409 with `{error: "stale_version", current_version}`. Reusing a mutation
key with a different payload returns 409 with `{error: "mutation_key_reused"}`.
Mutation outcomes are retained for seven days, up to 5,000 per owner. The bridge
generates one mutation key per write and uses the same key and payload for a
transport retry. The journal checks authority again before replaying an outcome.

A real change sends a capable owner client an ephemeral frame. The client
refetches the affected list or document.

```json
{"kind":"docs","op":"changed","doc_id":"doc_example","version":2,"home":{"kind":"chat","id":"chat-a"}}
```

On delete the frame includes `"deleted": true`. Document contents and counts
stay out of shared mission views, search, feeds, exports, and notifications.
