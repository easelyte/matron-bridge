import { protectOutboundHandlers } from './outbound-redaction.js';
import path from 'node:path';
// Loopback handlers behind the item_* MCP tools (spec: Agent tools).
// HTTP-agnostic, same {status, body} contract as lib/agent-chat.js and
// lib/send-attachment.js; index.js mounts them with respondAgentChatRoute.
import { reservedLabelIn, reservedLabelError } from './reserved-labels.js';
import { rewriteLocalImageRefs, localizeAttachmentRefs, defaultResolveRealPath, resolveTyped, findImageRefs, isLocalTarget, ATTACHMENTS_MAX } from './item-inline-images.js';
import { createLimiter } from './concurrency.js';
import { tapAgrees } from './items-approval.js';

const KINDS = new Set(['task', 'question', 'decision', 'notice']);
// A notice (something the user reads but does not decide) carries the
// journal's built-in Seen button and nothing else; the journal refuses any
// other actions with a terse invalid_actions, so say why here.
const NOTICE_ACTIONS = ['Seen'];
const RESOLUTIONS = new Set(['done', 'answered', 'decided', 'reversed', 'cancelled']);
const AWAITING = new Set(['user', 'agent']);
const TITLE_MAX = 200;
const BODY_MAX = 32768;
const LABEL_MAX = 40;
// Mirrors the journal's item field limits (src/items.js). Labels and links are
// checked here before any attachment is uploaded: a journal 400 after the upload
// would leave the blob unreferenced.
const LABELS_MAX = 50;
const LINKS_MAX = 50;
const URL_MAX = 2048;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ACTIONS_MAX = 4;
const ACTION_MAX = 40;
// A multi-select question (multi_select: true) lists its labels as tick-box
// rows, so it may offer more of them, and longer ones.
const MULTI_ACTIONS_MAX = 12;
const MULTI_ACTION_MAX = 80;
// recommended_reason: the one line shown under the buttons (journal limit).
const RECOMMENDED_REASON_MAX = 120;
const RECOMMENDATION_DROPPED = 'journal did not store the recommendation; buttons posted without it';
const MAX_CONCURRENT_UPLOADS = 4;

// `list` and `create` address the collection, not an item: there is no id in
// the path, so a 404 cannot mean "no such item" — it can only mean the journal
// has no /items route at all. Say which upgrade is missing, or the model reads
// a bare "not found" as an empty backlog and files nothing.
const NO_ITEMS_ROUTES = 'this journal deployment does not have the /items routes yet — deploy the journal update (matron-journal PR #73)';

const bad = (error) => ({ status: 400, body: { error } });

const HANDOVER_NOTE_MAX = 2000;
// The journal's handover refusals, as the next step for the model.
const HANDOVER_ERRORS = {
  not_owner: 'only the conversation that owns this item, or the Coordinator, can offer it or take an offer back',
  not_target: 'the pending offer of this item is to another conversation, not this one',
  no_offer: 'there is no pending offer of this item to accept, decline or withdraw',
  same_owner: 'that conversation already owns this item',
  privacy_mismatch: 'a handover cannot move an item between a private box and an ordinary one',
  item_closed: 'the item is closed — item_reopen it first if it still needs work',
  consent_item: 'a consent card cannot be handed over',
  handover_settled: 'that offer has already been settled',
};
const NO_HANDOVER_ROUTES = 'not found — either the item or the target conversation does not exist, or this journal deployment does not have item handover yet';
function handoverResult(r) {
  const out = passthrough(r);
  const code = out.body?.error;
  if (typeof code === 'string' && HANDOVER_ERRORS[code]) return { status: out.status, body: { ...out.body, error: HANDOVER_ERRORS[code] } };
  if (out.status === 404) return { status: 404, body: { error: NO_HANDOVER_ROUTES } };
  return out;
}

function passthrough(r) {
  if (r.status === 0) return { status: 502, body: { error: 'journal unreachable' } };
  return { status: r.status, body: r.data };
}

// passthrough for the two collection routes — see NO_ITEMS_ROUTES.
function passthroughCollection(r) {
  const out = passthrough(r);
  if (out.status === 404) return { status: 404, body: { error: NO_ITEMS_ROUTES } };
  return out;
}

const ADD_LABELS_MAX = 10;


// A step-up subject (journal: "Approval keys", Subject): a flat object of at
// most 12 keys, every key and value a string of at most 200 characters. The
// user is shown it verbatim and signs over it, so it goes to the journal
// unchanged; checked here only so a bad one gets a sentence, not the
// journal's terse invalid_subject.
const SUBJECT_KEYS_MAX = 12;
const SUBJECT_STR_MAX = 200;
function validSubject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  if (entries.length > SUBJECT_KEYS_MAX) return false;
  return entries.every(([k, val]) => k.length <= SUBJECT_STR_MAX && typeof val === 'string' && val.length <= SUBJECT_STR_MAX);
}
const SUBJECT_ERROR = `subject must be a flat object of at most ${SUBJECT_KEYS_MAX} keys whose values are strings of at most ${SUBJECT_STR_MAX} characters (write numbers and booleans as strings)`;

