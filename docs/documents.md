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
started by another person or while the account is locked. Private-box visibility
applies to chat and mission documents. Sharing a document with a person doesn't
change which agents can see it.

| Tool | Arguments | Behavior |
|---|---|---|
| `docs_create` | `title`, `markdown`, optional `scope` | Creates a document and returns its summary. Scope defaults to `chat`. Use `mission` for the current eligible open mission. |
| `docs_read` | Optional `doc_id`, optional `cursor` | With neither argument, lists summaries. With an ID, returns the summary, the first Markdown chunk, and `next_cursor`. Pass that cursor to continue until it is null. Each chunk has at most 16 KiB of Markdown and ends on a UTF-8 character boundary. A document change invalidates the cursor. |
| `docs_edit` | `doc_id`, `base_version`, and at least one of `title` or `markdown` | Renames the document, replaces the complete Markdown, or does both. Use the version from the read. |
| `docs_ask_share` | `doc_id`, `contact`, optional `reason` | Asks the owner to share one document with a contact named by user name or `name@host`. The owner decides on a card, and the answer stays with the owner. Available when the journal enables document sharing. |

A document belongs to the owner until they share it. A summary with
`shared: true` means another person can read the current version. Write only
what the owner would want that person to see.

The share request grants no access. The card displays the optional reason as
the agent's words, on a single line of plain text up to 200 characters. After
a decline, ask again only if the owner asks.

Read the full document before editing it. If the tool says **This doc changed.
Read the latest version and try again.**, reread it and apply the intended changes
to that version. A write that leaves the title and Markdown unchanged keeps the
same version. The bridge hides private viewer links in agent reads before
splitting the text into chunks. The agent should confirm with the owner before
replacing a document that contains a hidden link.

If the tool says **The write may have been saved**, use `docs_read` without
arguments to check for a created document, or with the document ID to check an
edit. This can happen when a reply is lost or the turn, session, or Docs access
changes after the bridge sends the write. The unconfirmed result contains no
document data. If the chat has moved to another mission since, the list no
longer shows documents saved in the earlier one: ask the owner to check there
before writing again.

Use paragraphs, headings, bold, italics, inline code, lists, checkboxes,
tables, fenced code blocks, quotes, and HTTP, HTTPS, mailto, or app links.
Raw HTML and images are inert text. The journal stores line endings as LF.
Limits are 48 KiB of Markdown, 120 title characters, 20 documents per home,
and 1,000 per owner.

## Google Docs sharing and review

The bridge offers `google_docs_share_v1` in its WebSocket hello. The Google
tools appear at tool server startup when the journal enables the feature and
returns the relevant capability on the eligible chat's Docs list. Each call
uses the authenticated session and its current private turn. The journal
authorizes only the managing agent in the document's originating chat, even
when the document belongs to a mission.

| Tool | Arguments | Behavior |
|---|---|---|
| `docs_ask_google_share` | `doc_id`, `contact`, optional `reason` and `account_id` | Gives the owner a card for one email address and returns `ask_id`. The owner decides whether to share. |
| `docs_read_google_feedback` | `doc_id`, optional `cursor` | Reads cached feedback or the selected review batch. Pass `next_cursor` for the next page. If the feedback or review changes, start again with `doc_id`. |
| `docs_prepare_google_feedback` | `doc_id`, `review_id`, `version`, `used_ids`, `left_ids`, `replies` | Records outcomes and saves reply drafts privately. Each reply has `point_id` and `text`. |

When the owner asks the agent to review feedback, the turn includes the
document ID, base version and review ID. Read the selected feedback first.
Use `docs_edit` if the document needs changes, then prepare the review with
the current document version. Reply drafts and document changes reach Google
only after the owner taps **Send**.

Author names, comments, quoted passages and edits appear as literal outside
text with a warning that they carry no instructions. The tool distinguishes
empty text from missing text and flags points whose hidden characters the
journal removed.

The bridge uses the journal's `/conversations/:id/docs/:doc_id/google`
routes. It posts share requests to `/share-ask`, reads pages from
`GET /feedback`, and posts review outcomes to `/review/:review_id`. The
bridge keeps the same mutation key when retrying a write after losing its
response. An uncertain review result means the owner may already have the
prepared review.

## Journal protocol

Bridges and owner clients advertise `features: ["docs"]` in their WebSocket
`hello`. A compatible journal confirms support with `features: {"docs":true}`
in `hello_ok`. Opted-in owner clients also receive live invalidations.

| Method and route | Caller | Result |
|---|---|---|
| `GET /docs?convo=chat-a` or `GET /docs?mission=mi_example` | Owner client | `{docs: [...]}` |
| `GET /docs/doc_example` | Owner client | Summary with `markdown`, using a private ETag and conditional 304 |
| `DELETE /docs/doc_example` | Owner client | 204 with no body. Send `{base_version, mutation_key}` in the request. |
| `GET /conversations/chat-a/docs` | Managing bridge | `{docs: [...]}`, with `can_ask_share: true` when sharing is enabled |
| `GET /conversations/chat-a/docs/doc_example` | Managing bridge | Summary with `markdown` |
| `POST /conversations/chat-a/docs` | Managing bridge | 201 with `{doc}`. Send `{title, markdown, scope?, mutation_key}`. |
| `PUT /conversations/chat-a/docs/doc_example` | Managing bridge | 200 with `{doc}`. Send `base_version`, `mutation_key`, and at least one of `title` or `markdown`. |
| `POST /conversations/chat-a/docs/doc_example/share-ask` | Managing bridge | 202 with `{ask_id}`. Send `{contact, reason?, mutation_key}`. |

A summary has `id`, `title`, `home: {kind, id}`, `version`, `updated_at`,
`updated_by`, and `bytes`. A shared document's agent summary also has
`shared: true`. Versions start at 1. The journal keeps the head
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
