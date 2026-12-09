// A bridge with no usable summary provider has no summary model
// (lib/summary-model.js returns null), and maybeUpdatePinnedSummary returns
// immediately. The journal is the default provider, so any bridge connected
// to a journal has a model and is never nagged — even with no local key and
// even while the journal itself cannot summarise (that falls through to local
// keys, or simply skips the pass). What is left is a bridge with no journal
// URL/token and no local key, or one whose explicit SUMMARY_PROVIDERS leaves
// the journal out and names no provider it has a key for. Three things then
// quietly stop working: conversations are named by their first user message
// instead of a written title, the roster summary other agents read stays
// empty, and no summary TOC events are ever published. Nothing surfaces that
// on its own.
//
// So say it where the user will actually see it: file one tracker notice per box
// — something to read, with a Seen button, in their For you list. A journal
// that predates `kind: "notice"` answers 400 to an unknown kind; then the
// same item goes in as a task awaiting the user, the shape it always had.
//
// Deduping is the journal's, not ours. POST /items namespaces the
// Idempotency-Key by device (items-http.js `idemKeyOf`) and enforces
// UNIQUE(user_id, idem_key), so the fixed key below collapses every reboot
// of every process on this box into the same single item — including after
// the user has closed it, which is the point. The in-process latch just
// saves the redundant round trips within one run.
//
// A chain that exists can still never answer: a journal with no summary key
// of its own answers 503 to every pass, and with no local key behind it the
// same three things stop. That gets its own notice once every provider has
// failed every pass for FAILING_NOTICE_MS; any pass that gets an answer
// starts the clock over. Passes only run at turn ends, so the hour is
// measured between failed passes, not polled. Its key carries the UTC date
// the failing run began, so a later outage files again while restarts within
// one outage still collapse into a single item.

const IDEM_KEY = 'no-summary-model';
const FAILING_IDEM_KEY = 'summary-providers-failing';
export const FAILING_NOTICE_MS = 60 * 60_000;

function bodyFor(box) {
  const where = box ? `\`${box}\`` : 'this box';
  return [
    `This bridge has no summary model configured, so three things are off on ${where}:`,
    '',
    '- conversations are titled from their first user message, not a written title',
    '- the roster summary other agents read stays empty',
    '- no summary events are published',
    '',
    'Fix: let the journal summarise — include `journal` in `SUMMARY_PROVIDERS` (or unset it to use the default order) — or set a local key (`SUMMARY_ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`) in the bridge `.env`, then restart it. `.env` is only read at boot.',
  ].join('\n');
}

// `reasons` maps each provider to a reason from lib/summary-model.js's fixed
// set — never error text, which can contain data.
function failingBodyFor(box, reasons) {
  const where = box ? `\`${box}\`` : 'this box';
  const tried = [...reasons].map(([provider, reason]) => `\`${provider}\` (${reason})`).join(', ');
  return [
    `Every summary provider configured on this bridge has failed for over an hour, so three things are off on ${where}:`,
    '',
    '- conversations are titled from their first user message, not a written title',
    '- the roster summary other agents read stops updating',
    '- no summary events are published',
    '',
    `Last failures: ${tried}.`,
    '',
    'Fix: a journal that answers 503 has no summary key of its own — set `MATRON_SUMMARY_ANTHROPIC_KEY` on the journal and restart it — or set a local key (`SUMMARY_ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`) in the bridge `.env`, then restart it. `.env` is only read at boot. An HTTP 401 or 403 means a key is set but refused.',
  ].join('\n');
}

// `client` is lib/items-client.js (or null when the journal is not
// configured at all, in which case there is nowhere to file anything).
export function createSummaryModelNag({ client, box, log = () => {}, now = Date.now }) {
  const latched = new Set();
  let failingSince = null;
  const reasons = new Map();

  // Files `item` once per process under `idemKey`. Never throws and never
  // rejects: the turn that triggered this must not care whether it worked.
  async function fileOnce(idemKey, convoId, item) {
    if (latched.has(idemKey) || !client || !convoId) return;
    item = { ...item, convo_id: convoId };
    try {
      let res = await client.create({ kind: 'notice', ...item }, { idemKey });
      // Only a 400 means "this journal has no notices"; a 400 never stores
      // the idempotency key, so the fallback can reuse it.
      if (res && res.status === 400) {
        res = await client.create({ kind: 'task', ...item, awaiting: 'user' }, { idemKey });
      }
      // 201 filed it, 200 is the idempotent replay of one already filed.
      // Anything else (including status 0, "journal unreachable", which is
      // what a bridge that started before its tunnel settled sees) leaves
      // the latch open so the next turn tries again.
      if (res && (res.status === 200 || res.status === 201)) {
        latched.add(idemKey);
        log(`summary-model nag filed: ${idemKey} (item #${res?.data?.item?.num ?? '?'})`);
      }
    } catch {
      // Same stance as every other journal touch here: fail open.
    }
  }

  return {
    // Call whenever a turn ends on a bridge with no summary model. Needs a
    // convo id because every item is created against one; the first turn on
    // this box provides it.
    maybeFile(convoId) {
      return fileOnce(IDEM_KEY, convoId, {
        title: `No summary model on ${box || 'this box'} — titles and summaries are off`,
        body: bodyFor(box),
      });
    },

    // Call when a pass failed on every provider, with the error's
    // `summaryFailures` (lib/summary-model.js). "backing off" says nothing
    // the user can act on, so it never replaces a reason already known.
    noteFailure(convoId, failures = []) {
      for (const { provider, reason } of failures) {
        if (reason !== 'backing off' || !reasons.has(provider)) reasons.set(provider, reason);
      }
      if (failingSince === null) failingSince = now();
      if (now() - failingSince < FAILING_NOTICE_MS || !reasons.size) return Promise.resolve();
      const since = new Date(failingSince).toISOString().slice(0, 10);
      return fileOnce(`${FAILING_IDEM_KEY}:${since}`, convoId, {
        title: `Summaries failing on ${box || 'this box'} — no summary provider is answering`,
        body: failingBodyFor(box, reasons),
      });
    },

    // Call when a pass got an answer from any provider.
    noteSuccess() {
      failingSince = null;
      reasons.clear();
    },
  };
}