// step_up / subject on a create or a comment -> {ok, fields} to merge into
// the journal body. `forced` is the box-wide default (MATRON_STEP_UP_ALL):
// it marks the write when the caller did not, where a mark is allowed.
function stepUpFields(data, { allowed, forced, notAllowed }) {
  if (data.step_up !== undefined && typeof data.step_up !== 'boolean') return { ok: false, err: bad('step_up must be true or false') };
  if (data.subject !== undefined && !validSubject(data.subject)) return { ok: false, err: bad(SUBJECT_ERROR) };
  if (data.step_up === true && !allowed) return { ok: false, err: bad(notAllowed) };
  if (data.subject !== undefined && data.step_up !== true) return { ok: false, err: bad('subject needs step_up: true (it is what the user signs)') };
  const fields = {};
  // The box-wide default is the operator's: an agent cannot lower it.
  if (data.step_up === true || (forced && allowed)) fields.step_up = true;
  else if (data.step_up === false) fields.step_up = false;
  if (data.subject !== undefined) fields.subject = data.subject;
  return { ok: true, fields };
}

// awaiting is nullable (null clears the waiting state), so undefined is the
// only "not provided" sentinel — distinguish it from null explicitly rather
// than with a falsy check.
function validAwaiting(v) {
  return v === null || AWAITING.has(v);
}

