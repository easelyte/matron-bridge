// Idempotency keys for the two POST routes the journal accepts one on
// (spec 2026-09-10, "Idempotency"): POST /missions and POST /milestones.
//
// The key must be the SAME across a retry of the same call and DIFFERENT
// for a genuinely separate post, and the MCP tool layer gets no retry
// identity from the model — so it is derived from the call itself: the
// operation, the room, and the content, inside a ten-minute bucket. A tool
// call the harness retries lands in the same bucket with the same content
// and replays the existing row (a replay is a 200, and the journal emits no
// second transcript marker); the same milestone posted again an hour later
// is a new one. The trade is deliberate and bounded: a retry that straddles
// a bucket boundary duplicates once, and two identical posts inside ten
// minutes collapse into one.
import { createHash } from 'node:crypto';

const BUCKET_MS = 600_000;

export function missionIdemKey({ op, roomId, kind, title, body, name, mission, lane, now = Date.now() }) {
  const bucket = Math.floor(Number(now) / BUCKET_MS);
  const parts = [op, roomId, kind, title, body].map((v) => (typeof v === 'string' ? v : ''));
  // milestone_post to a named mission (spec 2026-09-30 §3): the same text
  // posted to two missions is two milestones. The part is appended only
  // when given, so every key minted without it is byte-identical to before.
  const named = mission === undefined || mission === null ? '' : `|m:${mission}`;
  // mission_start / mission_create with a short name: the same title under
  // another name is another call. Trimmed, as the handler sends it; appended
  // only when given, so keys minted without a name stay byte-identical.
  const short = typeof name === 'string' && name.trim() ? `|n:${name.trim()}` : '';
  // project_create with `lane: true`: the same title as a goal is another
  // project. Left out for a goal, which is what no `lane` makes.
  const asLane = lane === true ? '|l:1' : '';
  return createHash('sha256').update(`${parts.join('|')}${named}${short}${asLane}|${bucket}`).digest('hex');
}

// Idempotency key for the two item POST routes that mint/append:
// item_create and item_comment. Same derive-from-the-call strategy and ten-minute
// bucket as missionIdemKey — the MCP tool layer gets no retry identity from the
// model, so a harness-retried call lands in the same bucket with the same content
// and replays the existing row (a 200 with no duplicate item/comment and no
// re-notification) instead of minting a second item. The retry's attachment
// upload still happens first, so it can leave an orphaned blob.
//
// The key must be DISTINCT for any two genuinely-different mutations, or the
// journal's replay would silently return the first row and drop the second's
// fields (orphaning any attachment it uploaded). So it hashes EVERY semantic
// argument, not just kind/title/body: two creates that share a title but differ
// in attachments/labels/links/awaiting/position/supersedes/actions — or two comments that
// differ in attachments/awaiting, or target different items — get different keys.
//
// Encoding is a JSON array (length-safe): field values are quoted/escaped and
// structurally delimited, so distinct tuples like ["a|b","c"] and ["a","b|c"]
// cannot collide the way an unescaped `join('|')` would. Absent fields hash as
// null (distinct from an empty string a caller could pass explicitly).
export function itemIdemKey({ op, roomId, args = {}, now = Date.now() }) {
  const bucket = Math.floor(Number(now) / BUCKET_MS);
  const nn = (v) => (v === undefined ? null : v);
  const canonical = JSON.stringify([
    op, roomId, bucket,
    nn(args.kind), nn(args.title), nn(args.body), nn(args.id),
    nn(args.attachments), nn(args.labels), nn(args.links),
    nn(args.awaiting), nn(args.position), nn(args.supersedes), nn(args.on_behalf_of),
    // One-tap reply labels (upstream item actions): a refile that only adds or
    // changes buttons is a different mutation, not a replay.
    nn(args.actions),
    // Comment-only fields that change what the journal stores or asks for: a
    // re-send that adds a step-up, its subject or labels is not a replay.
    nn(args.step_up), nn(args.subject), nn(args.add_labels),
    // A multi-select question is a different ask from a one-tap one with the
    // same labels. Appended only when set, so every other key is unchanged.
    ...(args.multi_select === true ? ['multi_select'] : []),
    // So is one that recommends a different button, or explains it differently.
    ...(typeof args.recommended_action === 'string' && args.recommended_action.trim() ? [`recommended:${args.recommended_action.trim()}`, typeof args.recommended_reason === 'string' ? (args.recommended_reason.trim() || null) : null] : []),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}
