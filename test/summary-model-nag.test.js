import { describe, it, expect, vi } from 'vitest';
import { createSummaryModelNag } from '../lib/summary-model-nag.js';

// A stand-in for the slice of lib/items-client.js the nag uses. Records the
// body and the Idempotency-Key so the dedupe contract is asserted, not
// assumed — the journal collapses reboots by that key alone.
function fakeClient(responses = [{ status: 201, data: { item: { num: 7 } } }]) {
  const calls = [];
  let i = 0;
  return {
    calls,
    create: vi.fn(async (body, opts) => {
      calls.push({ body, opts });
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return r;
    }),
  };
}

describe('summary-model-nag', () => {
  it('files one notice naming the box', async () => {
    const client = fakeClient();
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile('convo-1');

    expect(client.create).toHaveBeenCalledTimes(1);
    const { body, opts } = client.calls[0];
    expect(body.kind).toBe('notice');
    expect(body.title).toContain('gale');
    // A notice awaits the user on its own and brings its own Seen button.
    expect(body).not.toHaveProperty('awaiting');
    expect(body).not.toHaveProperty('actions');
    expect(body.convo_id).toBe('convo-1');
    expect(opts.idemKey).toBe('no-summary-model');
  });

  // A journal that predates notices refuses the unknown kind with a 400:
  // the nag still lands, as the task awaiting the user it always was.
  it('falls back to a task awaiting the user when the journal refuses the notice', async () => {
    const client = fakeClient([
      { status: 400, data: { error: 'invalid_kind' } },
      { status: 201, data: { item: { num: 7 } } },
    ]);
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile('convo-1');
    await nag.maybeFile('convo-2');

    expect(client.create).toHaveBeenCalledTimes(2);
    expect(client.calls[0].body.kind).toBe('notice');
    const { body, opts } = client.calls[1];
    expect(body.kind).toBe('task');
    expect(body.awaiting).toBe('user');
    expect(body.title).toContain('gale');
    expect(body.convo_id).toBe('convo-1');
    expect(opts.idemKey).toBe('no-summary-model');
  });

  it('does not fall back on anything but a 400', async () => {
    const client = fakeClient([{ status: 0, data: { error: 'journal unreachable' } }]);
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile('convo-1');

    expect(client.create).toHaveBeenCalledTimes(1);
    expect(client.calls[0].body.kind).toBe('notice');
  });

  it('files once per process however many turns end', async () => {
    const client = fakeClient();
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile('convo-1');
    await nag.maybeFile('convo-2');
    await nag.maybeFile('convo-3');

    expect(client.create).toHaveBeenCalledTimes(1);
  });

  // The latch is on SUCCESS, not on the attempt: a journal that is
  // unreachable at boot (the common case — the bridge starts before the
  // tunnel settles) must not silence the nag for the life of the process.
  it('retries after a failed post, then latches', async () => {
    const client = fakeClient([
      { status: 0, data: { error: 'journal unreachable' } },
      { status: 201, data: { item: { num: 7 } } },
    ]);
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile('convo-1');
    await nag.maybeFile('convo-2');
    await nag.maybeFile('convo-3');

    expect(client.create).toHaveBeenCalledTimes(2);
  });

  // An idempotent replay comes back 200 with the item that already exists —
  // including one the user has since closed. That is a success: the nag has
  // been heard, and re-filing it every reboot would be the nagging we are
  // trying not to do.
  it('treats an idempotent replay as filed', async () => {
    const client = fakeClient([{ status: 200, data: { item: { num: 7 } } }]);
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile('convo-1');
    await nag.maybeFile('convo-2');

    expect(client.create).toHaveBeenCalledTimes(1);
  });

  it('waits for a conversation to hang the item on', async () => {
    const client = fakeClient();
    const nag = createSummaryModelNag({ client, box: 'gale' });

    await nag.maybeFile(null);
    await nag.maybeFile('');

    expect(client.create).not.toHaveBeenCalled();
  });

  it('does nothing without a journal client', async () => {
    const nag = createSummaryModelNag({ client: null, box: 'gale' });
    await expect(nag.maybeFile('convo-1')).resolves.toBeUndefined();
  });

  // Same stance as every other journal touch in the bridge: a failure here
  // is never allowed to break the turn that triggered it.
  it('swallows a throwing client', async () => {
    const client = { create: vi.fn(async () => { throw new Error('boom'); }) };
    const nag = createSummaryModelNag({ client, box: 'gale' });
    await expect(nag.maybeFile('convo-1')).resolves.toBeUndefined();
  });
});