// saveAttachments: async (session, attachments) -> attachments with `path`
// on each downloaded file (lib/item-attachments.js). Optional; without it
// item_get shows attachment names only. resolveRealPath: async (session,
// path) -> real absolute path or null (lib/item-inline-images.js); injected
// for tests.
export function createItemsHandlers({ sessions, journalConvoIdFor, client, uploadLocalFile, checkLocalFile = null, saveAttachments = null, resolveRealPath = defaultResolveRealPath, stepUpAll = false, verifyTap = null, saveApproval = null, redact, numbers = null }) {
  function callerSession(data) {
    const roomId = data?.roomId;
    if (!roomId || typeof roomId !== 'string') return { err: bad('roomId is required') };
    const session = sessions.get(roomId);
    if (!session) return { err: { status: 404, body: { error: `no active session for chat ${roomId}` } } };
    const convoId = journalConvoIdFor(session);
    if (!convoId) return { err: { status: 409, body: { error: 'journal conversation not established yet — try again shortly' } } };
    return { session, convoId };
  }

  async function uploadAll(session, paths, guard, upload) {
    if (paths === undefined) return { ok: true, attachments: [] };
    if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string' || !p)) return { ok: false, err: bad('attachments must be an array of file paths') };
    if (paths.length > ATTACHMENTS_MAX) return { ok: false, err: bad(`at most ${ATTACHMENTS_MAX} attachments`) };
    // A path that can't be uploaded refuses the whole write, so find one before
    // any upload starts: the others would leave blobs nothing refers to.
    if (checkLocalFile) {
      const checks = await Promise.all(paths.map((p) => checkLocalFile(session, p)));
      const badPath = checks.find((r) => !r.ok);
      if (badPath) return { ok: false, err: { status: badPath.status, body: badPath.body } };
      for (const file of checks) guard.text(file.name);
    } else {
      for (const p of paths) guard.text(path.basename(await resolveRealPath(session, p) || p));
    }
    // Each file uploads on its own; `attachments` stays in the order listed,
    // which the inline-image rewrite relies on. A failure stops the files not
    // yet started, since the whole write is about to be refused, and the
    // earliest failure in the list is the one reported.
    const limit = createLimiter(MAX_CONCURRENT_UPLOADS);
    let failed = false;
    const results = await Promise.all(paths.map((p) => limit(async () => {
      if (failed) return null;
      const r = await upload(session, p);
      if (!r.ok) failed = true;
      return r;
    })));
    const refused = results.find((r) => r && !r.ok);
    if (refused) return { ok: false, err: { status: refused.status, body: refused.body } };
    return { ok: true, attachments: results.map((r) => ({ blob_ref: r.media.blob_ref, mime: r.media.mime, name: r.media.name, size: r.media.size })) };
  }

  // Upload the listed files, then point the body's local image refs at them
  // (and upload any referenced file the agent forgot to list) — inline
  // images, lib/item-inline-images.js. `warnings` never fail the write; the
  // caller hands them back in the tool result as image_warnings.
  async function prepare(session, paths, text, guard) {
    // Preflight the whole body before any upload, but resolve image targets
    // from the original text. Paths are local inputs, not published labels.
    const maskedBody = guard.text(text);
    const localRefs = findImageRefs(text).filter((ref) => isLocalTarget(ref.target));
    if (!localRefs.length && typeof maskedBody === 'string' && maskedBody.length > BODY_MAX) {
      return { ok: false, err: bad(`body is over ${BODY_MAX} characters after secret masking`) };
    }
    // Check implicit attachments too, before any listed file is uploaded.
    // Resolve aliases and URL encoding while keeping the actual path intact.
    for (const ref of localRefs) {
      const real = await resolveTyped(resolveRealPath, session, ref.target);
      if (real) guard.text(path.basename(real));
    }
    const upload = async (session, p) => {
      const result = await uploadLocalFile(session, p, { redactName: guard.text });
      if (!result.ok) return result;
      return { ...result, media: { ...result.media, name: guard.text(result.media.name) } };
    };
    const up = await uploadAll(session, paths, guard, upload);
    if (!up.ok) return up;
    if (typeof text !== 'string') return { ok: true, attachments: up.attachments, body: text, warnings: [] };
    const rw = await rewriteLocalImageRefs({
      session, body: text, listedPaths: paths ?? [], attachments: up.attachments,
      upload, resolveRealPath,
    });
    const body = guard.text(rw.body);
    if (body.length > BODY_MAX) return { ok: false, err: bad(`body is over ${BODY_MAX} characters once image references are rewritten`) };
    return { ok: true, attachments: rw.attachments, body, warnings: rw.warnings };
  }

  const withWarnings = (r, warnings) => (warnings.length && r.body && typeof r.body === 'object' ? { ...r, body: { ...r.body, image_warnings: warnings } } : r);

  const optStr = (v, name, max) => {
    if (v === undefined) return { ok: true };
    if (typeof v !== 'string' || v.length > max) return { ok: false, err: bad(`${name} must be a string of at most ${max} characters`) };
    return { ok: true };
  };

  const requireId = (data) => (typeof data.id === 'string' && data.id) || Number.isInteger(data.id) ? { ok: true } : { ok: false, err: bad('id is required') };

  // Whether prepare() may upload a blob: listed attachments, or a local image
  // reference in the body (conservative; it may still resolve to nothing).
  const willUpload = (data) => (Array.isArray(data.attachments) && data.attachments.length > 0)
    || (typeof data.body === 'string' && findImageRefs(data.body).some((r) => isLocalTarget(r.target)));

  const optLabels = (v) => {
    if (v === undefined) return { ok: true };
    const err = { ok: false, err: bad(`labels must be an array of at most ${LABELS_MAX} non-empty strings of at most ${LABEL_MAX} characters`) };
    if (!Array.isArray(v) || v.length > LABELS_MAX) return err;
    for (const l of v) {
      if (typeof l !== 'string' || !l.trim() || l.trim().length > LABEL_MAX) return err;
    }
    return { ok: true };
  };

  const optLinks = (v) => {
    if (v === undefined) return { ok: true };
    const err = { ok: false, err: bad(`links must be an array of at most ${LINKS_MAX} { url } objects, each url an http(s) or matron string of at most ${URL_MAX} characters and an optional title string of at most ${TITLE_MAX} characters`) };
    if (!Array.isArray(v) || v.length > LINKS_MAX) return err;
    for (const l of v) {
      if (!isPlainObject(l) || typeof l.url !== 'string' || l.url.length > URL_MAX || !/^(https?|matron):\/\//i.test(l.url)) return err;
      if (l.title !== undefined && (typeof l.title !== 'string' || l.title.length > TITLE_MAX)) return err;
    }
    return { ok: true };
  };

  // Same shape the journal enforces (item-actions-contract: 0–4 entries,
  // each trimmed to 1–40 chars, no newlines/control chars, case-insensitively
  // unique) — checked here too so a bad call gets a specific reason instead
  // of the journal's terse `invalid_actions`. Returns the trimmed labels the
  // journal should store, not the caller's raw strings.
  function validActions(v, { multi = false } = {}) {
    const max = multi ? MULTI_ACTIONS_MAX : ACTIONS_MAX;
    const labelMax = multi ? MULTI_ACTION_MAX : ACTION_MAX;
    if (!Array.isArray(v)) return { ok: false, err: bad('actions must be an array of strings') };
    if (v.length > max) return { ok: false, err: bad(multi ? `actions allows at most ${max} entries with multi_select` : `actions allows at most ${max} entries (up to ${MULTI_ACTIONS_MAX} with multi_select: true)`) };
    const trimmed = [];
    const seen = new Set();
    for (const raw of v) {
      if (typeof raw !== 'string') return { ok: false, err: bad('each action must be a string') };
      // \p{Cc} catches ASCII/C1 control chars (incl. \x00-\x1f, \x7f); \p{Zl}/\p{Zp}
      // catch U+2028/U+2029, which read as line breaks in rendered text (item_get,
      // the 📌 turn) just like \n does, but a plain \x00-\x1f check would miss them.
      if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw)) return { ok: false, err: bad('actions cannot contain newlines or control characters') };
      const t = raw.trim();
      if (!t || t.length > labelMax) return { ok: false, err: bad(multi ? `each action must be 1-${labelMax} characters` : `each action must be 1-${labelMax} characters (up to ${MULTI_ACTION_MAX} with multi_select: true)`) };
      const key = t.toLowerCase();
      if (seen.has(key)) return { ok: false, err: bad('actions must be unique') };
      seen.add(key);
      trimmed.push(t);
    }
    return { ok: true, actions: trimmed };
  }

  // The bridge has already checked every multi-select rule, so a journal's
  // terse invalid_actions on such a write means it predates multi-select
  // and still holds the one-tap limits: say that instead.
  function oldJournalRefusal(multi, r) {
    if (!multi || r?.status !== 400 || r.body?.error !== 'invalid_actions') return r;
    return { status: 400, body: { error: `this journal deployment does not support multi_select yet (it allows at most ${ACTIONS_MAX} one-tap labels of ${ACTION_MAX} characters) — ask with one-tap actions, or in words` } };
  }

  // multi_select: the user ticks any of the labels and sends them together.
  // It describes the actions it comes with, and a signed tap signs one
  // label, so it needs actions and cannot be step_up.
  function multiSelectOf(data, actions) {
    if (data.multi_select === undefined || data.multi_select === false) return { ok: true, multi: false };
    if (data.multi_select !== true) return { ok: false, err: bad('multi_select must be true or false') };
    if (!actions || actions.length === 0) return { ok: false, err: bad('multi_select needs actions: the labels the user can tick') };
    if (data.step_up === true) return { ok: false, err: bad('multi_select cannot be combined with step_up yet: a signed tap confirms one label') };
    return { ok: true, multi: true };
  }

  // recommended_action: the one of the offered labels the agent would pick,
  // which the apps draw as the primary button; recommended_reason an
  // optional one line shown under the buttons. The label must equal one of
  // this write's (trimmed) actions; a multi-select question has no buttons
  // to highlight. Returns the fields to send, none when there is no
  // recommendation.
  function recommendationOf(data, actions, { multi = false } = {}) {
    const ra = data.recommended_action;
    const rr = data.recommended_reason;
    const label = typeof ra === 'string' ? ra.trim() : '';
    if (ra !== undefined && ra !== null && typeof ra !== 'string') return { ok: false, err: bad('recommended_action must be a string: one of actions') };
    const reason = typeof rr === 'string' ? rr.trim() : '';
    if (rr !== undefined && rr !== null && typeof rr !== 'string') return { ok: false, err: bad('recommended_reason must be a string') };
    if (!label) {
      if (reason) return { ok: false, err: bad('recommended_reason needs recommended_action: the label it explains') };
      return { ok: true, fields: {} };
    }
    if (!actions || actions.length === 0) return { ok: false, err: bad('recommended_action needs actions: it names one of them') };
    if (multi) return { ok: false, err: bad('recommended_action is for one-tap buttons, not a multi_select question') };
    if (!actions.includes(label)) return { ok: false, err: bad(`recommended_action must equal one of actions (${actions.map((a) => `"${a}"`).join(', ')})`) };
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(reason) || reason.length > RECOMMENDED_REASON_MAX) return { ok: false, err: bad(`recommended_reason must be one line of at most ${RECOMMENDED_REASON_MAX} characters`) };
    return { ok: true, fields: { recommended_action: label, ...(reason ? { recommended_reason: reason } : {}) } };
  }

  const handlers = {
    async create(data, guard) {
      const { err, session, convoId } = callerSession(data);
      if (err) return err;
      if (!KINDS.has(data.kind)) return bad("kind must be 'task', 'question', 'decision' or 'notice'");
      if (typeof data.title !== 'string' || !data.title.trim() || data.title.trim().length > TITLE_MAX) return bad(`title is required (at most ${TITLE_MAX} characters)`);
      const b = optStr(data.body, 'body', BODY_MAX); if (!b.ok) return b.err;
      if (data.awaiting !== undefined && !validAwaiting(data.awaiting)) return bad("awaiting must be 'user', 'agent' or null");
      if (data.position !== undefined && data.position !== 'top' && data.position !== 'bottom') return bad("position must be 'top' or 'bottom'");
      if (data.on_behalf_of !== undefined && data.on_behalf_of !== 'user') return bad("on_behalf_of may only be 'user'");
      let actions;
      if (data.actions !== undefined) {
        const va = validActions(data.actions, { multi: data.multi_select === true }); if (!va.ok) return va.err;
        actions = va.actions;
        if (data.kind === 'notice' && (actions.length !== 1 || actions[0] !== NOTICE_ACTIONS[0])) {
          return bad('a notice comes with its own Seen button — leave actions out');
        }
      }
      if (data.kind === 'notice' && data.multi_select === true) return bad('a notice comes with its own Seen button — multi_select is for questions');
      const ms = multiSelectOf(data, actions); if (!ms.ok) return ms.err;
      if (data.kind === 'notice' && typeof data.recommended_action === 'string' && data.recommended_action.trim()) return bad('a notice comes with its own Seen button — recommended_action is for questions');
      const rec = recommendationOf(data, actions, { multi: ms.multi }); if (!rec.ok) return rec.err;
      // step_up: the user must confirm the tap with their device key. A
      // notice has only its Seen button, nothing to sign; the box-wide
      // default marks questions only.
      const su = stepUpFields(data, {
        allowed: data.kind !== 'notice',
        // The box-wide default cannot mark a multi-select question: it has
        // no single label to sign.
        forced: stepUpAll && data.kind === 'question' && !ms.multi,
        notAllowed: 'a notice cannot be step_up: its one button is an acknowledgement, with nothing to sign',
      });
      if (!su.ok) return su.err;
      // Everything the journal would 400 on is checked before the upload, so a
      // rejected item leaves no orphaned blob.
      const lbl = optLabels(data.labels); if (!lbl.ok) return lbl.err;
      const reserved = reservedLabelIn(data.labels);
      if (reserved !== null) return bad(reservedLabelError(reserved));
      const lnk = optLinks(data.links); if (!lnk.ok) return lnk.err;
      // supersedes must exist, which only the journal can say. When prepare()
      // will upload anything (listed attachments or local images referenced in
      // the body), ask first; with nothing to upload a 400 orphans nothing.
      if (data.supersedes !== undefined && willUpload(data)) {
        const chk = await client.get(data.supersedes);
        if (chk.status !== 200) {
          return chk.status === 404
            ? bad(`supersedes item ${data.supersedes} not found`)
            : { status: chk.status || 502, body: chk.data };
        }
      }
      const up = await prepare(session, data.attachments, data.body, guard);
      if (!up.ok) return up.err;
      const body = { kind: data.kind, title: data.title.trim(), convo_id: convoId, ...su.fields };
      if (data.body !== undefined) body.body = up.body;
      if (data.labels !== undefined) body.labels = data.labels;
      if (data.links !== undefined) body.links = data.links;
      if (actions !== undefined) body.actions = actions;
      if (ms.multi) body.multi_select = true;
      Object.assign(body, rec.fields);
      if (up.attachments.length) body.attachments = up.attachments;
      if (data.awaiting !== undefined) body.awaiting = data.awaiting;
      if (data.position !== undefined) body.position = data.position;
      if (data.supersedes !== undefined) body.supersedes = data.supersedes;
      if (data.on_behalf_of !== undefined) body.on_behalf_of = data.on_behalf_of;
      const created = oldJournalRefusal(ms.multi, passthroughCollection(await client.create(body, { idemKey: typeof data.idem_key === 'string' ? data.idem_key : null })));
      // A journal from before multi-select ignores the flag and stores
      // one-tap buttons: say so, so the agent does not wait for several.
      if (ms.multi && (created.status === 200 || created.status === 201) && created.body?.item && created.body.item.multi_select !== true) {
        created.body = { ...created.body, multi_select_error: 'this journal deployment does not support multi_select yet — the user got one-tap buttons and can pick only one' };
      }
      // A journal from before recommended_action stores the buttons and drops it: say so.
      if (rec.fields.recommended_action && (created.status === 200 || created.status === 201) && created.body?.item && created.body.item.recommended_action !== rec.fields.recommended_action) {
        created.body = { ...created.body, recommended_error: RECOMMENDATION_DROPPED };
      }
      return withWarnings(created, up.warnings);
    },

    async list(data) {
      const { err, convoId } = callerSession(data);
      if (err) return err;
      const scope = data.scope ?? 'convo';
      if (scope !== 'convo' && scope !== 'all') return bad("scope must be 'convo' or 'all'");
      const state = data.state ?? 'open';
      if (state !== 'open' && state !== 'closed' && state !== 'any') return bad("state must be 'open', 'closed' or 'any'");
      if (data.kind !== undefined && !KINDS.has(data.kind)) return bad('kind is invalid');
      if (data.awaiting !== undefined && !AWAITING.has(data.awaiting)) return bad('awaiting is invalid');
      const lb = optStr(data.label, 'label', LABEL_MAX); if (!lb.ok) return lb.err;
      return passthroughCollection(await client.list({
        convo: scope === 'convo' ? convoId : undefined,
        kind: data.kind, state: state === 'any' ? undefined : state, awaiting: data.awaiting,
        label: data.label, since: data.since,
        // `rank` is the backlog's own order — what the user dragged it into,
        // and the right answer to "what should I do next". But `since` asks a
        // different question ("what changed while I was away"), and rank would
        // answer it with the oldest untouched item first; sort those by
        // recency instead.
        sort: data.since ? 'updated' : 'rank',
        limit: data.limit, cursor: data.cursor,
      }));
    },

    async get(data) {
      const { err, session } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      const r = passthrough(await client.get(data.id));
      // The mission the item is on, when this session can see it
      // (lib/number-hint.js).
      const onMission = r.status === 200 && r.body?.item ? await numbers?.missionOf(r.body.item) : null;
      if (onMission) r.body = { ...r.body, on_mission: onMission };
      if (r.status !== 200 || (typeof saveAttachments !== 'function' && typeof verifyTap !== 'function' && typeof saveApproval !== 'function') || !r.body || typeof r.body !== 'object') return r;
      // Download the item's and the thread's file attachments so the
      // rendering can name their paths, and point each inline image ref
      // (attachment:<blob_ref>) at the downloaded file. Fail-open per
      // body/comment: a download problem shows the attachment as a name and
      // leaves its ref as stored, never fails the read.
      const localize = async (entry) => {
        if (typeof saveAttachments !== 'function' || !entry || typeof entry !== 'object' || !Array.isArray(entry.attachments) || !entry.attachments.length) return entry;
        try {
          const attachments = await saveAttachments(session, entry.attachments);
          if (!Array.isArray(attachments)) return entry;
          const out = { ...entry, attachments };
          if (typeof entry.body === 'string') out.body = localizeAttachmentRefs(entry.body, attachments);
          return out;
        } catch {
          return entry;
        }
      };
      const out = { ...r.body };
      const [item, comments] = await Promise.all([
        r.body.item && typeof r.body.item === 'object' ? localize(r.body.item) : r.body.item,
        Array.isArray(r.body.comments) ? Promise.all(r.body.comments.map(localize)) : r.body.comments,
      ]);
      if (r.body.item && typeof r.body.item === 'object') out.item = item;
      if (Array.isArray(r.body.comments)) out.comments = comments;
      // A box with pinned approval keys checks each signed tap itself, on the
      // thread as the journal returned it (the stored text), and the
      // rendering says whether it verified. Never fails the read.
      // A box that checks signatures acts on its own check alone: the
      // journal's word for a browser passkey's tap (`journal_verified`) is
      // dropped here, so nothing downstream can show or act on it.
      if (typeof verifyTap === 'function' && Array.isArray(out.comments)) {
        out.comments = out.comments.map((c) => {
          if (!c || typeof c !== 'object' || !('journal_verified' in c)) return c;
          const { journal_verified: _word, ...rest } = c;
          return rest;
        });
      }
      if (typeof verifyTap === 'function' && Array.isArray(out.comments) && out.comments.some((c) => c && typeof c === 'object' && c.approval)) {
        // The signed digest is over the text as stored, so the thread is
        // read once more with inline attachment refs left as they are.
        let stored = r.body;
        if (typeof client.getAsStored === 'function') {
          const again = await client.getAsStored(data.id);
          stored = again.status === 200 && again.data && Array.isArray(again.data.comments) ? again.data : null;
        }
        out.comments = await Promise.all(out.comments.map(async (c) => {
          if (!c || typeof c !== 'object' || !c.approval) return c;
          const original = stored ? stored.comments.find((x) => x && x.id === c.id) : null;
          let check;
          if (!original) check = { ok: false, reason: 'item_unreadable' };
          // The check runs on the stored thread; it must be about the very
          // comment and item this result shows.
          else if (!tapAgrees({ itemId: r.body.item?.id, num: r.body.item?.num, title: r.body.item?.title, comment: c }, stored, original)) check = { ok: false, reason: 'marker_mismatch' };
          else { try { check = await verifyTap(stored, original); } catch { check = { ok: false, reason: 'check_failed' }; } }
          return check ? { ...c, approval_check: check } : c;
        }));
      }
      // Each signed tap as a file the agent can hand to a command that
      // checks it (lib/approval-files.js). Never fails the read.
      if (typeof saveApproval === 'function' && Array.isArray(out.comments) && Number.isSafeInteger(r.body.item?.num)) {
        out.comments = out.comments.map((c) => {
          if (!c || typeof c !== 'object' || !c.approval) return c;
          let file;
          try { file = saveApproval(r.body.item.num, c); } catch { file = null; }
          return typeof file === 'string' && file ? { ...c, approval_file: file } : c;
        });
      }
      return { ...r, body: out };
    },

    async comment(data, guard) {
      const { err, session, convoId } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      const b = optStr(data.body, 'body', BODY_MAX); if (!b.ok) return b.err;
      if (data.awaiting !== undefined && !validAwaiting(data.awaiting)) return bad("awaiting must be 'user', 'agent' or null");
      // One-tap answers on THIS comment (comment-actions contract): a
      // follow-up question in the item's own thread. Buttons are a question
      // to the user, so the journal hands them the item in the same write —
      // an `awaiting` that says otherwise contradicts the buttons.
      let actions = [];
      if (data.actions !== undefined) {
        const va = validActions(data.actions, { multi: data.multi_select === true }); if (!va.ok) return va.err;
        actions = va.actions;
      }
      const ms = multiSelectOf(data, actions); if (!ms.ok) return ms.err;
      const rec = recommendationOf(data, actions, { multi: ms.multi }); if (!rec.ok) return rec.err;
      const asks = actions.length > 0;
      if (asks && data.awaiting !== undefined && data.awaiting !== 'user') return bad("actions hand the item to the user: leave awaiting out, or set it to 'user'");
      const su = stepUpFields(data, { allowed: asks, forced: stepUpAll && !ms.multi, notAllowed: 'step_up marks the buttons of a follow-up question: pass actions with it' });
      if (!su.ok) return su.err;
      // add_labels: labels added to the item's own (never a replacement, so
      // an agent marking a backlog task `dispatched` cannot drop
      // `spare-allowance` by leaving it out).
      let addLabels = [];
      if (data.add_labels !== undefined) {
        const ok = Array.isArray(data.add_labels) && data.add_labels.length <= ADD_LABELS_MAX
          && data.add_labels.every((l) => typeof l === 'string' && l.trim() && l.trim().length <= LABEL_MAX);
        if (!ok) return bad(`add_labels must be up to ${ADD_LABELS_MAX} non-empty labels of at most ${LABEL_MAX} characters`);
        const reservedAdd = reservedLabelIn(data.add_labels);
        if (reservedAdd !== null) return bad(reservedLabelError(reservedAdd));
        addLabels = [...new Set(data.add_labels.map((l) => l.trim()))];
      }
      const up = await prepare(session, data.attachments, data.body, guard);
      if (!up.ok) return up.err;
      const text = typeof up.body === 'string' ? up.body : '';
      if (!text.trim() && up.attachments.length === 0) return bad('body or attachments is required');
      // as_convo_id: the calling session's conversation, so the journal can
      // say which session wrote the comment (a box hosts many under one
      // token). A journal from before the field ignores it.
      const body = { body: text, as_convo_id: convoId };
      if (up.attachments.length) body.attachments = up.attachments;
      if (asks) body.actions = actions;
      if (ms.multi) body.multi_select = true;
      Object.assign(body, rec.fields);
      Object.assign(body, su.fields);
      const r = oldJournalRefusal(ms.multi, passthrough(await client.comment(data.id, body, { idemKey: typeof data.idem_key === 'string' ? data.idem_key : null })));
      const posted = r.status === 200 || r.status === 201;
      // A 409 on a comment with buttons is the closed item, unless it is the
      // idem-key race. The journal answers a bare `conflict` for both today, so
      // an unnamed 409 is told apart by reading the item's state.
      if (asks && r.status === 409 && r.body?.error !== 'idem_key_conflict') {
        const closed = r.body?.error === 'item_closed' || (await client.get(data.id))?.data?.item?.state === 'closed';
        if (closed) return { status: 409, body: { error: 'the item is closed, so it cannot wait on the user — item_reopen it first, then comment with actions' } };
      }
      // A journal from before the contract ignores `actions` on a comment and
      // stores a plain one. The words are in the thread either way; what must
      // not happen is the agent believing the user has buttons to tap. Hand
      // the item over the old way and say so.
      const stored = Array.isArray(r.body?.comment?.actions) ? r.body.comment.actions : null;
      const dropped = asks && posted && !(stored && stored.length);
      if (dropped) r.body = { ...r.body, actions_error: 'this journal deployment does not store buttons on comments yet — the comment was posted without them' };
      else if (ms.multi && posted && r.body?.comment && r.body.comment.multi_select !== true) r.body = { ...r.body, multi_select_error: 'this journal deployment does not support multi_select yet — the user got one-tap buttons and can pick only one' };
      if (!dropped && rec.fields.recommended_action && posted && r.body?.comment && r.body.comment.recommended_action !== rec.fields.recommended_action) r.body = { ...r.body, recommended_error: RECOMMENDATION_DROPPED };
      // With buttons the journal already set awaiting:user; a second PATCH
      // would only write a redundant `updated` marker.
      const patchAwaiting = dropped ? 'user' : (asks ? undefined : data.awaiting);
      if (patchAwaiting !== undefined && posted) {
        const ur = await client.update(data.id, { awaiting: patchAwaiting });
        if (ur.status !== 200 && ur.status !== 204) {
          // Never undefined: formatCommentAck reports the key's PRESENCE as a
          // failure, so a journal that answered with no error text (or a 2xx
          // this handler doesn't accept) must still name what went wrong.
          const why = (ur.status === 0 ? 'journal unreachable' : ur.data?.error) || `HTTP ${ur.status}`;
          r.body = { ...r.body, awaiting_error: why };
        }
      }
      if (addLabels.length && posted) {
        const cur = await client.get(data.id);
        const have = Array.isArray(cur.data?.item?.labels) ? cur.data.item.labels : null;
        const fail = (why) => { r.body = { ...r.body, labels_error: why }; };
        if (cur.status !== 200 || !have) fail((cur.status === 0 ? 'journal unreachable' : cur.data?.error) || `HTTP ${cur.status}`);
        else if (addLabels.some((l) => !have.includes(l))) {
          const ur = await client.update(data.id, { labels: [...new Set([...have, ...addLabels])] });
          if (ur.status !== 200 && ur.status !== 204) fail((ur.status === 0 ? 'journal unreachable' : ur.data?.error) || `HTTP ${ur.status}`);
          else r.body = { ...r.body, labels_added: addLabels.filter((l) => !have.includes(l)) };
        }
      }
      return withWarnings(r, up.warnings);
    },

    async close(data) {
      const { err, convoId } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      if (!RESOLUTIONS.has(data.resolution)) return bad('resolution must be one of done, answered, decided, reversed, cancelled');
      const c = optStr(data.comment, 'comment', BODY_MAX); if (!c.ok) return c.err;
      const body = { resolution: data.resolution, as_convo_id: convoId };
      if (data.comment !== undefined) body.comment = data.comment;
      return passthrough(await client.close(data.id, body));
    },

    async reopen(data) {
      const { err, convoId } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      const c = optStr(data.comment, 'comment', BODY_MAX); if (!c.ok) return c.err;
      const body = { as_convo_id: convoId };
      if (data.comment !== undefined) body.comment = data.comment;
      return passthrough(await client.reopen(data.id, body));
    },

    async reorder(data) {
      const { err } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      const provided = ['position', 'after', 'before'].filter((k) => data[k] !== undefined);
      if (provided.length !== 1) return bad('exactly one of position, after or before is required');
      const body = {};
      if (data.position !== undefined) {
        if (data.position !== 'top' && data.position !== 'bottom') return bad("position must be 'top' or 'bottom'");
        body.position = data.position;
      }
      if (data.after !== undefined) body.after = data.after;
      if (data.before !== undefined) body.before = data.before;
      return passthrough(await client.rank(data.id, body));
    },

    // Item handover (journal: "Item handover"). The offer names the target by
    // its conversation id; withdraw takes back a pending offer. accept and
    // decline answer an offer made TO this conversation. The journal decides
    // who may do what; its refusals are worded here so the model knows the
    // next step rather than retrying.
    // Every call names the calling session's conversation (as_convo_id): a
    // box hosts many sessions under one token, and the journal checks that
    // THIS one is the owner, the Coordinator or the target.
    async handover(data) {
      const { err, convoId } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      const n = optStr(data.note, 'note', HANDOVER_NOTE_MAX); if (!n.ok) return n.err;
      if (data.withdraw === true) {
        if (data.to_convo !== undefined) return bad('pass to_convo to offer, or withdraw: true to take an offer back — not both');
        return handoverResult(await client.handover(data.id, 'withdraw', { ...(data.note ? { reason: data.note } : {}), as_convo_id: convoId }));
      }
      if (typeof data.to_convo !== 'string' || !data.to_convo.trim()) return bad('to_convo (the target conversation id, from agent_roster) is required');
      const body = { to_convo_id: data.to_convo.trim(), as_convo_id: convoId };
      if (data.note) body.note = data.note;
      return handoverResult(await client.handover(data.id, null, body));
    },

    async accept(data) {
      const { err, convoId } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      return handoverResult(await client.handover(data.id, 'accept', { as_convo_id: convoId }));
    },

    async decline(data) {
      const { err, convoId } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      const r = optStr(data.reason, 'reason', HANDOVER_NOTE_MAX); if (!r.ok) return r.err;
      return handoverResult(await client.handover(data.id, 'decline', { ...(data.reason ? { reason: data.reason } : {}), as_convo_id: convoId }));
    },

    // Missions (spec 2026-09-10): move an item to a mission by number, or
    // detach it (null). The only way an agent ever changes items.mission_id.
    async move(data) {
      const { err } = callerSession(data);
      if (err) return err;
      const idOk = requireId(data); if (!idOk.ok) return idOk.err;
      let mission;
      if (data.mission === null) mission = null;
      else if (Number.isInteger(data.mission) && data.mission > 0) mission = `#${data.mission}`;
      // Same invariant as the integer branch: a mission number is positive,
      // so '#0' is refused here rather than handed to the journal.
      else if (typeof data.mission === 'string' && /^#[1-9]\d*$/.test(data.mission)) mission = data.mission;
      else return bad("mission must be a mission number (61 or '#61') or null to detach");
      const r = passthrough(await client.update(data.id, { mission }));
      // The 404 may be the target: a task's number is no mission.
      const hint = r.status === 404 && mission ? await numbers?.notAMission(Number(mission.slice(1))) : null;
      return hint ? { status: 404, body: { error: hint } } : r;
    },
  };
  // Owned tracker records can be shared too; protect writes regardless of
  // whether the caller used shared_by. Session chat publication is separate.
  return protectOutboundHandlers(handlers, {
    create: ['title', 'labels', 'links', 'actions', 'subject', 'recommended_action', 'recommended_reason'],
    comment: ['add_labels', 'actions', 'subject', 'recommended_action', 'recommended_reason'],
    close: ['comment'], reopen: ['comment'], handover: ['note'], decline: ['reason'],
  }, { redact });
}