// A summary chain can exist and still never answer: a journal with no key
// of its own answers 503 to every pass, and with no local key behind it
// titles and summaries stop just as surely as with no model at all.
describe('summary-model-nag: every provider failing', () => {
  const HOUR = 60 * 60_000;
  const journal503 = [{ provider: 'journal', reason: 'HTTP 503' }];

  function clock(start = 1_000_000) {
    let t = start;
    return { now: () => t, advance: (ms) => { t += ms; } };
  }

  it('files only once failures have lasted the threshold', async () => {
    const client = fakeClient();
    const c = clock();
    const nag = createSummaryModelNag({ client, box: 'gale', now: c.now });

    await nag.noteFailure('convo-1', journal503);
    c.advance(HOUR - 1);
    await nag.noteFailure('convo-1', journal503);
    expect(client.create).not.toHaveBeenCalled();

    c.advance(1);
    await nag.noteFailure('convo-2', journal503);
    expect(client.create).toHaveBeenCalledTimes(1);
    const { body, opts } = client.calls[0];
    expect(body.kind).toBe('notice');
    expect(body.title).toContain('gale');
    expect(body.title).toMatch(/failing/i);
    expect(body.body).toContain('`journal` (HTTP 503)');
    expect(body.body).toContain('MATRON_SUMMARY_ANTHROPIC_KEY');
    expect(body.convo_id).toBe('convo-2');
    expect(opts.idemKey).toBe('summary-providers-failing:1970-01-01');
  });

  it('starts over after a success', async () => {
    const client = fakeClient();
    const c = clock();
    const nag = createSummaryModelNag({ client, box: 'gale', now: c.now });

    await nag.noteFailure('convo-1', journal503);
    c.advance(HOUR / 2);
    nag.noteSuccess();
    c.advance(HOUR / 2);
    await nag.noteFailure('convo-1', journal503);
    c.advance(HOUR - 1);
    await nag.noteFailure('convo-1', journal503);
    expect(client.create).not.toHaveBeenCalled();

    c.advance(1);
    await nag.noteFailure('convo-1', journal503);
    expect(client.create).toHaveBeenCalledTimes(1);
  });

  it('files once per process', async () => {
    const client = fakeClient();
    const c = clock();
    const nag = createSummaryModelNag({ client, box: 'gale', now: c.now });

    await nag.noteFailure('convo-1', journal503);
    for (let i = 0; i < 4; i++) {
      c.advance(HOUR);
      await nag.noteFailure('convo-1', journal503);
    }
    nag.noteSuccess();
    await nag.noteFailure('convo-1', journal503);
    c.advance(2 * HOUR);
    await nag.noteFailure('convo-1', journal503);

    expect(client.create).toHaveBeenCalledTimes(1);
  });

  // The key is per process and per outage: a later outage, after a success,
  // must file again rather than replay the first notice's key forever.
  it('files again for a later outage, under the date that outage began', async () => {
    const client = fakeClient();
    const c = clock(Date.UTC(2026, 11, 7, 12));
    const nag = createSummaryModelNag({ client, box: 'gale', now: c.now });

    await nag.noteFailure('convo-1', journal503);
    c.advance(HOUR);
    await nag.noteFailure('convo-1', journal503);
    nag.noteSuccess();
    c.advance(24 * HOUR);
    await nag.noteFailure('convo-1', journal503);
    c.advance(HOUR);
    await nag.noteFailure('convo-1', journal503);

    expect(client.calls.map((call) => call.opts.idemKey)).toEqual([
      'summary-providers-failing:2026-12-07',
      'summary-providers-failing:2026-12-08',
    ]);
  });

  // The journal answers "backing off" between real attempts; that says
  // nothing the user can act on, so the last real reason is what they see.
  it('names the last real failure, not the back-off', async () => {
    const client = fakeClient();
    const c = clock();
    const nag = createSummaryModelNag({ client, box: 'gale', now: c.now });

    await nag.noteFailure('convo-1', [
      { provider: 'journal', reason: 'HTTP 503' },
      { provider: 'anthropic', reason: 'HTTP 401' },
    ]);
    c.advance(HOUR);
    await nag.noteFailure('convo-1', [
      { provider: 'journal', reason: 'backing off' },
      { provider: 'anthropic', reason: 'timed out' },
    ]);

    const { body } = client.calls[0].body;
    expect(body).toContain('`journal` (HTTP 503)');
    expect(body).toContain('`anthropic` (timed out)');
    expect(body).not.toContain('backing off');
  });

  it('does not share a latch with the no-model notice', async () => {
    const client = fakeClient();
    const c = clock();
    const nag = createSummaryModelNag({ client, box: 'gale', now: c.now });

    await nag.maybeFile('convo-1');
    await nag.noteFailure('convo-1', journal503);
    c.advance(HOUR);
    await nag.noteFailure('convo-1', journal503);

    expect(client.calls.map((call) => call.opts.idemKey)).toEqual(['no-summary-model', 'summary-providers-failing:1970-01-01']);
  });
});

// As index.js wires it: the pass in lib/title-summary.js reports a chain that
// failed outright, and any pass that got an answer, to the nag.
describe('summary-model-nag: wiring in the title/summary pass', () => {
  it('reports total failures with their reasons and successes', async () => {
    const { createTitleSummary } = await import('../lib/title-summary.js');
    const noted = [];
    let fail = true;
    const context = createTitleSummary({
      applyFallbackTitle: () => {}, SERVER_LABEL: 'bridge', updateRoomName: () => {},
      summaryModel: {
        model: 'm',
        generate: async () => '',
        generateWithModel: async () => {
          if (fail) throw Object.assign(new Error('journal HTTP 503'), { summaryFailures: [{ provider: 'journal', reason: 'HTTP 503' }] });
          return { text: 'NEW: Done.\nROSTER: Doing it.', model: 'm' };
        },
      },
      summaryModelNag: {
        maybeFile: () => {},
        noteFailure: (convoId, failures) => noted.push({ convoId, failures }),
        noteSuccess: () => noted.push('success'),
      },
      journalConvoIdFor: () => 'convo', debug: () => {},
      getPersistedSession: () => ({ llmTitleEarned: true }),
      journalUpsertConvo: () => {}, persistSession: () => {}, journalPublish: () => {},
    });
    const session = { roomId: 'room', chatHistory: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }], lastSummaryMsgCount: 0 };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await context.maybeUpdatePinnedSummary(session);
      fail = false;
      await context.maybeUpdatePinnedSummary(session);
    } finally {
      warn.mockRestore();
    }
    expect(noted).toEqual([{ convoId: 'convo', failures: [{ provider: 'journal', reason: 'HTTP 503' }] }, 'success']);
  });

  it('counts an answered compaction as a success, even when the main pass then fails', async () => {
    const { createTitleSummary } = await import('../lib/title-summary.js');
    const noted = [];
    const failures = [{ provider: 'journal', reason: 'HTTP 503' }];
    const context = createTitleSummary({
      applyFallbackTitle: () => {}, SERVER_LABEL: 'bridge', updateRoomName: () => {},
      summaryModel: {
        model: 'm',
        generate: async () => '• compacted',
        generateWithModel: async () => { throw Object.assign(new Error('journal HTTP 503'), { summaryFailures: failures }); },
      },
      summaryModelNag: {
        maybeFile: () => {},
        noteFailure: (convoId, f) => noted.push({ convoId, failures: f }),
        noteSuccess: () => noted.push('success'),
      },
      journalConvoIdFor: () => 'convo', debug: () => {},
      getPersistedSession: () => ({ llmTitleEarned: true }),
      journalUpsertConvo: () => {}, persistSession: () => {}, journalPublish: () => {},
    });
    const session = {
      roomId: 'room',
      pinnedSummaryText: Array.from({ length: 16 }, (_, n) => `• point ${n}`).join('\n'),
      chatHistory: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }],
      lastSummaryMsgCount: 0,
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await context.maybeUpdatePinnedSummary(session);
    } finally {
      warn.mockRestore();
    }
    expect(noted).toEqual(['success', { convoId: 'convo', failures }]);
  });
});
