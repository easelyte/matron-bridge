import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { createJournalInputConsumer, resolvePromptChoice, promptExpectsReply, isResumePickerTap, isPickerFrame } from '../lib/journal-input-router.js';

const silentLog = { warn: () => {}, error: () => {} };

function baseFrame(overrides = {}) {
  return {
    kind: 'journal', seq: 1, convo_id: 'convo-1', ts: 1000,
    sender: 'user:alice', type: 'text', payload: { body: 'hi' },
    ...overrides,
  };
}

describe('resolvePromptChoice', () => {
  const options = [
    { id: 'opt_a', label: 'Yes please' },
    { id: 'opt_b', label: 'No thanks' },
    { id: 'prompt-opt-2', label: 'Ask me later' },
  ];

  it('matches by option id', () => {
    expect(resolvePromptChoice(options, 'opt_b')).toEqual({ option: options[1], index: 1 });
  });

  it('matches by label, case-insensitively', () => {
    expect(resolvePromptChoice(options, 'no THANKS')).toEqual({ option: options[1], index: 1 });
  });

  it('matches by 1-based number', () => {
    expect(resolvePromptChoice(options, '1')).toEqual({ option: options[0], index: 0 });
    expect(resolvePromptChoice(options, 3)).toEqual({ option: options[2], index: 2 });
  });

  it('returns null for an out-of-range number', () => {
    expect(resolvePromptChoice(options, '0')).toBeNull();
    expect(resolvePromptChoice(options, '99')).toBeNull();
  });

  it('returns null for an unmatched id/label', () => {
    expect(resolvePromptChoice(options, 'nonsense')).toBeNull();
  });

  it('matches by option value (Matron card taps send the button VALUE as choice)', () => {
    // iv TUI prompt buttons (lib/prompt-buttons.js) carry value `prompt-opt:<i>`
    // alongside id `prompt-opt-<i>` — a tap must resolve, not fall through to
    // "Nothing to answer right now".
    const ivOptions = [
      { id: 'prompt-opt-0', label: 'Claude account with subscription', value: 'prompt-opt:0' },
      { id: 'prompt-opt-1', label: 'Anthropic Console account', value: 'prompt-opt:1' },
    ];
    expect(resolvePromptChoice(ivOptions, 'prompt-opt:1')).toEqual({ option: ivOptions[1], index: 1 });
  });

  it('prefers an id match over a value match when both could apply', () => {
    const collide = [
      { id: 'a', label: 'First', value: 'b' },
      { id: 'b', label: 'Second', value: 'c' },
    ];
    expect(resolvePromptChoice(collide, 'b')).toEqual({ option: collide[1], index: 1 });
  });

  it('returns null for null/undefined/empty choice', () => {
    expect(resolvePromptChoice(options, null)).toBeNull();
    expect(resolvePromptChoice(options, undefined)).toBeNull();
    expect(resolvePromptChoice(options, '  ')).toBeNull();
  });

  it('never throws on a non-array options list', () => {
    expect(resolvePromptChoice(null, 'opt_a')).toBeNull();
    expect(resolvePromptChoice(undefined, '1')).toBeNull();
  });

  it('an option whose label is a number is matched by its label, not by position', () => {
    // The shape of an AskUserQuestion card's buttons: value = label. A tap
    // sends the value, so tapping "2" must answer "2", not the second option.
    const numeric = ['2', '4', '8'].map((label, i) => ({ id: `opt_${'abc'[i]}`, label, value: label }));
    expect(resolvePromptChoice(numeric, '2')).toEqual({ option: numeric[0], index: 0 });
    expect(resolvePromptChoice(numeric, 2)).toEqual({ option: numeric[0], index: 0 });
    const zeroBased = ['0', '1', '2', '3'].map((label, i) => ({ id: `opt_${'abcd'[i]}`, label, value: label }));
    expect(resolvePromptChoice(zeroBased, '1')).toEqual({ option: zeroBased[1], index: 1 });
    // A number that names no option is still the 1-based position.
    expect(resolvePromptChoice(numeric, '3')).toEqual({ option: numeric[2], index: 2 });
    // A label with no separate value is matched the same way.
    const labelOnly = [{ id: 'opt_a', label: '2' }, { id: 'opt_b', label: '4' }];
    expect(resolvePromptChoice(labelOnly, '2')).toEqual({ option: labelOnly[0], index: 0 });
  });

  it('a numeric string prefers an id match over the numbered position', () => {
    const numericIdOptions = [{ id: '5', label: 'Five' }, { id: '1', label: 'One' }];
    expect(resolvePromptChoice(numericIdOptions, '1')).toEqual({ option: numericIdOptions[1], index: 1 });
    expect(resolvePromptChoice(numericIdOptions, '2')).toEqual({ option: numericIdOptions[1], index: 1 });
  });
});

describe('createJournalInputConsumer', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: vi.fn((id) => id === 'control-1'),
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn(() => ({ claudeSessionId: 'convo-1' })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  it('routes a user item marker to routeItemToSession when the seam is wired, and ignores it otherwise', () => {
    const payload = { item_id: 'it_1', num: 1, kind: 'question', title: 'Q', action: 'commented', by: 'user', awaiting: 'agent', resolution: null, comment: { id: 'ic', body: 'x', attachments: [] } };
    const deps = makeDeps({ routeItemToSession: vi.fn() });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'item', seq: 7, payload }));
    expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
    const [session, item, ctx] = deps.routeItemToSession.mock.calls[0];
    expect(session).toEqual({ claudeSessionId: 'convo-1', lastUserZone: null });
    expect(item).toEqual({ payload, seq: 7 });
    expect(ctx).toEqual({ username: 'alice', ts: 1000, sentTz: null });
    // agent-authored marker (the bridge's own API write echo): dropped
    consumer(baseFrame({ type: 'item', sender: 'agent:box-2', payload }));
    expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
    // unwired seam: pass-through, and nothing else in the pipeline reacts
    const bareDeps = makeDeps();
    const bare = createJournalInputConsumer(bareDeps);
    bare(baseFrame({ type: 'item', payload }));
    expect(bareDeps.findSessionByConvoId).not.toHaveBeenCalled();
    expect(bareDeps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('offers the person’s tap in the control conversation to the bridge, and nobody else’s', () => {
    const payload = { item_id: 'it_1', num: 1, kind: 'question', title: 'Q', action: 'commented', by: 'user', awaiting: 'agent', comment: { id: 'ic', body: 'Sign in', action: 'Sign in', attachments: [] } };
    const deps = makeDeps({ routeItemToSession: vi.fn(), routeControlItem: vi.fn() });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'item', convo_id: 'control-1', payload }));
    expect(deps.routeControlItem.mock.calls).toEqual([[payload]]);
    for (const sender of ['person:priya', 'agent:box-2', 'journal']) consumer(baseFrame({ type: 'item', convo_id: 'control-1', sender, payload }));
    consumer(baseFrame({ type: 'item', convo_id: 'control-1', payload: { ...payload, action: 'updated' } }));
    consumer(baseFrame({ type: 'item', payload }));
    expect(deps.routeControlItem).toHaveBeenCalledTimes(1);
    expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
  });

  describe('agent comment markers', () => {
    const agentPayload = (extra = {}) => ({
      item_id: 'it_1', num: 3, kind: 'task', title: 'T', action: 'commented', by: 'agent', awaiting: 'agent', resolution: null,
      comment: { id: 'ic', body: 'heads up', attachments: [] },
      agent_comment: true, from_convo_id: 'convo-b', from_label: 'Worker B', origin_convo_id: 'convo-1', ...extra,
    });

    it('turns another session\'s comment into a turn, named after the commenter', () => {
      const deps = makeDeps({ routeItemToSession: vi.fn() });
      const consumer = createJournalInputConsumer(deps);
      const payload = agentPayload();
      consumer(baseFrame({ type: 'item', sender: 'agent:box-b', sent_tz: 'Asia/Tokyo', payload }));
      expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
      expect(deps.routeItemToSession.mock.calls[0][2]).toEqual({ username: 'Worker B' });
    });

    it('falls back to a generic name when the commenter has no label', () => {
      const deps = makeDeps({ routeItemToSession: vi.fn() });
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sender: 'agent:box-2', payload: agentPayload({ from_label: '' }) }));
      expect(deps.routeItemToSession.mock.calls[0][2]).toEqual({ username: 'another session' });
    });

    it('accepts a flagged comment with no commenter fields (private commenter, or a journal that omits them)', () => {
      const deps = makeDeps({ routeItemToSession: vi.fn() });
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sender: 'agent:box-2', payload: agentPayload({ from_convo_id: undefined, from_label: undefined }) }));
      expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
      expect(deps.routeItemToSession.mock.calls[0][2]).toEqual({ username: 'another session' });
    });

    it('drops the marker in the commenter\'s own conversation', () => {
      const deps = makeDeps({ routeItemToSession: vi.fn() });
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sender: 'agent:box-2', payload: agentPayload({ from_convo_id: 'convo-1', origin_convo_id: undefined }) }));
      expect(deps.routeItemToSession).not.toHaveBeenCalled();
    });

    it('still drops an ordinary agent-sender item marker', () => {
      const deps = makeDeps({ routeItemToSession: vi.fn() });
      const payload = agentPayload();
      delete payload.agent_comment;
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sender: 'agent:box-2', payload }));
      expect(deps.routeItemToSession).not.toHaveBeenCalled();
    });

    it('does not trust the flag from a non-agent, non-user sender', () => {
      const deps = makeDeps({ routeItemToSession: vi.fn() });
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sender: 'bot:eve', payload: agentPayload() }));
      expect(deps.routeItemToSession).not.toHaveBeenCalled();
    });

    it('wakes a reaped session for an agent comment', () => {
      const resumed = { claudeSessionId: 'convo-1', resumed: true };
      const deps = makeDeps({
        routeItemToSession: vi.fn(),
        findSessionByConvoId: vi.fn(() => null),
        resumeSessionForConvo: vi.fn(() => resumed),
      });
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sender: 'agent:box-2', payload: agentPayload() }));
      expect(deps.resumeSessionForConvo).toHaveBeenCalledWith('convo-1', { username: 'Worker B' });
      expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
      expect(deps.routeItemToSession.mock.calls[0][0]).toBe(resumed);
      expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
    });
  });

  it('an item marker wakes a reaped session, exactly as text does', () => {
    // Spec: a reply "wakes the box if asleep". Answering the agent's question
    // hours later — after the idle reaper took the session — is the case the
    // tracker exists for, so the marker must auto-resume and then route into
    // the resumed session, not hit the unknown-convo notice.
    const payload = { item_id: 'it_1', num: 1, kind: 'question', title: 'Q', action: 'commented', by: 'user', awaiting: 'agent', resolution: null, comment: { id: 'ic', body: 'x', attachments: [] } };
    const resumed = { claudeSessionId: 'convo-1', resumed: true };
    const deps = makeDeps({
      routeItemToSession: vi.fn(),
      findSessionByConvoId: vi.fn(() => null),
      resumeSessionForConvo: vi.fn(() => resumed),
    });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'item', payload }));
    expect(deps.resumeSessionForConvo).toHaveBeenCalledWith('convo-1', { username: 'alice' });
    expect(deps.routeItemToSession).toHaveBeenCalledTimes(1);
    expect(deps.routeItemToSession.mock.calls[0][0]).toBe(resumed);
    expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('a marker that can never become a turn is dropped outright — no wake, no route, no notice', () => {
    // Backlog housekeeping produces no turn (lib/items-turn.js isTurnWorthy),
    // so respawning a whole agent session for it would be pure cost. Same for
    // a field edit, an unknown action and a malformed marker. And because it
    // is not input at all, a sessionless convo must stay SILENT: publishing
    // the unknown-convo notice would answer a backlog drag on an idle box
    // with "no active session" — a complaint about something the user never
    // asked the agent to do.
    const deps = makeDeps({
      routeItemToSession: vi.fn(),
      findSessionByConvoId: vi.fn(() => null),
      resumeSessionForConvo: vi.fn(() => ({ claudeSessionId: 'convo-1' })),
    });
    const consumer = createJournalInputConsumer(deps);
    for (const payload of [
      { item_id: 'it_1', num: 1, kind: 'task', title: 'Q', action: 'reordered', by: 'user', awaiting: null, resolution: null },
      { item_id: 'it_1', num: 1, kind: 'task', title: 'Q', action: 'updated', by: 'user', awaiting: null, resolution: null },
      { item_id: 'it_1', num: 1, kind: 'task', title: 'Q', action: 'archived', by: 'user', awaiting: null, resolution: null },
      { action: 'commented' },
    ]) {
      consumer(baseFrame({ type: 'item', payload }));
    }
    expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(deps.routeItemToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('an item marker for a dead session on a bridge with no resume seam notices instead of routing', () => {
    const payload = { item_id: 'it_1', num: 1, kind: 'question', title: 'Q', action: 'commented', by: 'user', awaiting: 'agent', resolution: null, comment: { id: 'ic', body: 'x', attachments: [] } };
    const deps = makeDeps({ routeItemToSession: vi.fn(), findSessionByConvoId: vi.fn(() => null) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'item', payload }));
    expect(deps.routeItemToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledTimes(1);
  });

  it('a routeItemToSession that throws never breaks the consumer', () => {
    const payload = { item_id: 'it_1', num: 1, kind: 'question', title: 'Q', action: 'commented', by: 'user', awaiting: 'agent', resolution: null, comment: { id: 'ic', body: 'x', attachments: [] } };
    const deps = makeDeps({ routeItemToSession: vi.fn(() => { throw new Error('boom'); }) });
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame({ type: 'item', payload }))).not.toThrow();
  });

  it('ignores frames whose sender is not user:* (agent echoes — the loop-prevention filter)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ sender: 'agent:box-2' }));
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.findSessionByConvoId).not.toHaveBeenCalled();
  });

  it('ignores journal event types other than text/prompt_reply', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    for (const type of ['prompt', 'tool_output', 'session_status', 'read_marker', 'convo_meta', 'file', 'image', 'diff']) {
      consumer(baseFrame({ type }));
    }
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.findSessionByConvoId).not.toHaveBeenCalled();
  });

  it('keeps an integration marker out of the conversation’s zone history', () => {
    const session = { lastUserZone: 'Europe/Berlin' };
    const deps = makeDeps({ findSessionByConvoId: () => session, routeItemToSession: vi.fn() });
    const payload = { item_id: 'sample', num: 1, action: 'created', kind: 'task', title: 'Build', source: { type: 'integration' } };
    createJournalInputConsumer(deps)(baseFrame({ type: 'item', sent_tz: 'Asia/Tokyo', payload }));
    expect(deps.routeItemToSession.mock.calls[0][2]).toEqual({ username: 'alice' });
    expect(session.lastUserZone).toBe('Europe/Berlin');
  });

  it('takes only the owner frame zone, including taps, and ignores payload zones and peers', () => {
    const session = {};
    const deps = makeDeps({ findSessionByConvoId: () => session, ownerName: () => 'alice' });
    const consume = createJournalInputConsumer(deps);
    consume(baseFrame({ sent_tz: 'Europe/Berlin', ts: 500, payload: { body: 'hi', sent_tz: 'UTC' } }));
    expect(deps.routeTextToSession.mock.calls[0][2]).toMatchObject({ sentTz: 'Europe/Berlin', ts: 500 });
    expect(session.lastUserZone).toBe('Europe/Berlin');
    consume(baseFrame({ seq: 2, sent_tz: '+05:00', payload: { body: 'hi', sent_tz: 'UTC' } }));
    expect(deps.routeTextToSession.mock.calls[1][2].sentTz).toBeNull();
    expect(session.lastUserZone).toBeNull();
    consume(baseFrame({ seq: 3, sender: 'user:bob', sent_tz: 'UTC' }));
    expect(session.lastUserZone).toBeNull();
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(2);
    consume(baseFrame({ seq: 4, type: 'prompt_reply', sent_tz: 'Asia/Tokyo', payload: { choice: 'yes' } }));
    expect(session.lastUserZone).toBe('Asia/Tokyo');
    expect(deps.routePromptReply.mock.calls[0][2]).toMatchObject({ sentTz: 'Asia/Tokyo', ts: 1000 });
    consume(baseFrame({ seq: 5, type: 'prompt_reply', payload: { choice: 'yes' } }));
    expect(session.lastUserZone).toBe('Asia/Tokyo');
    consume(baseFrame({ seq: 6, payload: { body: 'hi' } }));
    expect(session.lastUserZone).toBeNull();
  });

  it('takes the zone of the owner’s reply or tap on an integration’s item, not of the integration’s own comment', () => {
    const source = { type: 'integration', name: 'CI' };
    const act = (comment) => {
      const session = { lastUserZone: 'Europe/Berlin' };
      const deps = makeDeps({ findSessionByConvoId: () => session, routeItemToSession: vi.fn() });
      const payload = { item_id: 'sample', num: 1, action: 'commented', kind: 'task', title: 'Build', source, comment };
      createJournalInputConsumer(deps)(baseFrame({ type: 'item', sent_tz: 'Asia/Tokyo', payload }));
      return [session.lastUserZone, deps.routeItemToSession.mock.calls[0][2].sentTz];
    };
    expect(act({ body: 'done' })).toEqual(['Asia/Tokyo', 'Asia/Tokyo']);
    expect(act({ body: 'Retry', source, meta: { action: 'Retry' } })).toEqual(['Asia/Tokyo', 'Asia/Tokyo']);
    expect(act({ body: 'failed', source })).toEqual(['Europe/Berlin', undefined]);
  });

  it('takes a request from a people chat only from the user', () => {
    const session = {};
    const deps = makeDeps({ findSessionByConvoId: () => session });
    const consumer = createJournalInputConsumer(deps);
    const payload = { body: 'hi', people_chat_work: { v: 1, work_id: 'cw_1' } };
    consumer(baseFrame({ payload }));
    expect(deps.routeTextToSession.mock.calls[0][2].peopleChatWork).toEqual(payload.people_chat_work);
    deps.routeTextToSession.mockClear();
    for (const sender of ['person:priya', 'journal', 'agent:box-2']) consumer(baseFrame({ seq: 2, sender, payload }));
    for (const [, , ctx] of deps.routeTextToSession.mock.calls) expect(ctx).not.toHaveProperty('peopleChatWork');
  });

  it('routes a text event for a known session to routeTextToSession with the trimmed body and username', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ payload: { body: '  hello there  ' } }));
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    const [session, body, ctx] = deps.routeTextToSession.mock.calls[0];
    expect(session).toEqual({ claudeSessionId: 'convo-1', lastUserZone: null });
    expect(body).toBe('hello there');
    expect(ctx).toEqual({ username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' });
  });

  it('hands routeTextToSession the frame\'s seq and convo id, so the turn can name the message that started it', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ seq: 42, payload: { body: 'go' } }));
    const [, , ctx] = deps.routeTextToSession.mock.calls[0];
    expect(ctx).toMatchObject({ seq: 42, convoId: 'convo-1', username: 'alice' });
  });

  it('skips a text event with no usable body (missing/non-string), logs, never throws', () => {
    const deps = makeDeps();
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame({ payload: {} }))).not.toThrow();
    expect(() => consumer(baseFrame({ payload: { body: '   ' } }))).not.toThrow();
    expect(() => consumer(baseFrame({ payload: null }))).not.toThrow();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('ignores a flagged fallback text (journal mirror of an item marker) for a live session — no route, no warn', () => {
    // Spec: docs/superpowers/specs/2026-09-08-task-decision-tracker-design.md
    // "Old-client fallback" — the journal mirrors an item marker as a plain
    // `text` event for pre-tracker clients. The marker path already
    // delivered the turn, so this frame must be silence: no routeTextToSession
    // call, and (being an ordinary, expected frame, not an anomaly) no warn.
    const deps = makeDeps();
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      payload: { body: '📌 Task #1 "x" — alice commented:\nhi', fallback_for: 'item', item_id: 'it_1', num: 1, action: 'commented' },
    }));
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(warnings.length).toBe(0);
  });

  it('routes the same text frame as usual when it carries no fallback_for flag', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      payload: { body: '📌 Task #1 "x" — alice commented:\nhi', item_id: 'it_1', num: 1, action: 'commented' },
    }));
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    const [session, body, ctx] = deps.routeTextToSession.mock.calls[0];
    expect(session).toEqual({ claudeSessionId: 'convo-1', lastUserZone: null });
    expect(body).toBe('📌 Task #1 "x" — alice commented:\nhi');
    expect(ctx).toEqual({ username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' });
  });

  it('routes a prompt_reply event for a known session to routePromptReply with target_seq/choice/text', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'prompt_reply', payload: { target_seq: 5, choice: 'opt_a', text: null } }));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    const [session, answer, ctx] = deps.routePromptReply.mock.calls[0];
    expect(session).toEqual({ claudeSessionId: 'convo-1' });
    expect(answer).toEqual({ target_seq: 5, choice: 'opt_a', text: null });
    // The reply row itself, which the answer's turn cites as its cause.
    expect(ctx).toEqual({ username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' });
  });

  it('only an answer to a pending prompt names its reply row; a picker tap does not', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ seq: 7, type: 'prompt', sender: 'agent:box-a', payload: { question: 'Model?', mode: 'pick_one', options: [{ id: 'model-sonnet', label: 'Sonnet', value: 'model:sonnet' }] } }));
    consumer(baseFrame({ seq: 8, type: 'prompt_reply', payload: { target_seq: 7, choice: 'model:sonnet', text: null } }));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    const [, answer, ctx] = deps.routePromptReply.mock.calls[0];
    expect(answer.picker).toBe(true);
    expect(ctx).toEqual({ username: 'alice', ts: 1000, sentTz: null });
  });

  it('a prompt_reply with a missing payload still dispatches with null-ish fields rather than throwing', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame({ type: 'prompt_reply', payload: undefined }))).not.toThrow();
    expect(deps.routePromptReply).toHaveBeenCalledWith(
      { claudeSessionId: 'convo-1' },
      { target_seq: undefined, choice: null, text: null },
      { username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' },
    );
  });

  it('unknown/dead session (convo_id has no live session): logs, notices, never throws, never routes', () => {
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => null) });
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame())).not.toThrow();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'text', username: 'alice' });
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('control convo: text is dispatched to handleControlCommand, not to session routing', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ convo_id: 'control-1', payload: { body: '  new /tmp/foo  ' } }));
    expect(deps.handleControlCommand).toHaveBeenCalledWith('new /tmp/foo', { username: 'alice' });
    expect(deps.findSessionByConvoId).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('control convo: prompt_reply is ignored (control convo only understands commands)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ convo_id: 'control-1', type: 'prompt_reply', payload: { target_seq: 1, choice: 'a' } }));
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
    expect(deps.routePromptReply).not.toHaveBeenCalled();
  });

  it('control convo: an empty/whitespace-only command body is dropped silently', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ convo_id: 'control-1', payload: { body: '   ' } }));
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
  });

  it('a non-control convo never has its text treated as a command, even if it looks like one', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ payload: { body: 'new project' } }));
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).toHaveBeenCalledWith(
      { claudeSessionId: 'convo-1', lastUserZone: null }, 'new project', { username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' },
    );
  });

  it('never throws even when every injected function throws', () => {
    const deps = makeDeps({
      findSessionByConvoId: vi.fn(() => { throw new Error('boom-lookup'); }),
    });
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame())).not.toThrow();
    expect(warnings.some(w => /boom-lookup/.test(w))).toBe(true);
  });

  it('malformed frame (null, non-object, missing fields) is ignored, never throws', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(null)).not.toThrow();
    expect(() => consumer(undefined)).not.toThrow();
    expect(() => consumer({})).not.toThrow();
    expect(() => consumer('not-an-object')).not.toThrow();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });
});

// Staleness guard: prompt_reply.target_seq must reference the LATEST prompt
// the bridge published into that convo, or the reply is refused — a delayed
// reply must never mis-answer a newer prompt that superseded the one the
// user was looking at. Prompt seqs are recorded from the bridge's own
// published `prompt` frames echoing back on the socket (sender agent:*),
// BEFORE the user:* input filter.
describe('createJournalInputConsumer — prompt_reply staleness (target_seq)', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn(() => ({ claudeSessionId: 'convo-1' })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      noticeStalePromptReply: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  const promptFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: { question: 'Continue?', options: [{ id: 'opt-0', label: 'Yes' }] },
  });

  const replyFrame = (targetSeq, convoId = 'convo-1') => baseFrame({
    seq: 100, convo_id: convoId, type: 'prompt_reply',
    payload: { target_seq: targetSeq, choice: 'Yes', text: null },
  });

  it('a reply whose target_seq matches the latest recorded prompt seq is routed', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(promptFrame(10));
    consumer(replyFrame(10));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('a stale target_seq (an older prompt was superseded) is refused with a notice, never routed', () => {
    const deps = makeDeps();
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    consumer(promptFrame(10));
    consumer(promptFrame(15)); // newer prompt supersedes seq 10
    consumer(replyFrame(10));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledWith('convo-1', {
      username: 'alice', targetSeq: 10, latestSeq: 15,
    });
    expect(warnings.some(w => /stale/i.test(w))).toBe(true);
  });

  it('no recorded prompt seq for the convo (e.g. bridge restarted live-only): reply is accepted as before', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(replyFrame(10));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('a reply with no target_seq set is accepted (nothing to check against)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(promptFrame(10));
    consumer(baseFrame({ type: 'prompt_reply', payload: { target_seq: null, choice: 'Yes', text: null } }));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('prompt seqs are tracked per convo — a newer prompt in convo B does not staleness-refuse convo A', () => {
    const deps = makeDeps({ findSessionByConvoId: vi.fn((id) => ({ claudeSessionId: id })) });
    const consumer = createJournalInputConsumer(deps);
    consumer(promptFrame(10, 'convo-a'));
    consumer(promptFrame(50, 'convo-b'));
    consumer(replyFrame(10, 'convo-a'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('recording happens before the user:* filter — an agent-sender prompt frame is still recorded', () => {
    // (This is the normal case: the bridge's own published prompts come back
    // as agent:<device>. The previous tests already exercise it implicitly;
    // this one pins it explicitly against a future "filter first" refactor.)
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ seq: 7, sender: 'agent:some-other-box', type: 'prompt', payload: { question: 'q' } }));
    consumer(replyFrame(3)); // stale vs the recorded 7
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalled();
  });

  it('works without a noticeStalePromptReply callback (optional dep): still refuses, still logs, never throws', () => {
    const deps = makeDeps({ noticeStalePromptReply: undefined });
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    consumer(promptFrame(10));
    expect(() => consumer(replyFrame(5))).not.toThrow();
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(warnings.some(w => /stale/i.test(w))).toBe(true);
  });
});

// Issue #98: the staleness guard used to record EVERY published prompt event
// — including the /model, /effort and /mode pickers and the queued-while-busy
// "📨 Queued" notification, none of which create pending-answer state the
// reply guard could meaningfully compare against. A picker mirrored between
// a real prompt and the user's reply made the guard falsely refuse the reply
// as "superseded". Only answerable prompts may advance the guard; a reply to
// a genuinely replaced answerable prompt must still be refused.
describe('createJournalInputConsumer — non-answerable prompts must not supersede replies (issue #98)', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn((id) => ({ claudeSessionId: id })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      noticeStalePromptReply: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  // AskUserQuestion set, exactly as sendAllQuestions journals it (option ids
  // opt_a, opt_b, …) — creates waitingForAnswer state: answerable.
  const questionFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Which approach?', mode: 'pick_one',
      options: [{ id: 'opt_a', label: 'Approach A', value: 'Approach A' }, { id: 'opt_b', label: 'Approach B', value: 'Approach B' }],
    },
  });

  // iv-mode TUI prompt, exactly as promptButtons() journals it — creates
  // pendingInteractivePrompt state: answerable.
  const ivPromptFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Proceed?', mode: 'pick_one',
      options: [{ id: 'prompt-opt-0', label: 'Yes', value: 'prompt-opt:0' }, { id: 'prompt-opt-1', label: 'No', value: 'prompt-opt:1' }],
    },
  });

  // No-arg /model picker (modelButtons() shape) — answered via Matrix button
  // values (model:<alias>), never via prompt_reply: NOT answerable.
  const modelPickerFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Current model: sonnet', mode: 'pick_one',
      options: [{ id: 'model-sonnet', label: 'Sonnet', value: 'model:sonnet' }, { id: 'model-opus', label: 'Opus', value: 'model:opus' }],
    },
  });

  const effortPickerFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Effort level', mode: 'pick_one',
      options: [{ id: 'effort-low', label: 'Low', value: 'effort:low' }, { id: 'effort-high', label: 'High', value: 'effort:high' }],
    },
  });

  const modeToggleFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Mode: interactive', mode: 'pick_one',
      options: [{ id: 'mode-print', label: 'Switch to non-interactive', value: 'mode:print' }],
    },
  });

  // Queued-while-busy notification (index.js's queue-action buttons) — NOT
  // answerable.
  const queueNotifFrame = (seq, convoId = 'convo-1') => baseFrame({
    seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: '📨 Queued (1): hello', mode: 'pick_one',
      options: [{ id: 'cancel', label: '✕ Cancel', value: 'cancel:0' }, { id: 'interrupt', label: '⚡ Send now', value: 'interrupt' }],
    },
  });

  const replyFrame = (targetSeq, convoId = 'convo-1') => baseFrame({
    seq: 100, convo_id: convoId, type: 'prompt_reply',
    payload: { target_seq: targetSeq, choice: 'opt_a', text: null },
  });

  it('a model picker mirrored between a question and its reply does not supersede the question', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(questionFrame(10));
    consumer(modelPickerFrame(12)); // interleaved picker — unrelated to the pending question
    consumer(replyFrame(10));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('effort and mode pickers do not supersede a pending iv TUI prompt', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(ivPromptFrame(20));
    consumer(effortPickerFrame(21));
    consumer(modeToggleFrame(22));
    consumer(replyFrame(20));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('a queued-message notification does not supersede a pending question', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(questionFrame(10));
    consumer(queueNotifFrame(11)); // user queued a message while busy — still answering seq 10
    consumer(replyFrame(10));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('a genuinely superseded answerable prompt is still refused (question replaced by a newer question)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(questionFrame(10));
    consumer(questionFrame(15)); // a NEW question set replaced the one at 10
    consumer(replyFrame(10));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledWith('convo-1', {
      username: 'alice', targetSeq: 10, latestSeq: 15,
    });
  });

  it('an answerable prompt of a different shape still supersedes (iv prompt after a question)', () => {
    // Both shapes create pending-answer state, and journalRoutePromptReply
    // resolves iv prompts FIRST — accepting the old reply here would
    // mis-answer the newer TUI prompt, so refusal is the fail-safe outcome.
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(questionFrame(10));
    consumer(ivPromptFrame(15));
    consumer(replyFrame(10));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalled();
  });

  it('pickers alone never record a guard seq — a reply then fails open exactly like an unrecorded convo', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(modelPickerFrame(12));
    consumer(queueNotifFrame(13));
    consumer(replyFrame(5)); // nothing answerable was ever recorded
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('exposes evictConvo(convoId): teardown clears the guard for that convo only', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    expect(typeof consumer.evictConvo).toBe('function');
    consumer(questionFrame(10, 'convo-a'));
    consumer(questionFrame(20, 'convo-b'));
    consumer.evictConvo('convo-a');
    // convo-a: record evicted — a late reply fails open (accepted), the same
    // contract as a bridge restart.
    consumer(replyFrame(3, 'convo-a'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
    // convo-b: untouched — its guard still refuses a stale reply.
    consumer(replyFrame(3, 'convo-b'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.noticeStalePromptReply).toHaveBeenCalledWith('convo-b', {
      username: 'alice', targetSeq: 3, latestSeq: 20,
    });
  });

  it('evictConvo tolerates unknown convo ids and non-string input', () => {
    const consumer = createJournalInputConsumer(makeDeps());
    expect(() => consumer.evictConvo('never-seen')).not.toThrow();
    expect(() => consumer.evictConvo(null)).not.toThrow();
    expect(() => consumer.evictConvo(undefined)).not.toThrow();
  });

  it('evictConvo cancels live queue cards before clearing the queue and registry', () => {
    const order = [];
    const emitRelease = vi.fn((convoId, release) => {
      order.push(`release:${release.releasedIds[0]}`);
      expect(convoId).toBe('convo-1');
      return true; // durable emit — the fail-closed gate only clears on success
    });
    const consumer = createJournalInputConsumer(makeDeps({ emitRelease }));
    consumer.queueRelease.noteQueued('convo-1', {
      promptId: 'pr_1',
      itemId: 'pr_1::0',
    });
    consumer.queueRelease.noteQueued('convo-1', {
      promptId: 'pr_2',
      itemId: 'pr_2::0',
    });

    consumer.evictConvo('convo-1', {
      clearQueue: () => order.push('clear'),
    });

    expect(order).toEqual(['release:pr_1::0', 'release:pr_2::0', 'clear']);
    expect(emitRelease).toHaveBeenNthCalledWith(1, 'convo-1', {
      promptId: 'pr_1',
      action: 'cancel',
      releasedIds: ['pr_1::0'],
    });
    expect(emitRelease).toHaveBeenNthCalledWith(2, 'convo-1', {
      promptId: 'pr_2',
      action: 'cancel',
      releasedIds: ['pr_2::0'],
    });
    expect(consumer.queueRelease.listLive('convo-1')).toEqual([]);

    consumer.evictConvo('convo-1', {
      clearQueue: () => order.push('clear-again'),
    });
    expect(emitRelease).toHaveBeenCalledTimes(2);
    expect(order.at(-1)).toBe('clear-again');
  });
});

// Auto-resume seam: the idle reaper silently kills sessions assuming "the
// next user message auto-resumes" — true for Matrix room messages, but the
// journal path used to dead-end with "no longer active". A text or media
// (file/image) event for an unknown convo now gives the caller a chance to
// respawn the session (from persisted state) before declaring it dead.
// prompt_reply is NOT resumed: the pending prompt died with the process, so
// an answer has nothing valid to land on.
describe('createJournalInputConsumer — auto-resume of reaped sessions (resumeSessionForConvo)', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn(() => null),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      resumeSessionForConvo: vi.fn(() => ({ claudeSessionId: 'convo-1', resumed: true })),
      log: silentLog,
      ...overrides,
    };
  }

  it('a text event for an unknown convo resumes the session and routes the text to it, with no unknown-convo notice', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ payload: { body: '  hello again  ' } }));
    expect(deps.resumeSessionForConvo).toHaveBeenCalledWith('convo-1', { username: 'alice' });
    expect(deps.routeTextToSession).toHaveBeenCalledWith(
      { claudeSessionId: 'convo-1', resumed: true, lastUserZone: null }, 'hello again', { username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' },
    );
    expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('resume returning null falls back to the unknown-convo notice, never routes', () => {
    const deps = makeDeps({ resumeSessionForConvo: vi.fn(() => null) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame());
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'text', username: 'alice' });
  });

  it('resume throwing is tolerated: logs, falls back to the unknown-convo notice, never crashes', () => {
    const deps = makeDeps({ resumeSessionForConvo: vi.fn(() => { throw new Error('boom-resume'); }) });
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame())).not.toThrow();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'text', username: 'alice' });
    expect(warnings.some(w => /boom-resume/.test(w))).toBe(true);
  });

  it('a prompt_reply for an unknown convo is never resumed — notice as before', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'prompt_reply', payload: { target_seq: 5, choice: 'opt_a', text: null } }));
    expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'prompt_reply', username: 'alice' });
  });

  it('a text event with no usable body never triggers a resume (no session spawned for a blank message)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ payload: { body: '   ' } }));
    consumer(baseFrame({ payload: {} }));
    expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('a known live session never triggers a resume', () => {
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => ({ claudeSessionId: 'convo-1' })) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame());
    expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
  });

  it('without a resumeSessionForConvo dep, unknown-convo behavior is unchanged (notice, no route)', () => {
    const deps = makeDeps({ resumeSessionForConvo: undefined });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame());
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'text', username: 'alice' });
  });

  // Restart carry-on (Task 3 review, Finding 1): the isResumePickerTap unit
  // tests above only cover the pure predicate — they say nothing about
  // whether the GATE actually wires it in. These drive the gate through the
  // real onJournalEvent entry point (registering a picker frame, then
  // replying to it), the same way the picker-dispatch tests below do, so a
  // stubbed gate that trusts value shape alone (`choice.startsWith('resume:')`)
  // or that drops convo/frame scoping would fail them.
  describe('restart carry-on: verified resume taps', () => {
    const resumeCard = (seq, value, convoId = 'convo-1') => baseFrame({
      seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
      payload: { question: 'Carry on?', options: [{ id: 'resume-x', value }] },
    });

    const resumeReply = (targetSeq, choice, convoId = 'convo-1') => baseFrame({
      seq: 200, convo_id: convoId, type: 'prompt_reply',
      payload: { target_seq: targetSeq, choice, text: null },
    });

    it('a resume: choice whose target_seq names the frame that offered it DOES resume', () => {
      const deps = makeDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(resumeCard(12, 'resume:convo-1'));       // bridge-published carry-on card
      consumer(resumeReply(12, 'resume:convo-1'));       // matching verified tap
      expect(deps.resumeSessionForConvo).toHaveBeenCalledWith('convo-1', { username: 'alice' });
      expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
      expect(deps.routePromptReply.mock.calls[0][1]).toEqual({
        target_seq: 12, choice: 'resume:convo-1', text: null, picker: true,
      });
    });

    it('a resume: choice with NO registered frame does NOT resume — unknown-convo notice instead', () => {
      const deps = makeDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(resumeReply(12, 'resume:convo-1')); // no card was ever published at seq 12
      expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
      expect(deps.routePromptReply).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'prompt_reply', username: 'alice' });
    });

    it('a resume: choice whose target_seq names a frame that offered a DIFFERENT value does NOT resume', () => {
      const deps = makeDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(resumeCard(12, 'resume:other-convo'));
      consumer(resumeReply(12, 'resume:convo-1')); // not the value that frame offered
      expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
      expect(deps.routePromptReply).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'prompt_reply', username: 'alice' });
    });

    it('a resume: choice does not resume via a picker frame recorded for a DIFFERENT convo (convo scoping)', () => {
      const deps = makeDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(resumeCard(12, 'resume:convo-a', 'convo-a'));
      consumer(resumeReply(12, 'resume:convo-a', 'convo-b')); // same seq/value, different convo
      expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
      expect(deps.routePromptReply).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-b', { type: 'prompt_reply', username: 'alice' });
    });
  });

  // /sleep card taps outlive the session that published the card: the buttons
  // act on the host, and the idle reaper removes the session (immediately for
  // Codex, on process close for Claude) long before a walk-away user taps.
  describe('sleep card: verified sleep taps route without a session', () => {
    const sleepCard = (seq, convoId = 'convo-1') => baseFrame({
      seq, convo_id: convoId, sender: 'agent:box-2', type: 'prompt',
      payload: {
        question: 'Sleep this box now?',
        options: [
          { id: 'sleep-confirm', value: 'sleep:confirm' },
          { id: 'sleep-cancel', value: 'sleep:cancel' },
        ],
      },
    });
    const sleepReply = (targetSeq, choice, convoId = 'convo-1') => baseFrame({
      seq: 300, convo_id: convoId, type: 'prompt_reply',
      payload: { target_seq: targetSeq, choice, text: null },
    });
    const sessionlessDeps = () => ({ ...makeDeps(), routeSessionlessPickerTap: vi.fn() });

    it('a sleep:confirm tap on the card it targets, with no session, goes to routeSessionlessPickerTap', () => {
      const deps = sessionlessDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routeSessionlessPickerTap).toHaveBeenCalledWith('convo-1', { target_seq: 20, choice: 'sleep:confirm' }, { username: 'alice' });
      expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
      expect(deps.routePromptReply).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
    });

    it('a sleep:cancel tap routes the same way', () => {
      const deps = sessionlessDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer(sleepReply(20, 'sleep:cancel'));
      expect(deps.routeSessionlessPickerTap).toHaveBeenCalledWith('convo-1', { target_seq: 20, choice: 'sleep:cancel' }, { username: 'alice' });
    });

    it('a sleep: choice with no registered frame is NOT routed — unknown-convo notice as before', () => {
      const deps = sessionlessDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routeSessionlessPickerTap).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'prompt_reply', username: 'alice' });
    });

    it('a sleep: choice the targeted frame never offered is NOT routed', () => {
      const deps = sessionlessDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer(sleepReply(20, 'sleep:now'));
      expect(deps.routeSessionlessPickerTap).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).toHaveBeenCalled();
    });

    it('still routes after evictConvo (session teardown), which is exactly when a walk-away tap arrives', () => {
      const deps = sessionlessDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer.evictConvo('convo-1');
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routeSessionlessPickerTap).toHaveBeenCalledWith('convo-1', { target_seq: 20, choice: 'sleep:confirm' }, { username: 'alice' });
      expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
    });

    it('is single-use: a second tap (double-tap, client retry) does not run the host command again', () => {
      const deps = sessionlessDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer(sleepReply(20, 'sleep:confirm'));
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routeSessionlessPickerTap).toHaveBeenCalledTimes(1);
      expect(deps.noticeUnknownConvo).toHaveBeenCalledTimes(1);
    });

    it('a tap answered while the session was live consumes the frame for the sessionless path too', () => {
      let live = { alive: true, roomId: '!room' };
      const deps = { ...sessionlessDeps(), findSessionByConvoId: () => live };
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer(sleepReply(20, 'sleep:cancel'));
      expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
      expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ choice: 'sleep:cancel', picker: true });
      live = null;
      consumer(sleepReply(20, 'sleep:cancel'));
      expect(deps.routeSessionlessPickerTap).not.toHaveBeenCalled();
      expect(deps.noticeUnknownConvo).toHaveBeenCalledTimes(1);
    });

    it('still dispatches as a picker tap when the session was respawned after teardown (pickerFrames evicted)', () => {
      let live = null;
      const deps = { ...sessionlessDeps(), findSessionByConvoId: () => live };
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer.evictConvo('convo-1');       // reaper tore the session down
      live = { alive: true, roomId: '!room' }; // something respawned it before the tap
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
      expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ choice: 'sleep:confirm', picker: true });
      expect(deps.routeSessionlessPickerTap).not.toHaveBeenCalled();
      // ...and it was consumed: a retry is an ordinary (non-picker) answer at
      // most, never a second picker dispatch, and never a sessionless route.
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routePromptReply.mock.calls.filter(c => c[1]?.picker)).toHaveLength(1);
      live = null;
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.routeSessionlessPickerTap).not.toHaveBeenCalled();
    });

    it('without the dep, a sessionless sleep tap falls back to the unknown-convo notice', () => {
      const deps = makeDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(sleepCard(20));
      consumer(sleepReply(20, 'sleep:confirm'));
      expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'prompt_reply', username: 'alice' });
    });
  });

  // The login-expired card is posted when Claude can't reply, and the user may
  // tap Log in after the idle reaper took the session: a verified tap wakes
  // the session and then dispatches as a picker tap, like a typed /login.
  describe('login card: a verified Log in tap wakes a reaped session', () => {
    const loginCard = (seq, sender = 'agent:box-2') => baseFrame({
      seq, sender, type: 'prompt',
      payload: { question: 'Claude\'s login has expired', options: [{ id: 'login-start', value: 'login:start' }] },
    });
    const loginReply = (targetSeq, choice = 'login:start') => baseFrame({
      seq: 300, type: 'prompt_reply',
      payload: { target_seq: targetSeq, choice, text: null },
    });
    const woken = { claudeSessionId: 'convo-1', alive: true };

    it('resumes the session and routes the tap as a picker tap', () => {
      const deps = { ...makeDeps(), resumeSessionForConvo: vi.fn(() => woken) };
      const consumer = createJournalInputConsumer(deps);
      consumer(loginCard(20));
      consumer(loginReply(20));
      expect(deps.resumeSessionForConvo).toHaveBeenCalledWith('convo-1', { username: 'alice' });
      expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
      expect(deps.routePromptReply.mock.calls[0][0]).toBe(woken);
      expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ choice: 'login:start', picker: true });
      expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
    });

    it('still works after evictConvo (session teardown)', () => {
      const deps = { ...makeDeps(), resumeSessionForConvo: vi.fn(() => woken) };
      const consumer = createJournalInputConsumer(deps);
      consumer(loginCard(20));
      consumer.evictConvo('convo-1');
      consumer(loginReply(20));
      expect(deps.resumeSessionForConvo).toHaveBeenCalledTimes(1);
      expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ choice: 'login:start', picker: true });
    });

    it('is single-use: a second tap does not log in again', () => {
      const deps = { ...makeDeps(), resumeSessionForConvo: vi.fn(() => woken) };
      const consumer = createJournalInputConsumer(deps);
      consumer(loginCard(20));
      consumer(loginReply(20));
      consumer(loginReply(20));
      expect(deps.routePromptReply.mock.calls.filter(c => c[1]?.picker)).toHaveLength(1);
    });

    it('does not wake anything for a login: choice no bridge card offered', () => {
      const deps = { ...makeDeps(), resumeSessionForConvo: vi.fn(() => woken) };
      const consumer = createJournalInputConsumer(deps);
      consumer(loginCard(20, 'user:alice')); // a client-published lookalike
      consumer(loginReply(20));
      consumer(loginReply(21));
      expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
      expect(deps.routePromptReply).not.toHaveBeenCalled();
    });

    it('does not wake anything for a value the card never offered', () => {
      const deps = { ...makeDeps(), resumeSessionForConvo: vi.fn(() => woken) };
      const consumer = createJournalInputConsumer(deps);
      consumer(loginCard(20));
      consumer(loginReply(20, 'login:logout'));
      expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
    });
  });
});

// The wiring half of the auto-resume seam: index.js can't be imported
// in-process, so pin by source inspection that (a) the journal input
// consumer is actually handed a resumeSessionForConvo (the lib treats it as
// optional, so omitting it silently reverts to the "no longer active" dead
// end), and (b) the journal resume path (journalResumeConvo) routes through
// resumePersistedSession — the single shared respawn helper — instead of
// reimplementing resume inline, and suppresses the helper's own room-facing
// notice so a resume triggered from the journal produces exactly one
// journal message. (Matrix had its own room.message auto-resume branch
// through this same helper; it was removed in Task 4, leaving the journal
// path as the sole caller.)
describe('index.js journal input consumer — auto-resume wiring (source inspection)', () => {
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');

  it('passes resumeSessionForConvo to createJournalInputConsumer', () => {
    const start = src.indexOf('createJournalInputConsumer({');
    expect(start).toBeGreaterThan(-1);
    // The deps object's last property is `log:` — a plain `});` search would
    // stop inside the handleControlCommand callback body.
    const end = src.indexOf('log: console,', start);
    expect(end).toBeGreaterThan(start);
    const args = src.slice(start, end);
    expect(args).toMatch(/\bresumeSessionForConvo\b/);
  });

  it('the journal resume path routes through the single shared respawn helper', () => {
    // Originally pinned "1 function declaration + at least 2 call sites
    // (Matrix handler, journal resume)" — the Matrix auto-resume branch was
    // removed in Task 4, so only the journal call site remains. The
    // surviving invariant: resume isn't reimplemented inline in the journal
    // path — journalResumeConvo still calls the one shared helper (1
    // declaration + at least 1 call site).
    const uses = src.match(/\bresumePersistedSession\(/g) || [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
  });

  it('a journal-triggered resume produces ONE journal message, not two', () => {
    // journalResumeConvo posts its own "Session was idle" journal notice, so
    // it must tell the shared helper NOT to also mirror the room-facing
    // "Auto-resuming session…" notice into the journal — Matron users were
    // getting both.
    //
    // The suppression itself now lives one level down, in resumeSleepingSession
    // — the body journalResumeConvo shares with the by-room wake the inbound
    // agent-chat path uses. So this pins the pair: the shared body suppresses
    // the mirror exactly when it published a notice of its own, and
    // journalResumeConvo always hands it a convo id to publish into (so its
    // own branch is unconditionally the one-message one).
    const sStart = src.indexOf('function resumeSleepingSession(');
    expect(sStart).toBeGreaterThan(-1);
    const shared = src.slice(sStart, src.indexOf('\nfunction ', sStart + 1));
    expect(shared).toMatch(/if \(noticeConvoId\) \{[\s\S]*?journalPublishNotice\(noticeConvoId, noticeText, notice, options\);\s*\}/);
    expect(shared).toMatch(/resumePersistedSession\(roomId, prev, \{ skipJournalMirror: !!noticeConvoId \}\)/);

    const start = src.indexOf('function journalResumeConvo(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    expect(body).toMatch(/resumeSleepingSession\(roomId, prev, convoId, noticeText, noticeFields\)/);

    // …and the helper threads that flag into the sendToRoom carrying the
    // notice (the session's own sendCallback stays mirrored). Bound
    // the slice at the next surviving section header (Local HTTP API, which
    // now immediately follows resumePersistedSession — the old anchor,
    // `// --- Matrix Message Handler ---`, was deleted in Task 4) so the
    // body stays scoped to resumePersistedSession itself; assert hEnd was
    // actually found so a future rename can't silently widen this slice to
    // near-EOF and pass by accident again.
    const hStart = src.indexOf('function resumePersistedSession(');
    const hEnd = src.indexOf('\n// --- Local HTTP API ---', hStart);
    expect(hEnd).toBeGreaterThan(hStart);
    const hBody = src.slice(hStart, hEnd);
    expect(hBody).toMatch(/skipJournalMirror = false/);
    expect(hBody).toMatch(/sendToRoom\(roomId, text, \{ skipJournalMirror, \.\.\.noticeOptions\('resume', text, \{ resumeEvent: 'resuming' \}\) \}\)/);
  });

  it('resumes the active provider with its provider-specific native session ID', () => {
    const start = src.indexOf('function resumePersistedSession(');
    const end = src.indexOf('\n// --- Local HTTP API ---', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);

    expect(body).toContain('const resumeSessionId = activeState.sessionId;');
    expect(body).toMatch(/createSession\(roomId, prev\.workdir \|\| DEFAULT_WORKDIR, resumeSessionId,/);
    expect(body).toContain('if (resumeSessionId) enterResumeHold(newSession);');
    expect(body).not.toMatch(/createSession\([^\n]+prev\.sessionId/);
  });
});

// The payload classifier behind the issue #98 fix. Option IDs are
// bridge-controlled constants (never user/model text), which is what makes
// shape-matching on them safe.
describe('promptExpectsReply', () => {
  it('is true for AskUserQuestion option sets (opt_a, opt_b, …)', () => {
    expect(promptExpectsReply({ options: [{ id: 'opt_a', label: 'A' }, { id: 'opt_b', label: 'B' }] })).toBe(true);
  });

  it('is true for iv TUI prompt option sets (prompt-opt-<n>)', () => {
    expect(promptExpectsReply({ options: [{ id: 'prompt-opt-0', label: 'Yes' }, { id: 'prompt-opt-1', label: 'No' }] })).toBe(true);
  });

  it('is false for model/effort/mode pickers and timer confirmation cards', () => {
    expect(promptExpectsReply({ options: [{ id: 'model-sonnet', label: 'Sonnet' }] })).toBe(false);
    expect(promptExpectsReply({ options: [{ id: 'effort-high', label: 'High' }] })).toBe(false);
    expect(promptExpectsReply({ options: [{ id: 'mode-print', label: 'Print' }] })).toBe(false);
    // Load-bearing for /timer: the set card must not advance the staleness
    // guard, or setting a timer would make the NEXT genuine reply "stale".
    expect(promptExpectsReply({ options: [{ id: 'timer-cancel-5', label: '🚫 Cancel timer' }] })).toBe(false);
    // Same for the /sleep confirmation card.
    expect(promptExpectsReply({ options: [{ id: 'sleep-confirm', label: '😴 Sleep now' }] })).toBe(false);
    // And the "for new chats too?" card.
    expect(promptExpectsReply({ options: [{ id: 'defaults-no', label: 'No' }, { id: 'defaults-yes', label: 'Yes' }] })).toBe(false);
  });

  it('is false for queue-notification action buttons (cancel/interrupt)', () => {
    expect(promptExpectsReply({ options: [{ id: 'cancel', label: '✕ Cancel' }, { id: 'interrupt', label: '⚡ Send now' }] })).toBe(false);
  });

  it('is false for a structured queued_release card (kind check, no options array)', () => {
    // Load-bearing: the queued_release card payload has NO `options` array, so
    // without the explicit kind short-circuit promptExpectsReply would default
    // to TRUE, advance the staleness guard on the card's own seq, and then
    // wrongly refuse the NEXT genuine prompt reply as stale. The kind check
    // keeps the card non-answerable regardless of its (absent) options.
    expect(promptExpectsReply({ kind: 'queued_release', prompt_id: 'pr_1', items: [{ id: 'pr_1::0', text: 'hi' }] })).toBe(false);
    // Even if a future card grows an answerable-looking options array, the kind
    // wins.
    expect(promptExpectsReply({ kind: 'queued_release', options: [{ id: 'opt_a', label: 'A' }] })).toBe(false);
  });

  it('defaults to true (guard stays active) for unrecognized or missing option shapes', () => {
    // Fails safe: an unknown future prompt kind is guarded (worst case a
    // refusal notice), never silently unguarded.
    expect(promptExpectsReply({ options: [{ id: 'something-new', label: 'X' }] })).toBe(true);
    expect(promptExpectsReply({ options: [] })).toBe(true);
    expect(promptExpectsReply({})).toBe(true);
    expect(promptExpectsReply(null)).toBe(true);
    expect(promptExpectsReply({ options: 'not-an-array' })).toBe(true);
  });

  it('a mixed set with any answerable-looking option stays guarded', () => {
    expect(promptExpectsReply({ options: [{ id: 'model-sonnet' }, { id: 'opt_a' }] })).toBe(true);
  });

  it('classifies a permission card as a non-answerable picker frame', () => {
    const payload = {
      question: '🔐 Permission: Claude wants to run Bash',
      options: [
        { id: 'perm-allow', label: 'Allow once', value: 'perm:01234567-89ab-cdef-0123-456789abcdef:allow' },
        { id: 'perm-always', label: 'Always allow Bash (session)', value: 'perm:01234567-89ab-cdef-0123-456789abcdef:always' },
        { id: 'perm-deny', label: 'Deny', value: 'perm:01234567-89ab-cdef-0123-456789abcdef:deny' },
      ],
      mode: 'pick_one',
    };
    expect(isPickerFrame(payload)).toBe(true);
    expect(promptExpectsReply(payload)).toBe(false);
  });
});

// Client-sent media (file/image/voice-note) events: a `type:'file'|'image'`
// frame from a user:* sender carries a blob_ref the caller fetches out of the
// journal blob store. The router only CLASSIFIES and resolves the frame into a
// {type, blobRef, contentType, name, size, dims, as_file, caption, batch} shape and hands it to the
// injected routeMediaToSession seam (the fetch + transcribe/save + inject
// lives in index.js/lib/journal-media.js, exercised separately). Media routing
// is gated on the seam being present, so a bridge without it keeps the old
// publish-only behavior for file/image frames.
describe('createJournalInputConsumer — media (file/image) routing', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: (id) => id === 'control-1',
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn((id) => ({ claudeSessionId: id })),
      routeTextToSession: vi.fn(),
      routeMediaToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  const fileFrame = (overrides = {}) => baseFrame({
    type: 'file',
    payload: { blob_ref: 'blob-1', content_type: 'application/pdf', name: 'report.pdf', size: 1234 },
    ...overrides,
  });

  it('routes a user file event to routeMediaToSession with the resolved media shape', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame());
    expect(deps.routeMediaToSession).toHaveBeenCalledTimes(1);
    const [session, media, ctx] = deps.routeMediaToSession.mock.calls[0];
    expect(session).toEqual({ claudeSessionId: 'convo-1', lastUserZone: null });
    expect(media).toEqual({
      type: 'file', blobRef: 'blob-1', contentType: 'application/pdf',
      name: 'report.pdf', size: 1234, dims: null, as_file: false, caption: null, batch: null,
    });
    // seq + convoId name the message for the turn's cause, as for text.
    expect(ctx).toEqual({ username: 'alice', ts: 1000, sentTz: null, seq: 1, convoId: 'convo-1' });
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it.each([true, false, undefined, 'true', 1])('opts out of voice-note routing only for boolean as_file:true (got %s)', (as_file) => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame({
      payload: {
        blob_ref: 'music', content_type: 'audio/mpeg', name: 'music.mp3',
        ...(as_file === undefined ? {} : { as_file }),
        batch_id: 'B1', batch_index: 1, batch_total: 2,
      },
    }));
    expect(deps.routeMediaToSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      blobRef: 'music', contentType: 'audio/mpeg', name: 'music.mp3', as_file: as_file === true,
      batch: { id: 'B1', index: 1, total: 2 },
    }), expect.anything());
  });

  it('carries the composer caption off the payload', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      type: 'image',
      payload: {
        blob_ref: 'img-9', content_type: 'image/png', name: 'shot.png',
        caption: 'why is this rotated?',
      },
    }));
    expect(deps.routeMediaToSession.mock.calls[0][1].caption).toBe('why is this rotated?');
  });

  it('treats a blank or non-string caption as absent', () => {
    // A whitespace-only caption is what an "empty" composer can produce; it
    // must not reach claude as a blank line above the upload annotation.
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame({
      payload: { blob_ref: 'b1', content_type: 'application/pdf', name: 'r.pdf', caption: '   ' },
    }));
    consumer(fileFrame({
      payload: { blob_ref: 'b2', content_type: 'application/pdf', name: 'r.pdf', caption: 42 },
    }));
    expect(deps.routeMediaToSession.mock.calls[0][1].caption).toBeNull();
    expect(deps.routeMediaToSession.mock.calls[1][1].caption).toBeNull();
  });

  it('routes a user image event and passes through image dims', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      type: 'image',
      payload: { blob_ref: 'img-9', content_type: 'image/png', name: 'shot.png', size: 55, dims: { w: 800, h: 600 } },
    }));
    expect(deps.routeMediaToSession).toHaveBeenCalledTimes(1);
    const [, media] = deps.routeMediaToSession.mock.calls[0];
    expect(media).toEqual({
      type: 'image', blobRef: 'img-9', contentType: 'image/png',
      name: 'shot.png', size: 55, dims: { w: 800, h: 600 }, as_file: false, caption: null, batch: null,
    });
  });

  it('folds the composer batch tag off the payload into media.batch', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      type: 'image',
      payload: {
        blob_ref: 'img-9', content_type: 'image/png', name: 'shot.png',
        batch_id: 'B1', batch_index: 2, batch_total: 3,
      },
    }));
    expect(deps.routeMediaToSession.mock.calls[0][1].batch)
      .toEqual({ id: 'B1', index: 2, total: 3 });
  });

  it('treats a malformed batch tag as absent (non-integer index, missing id)', () => {
    // The tag gates gathering only — anything off pattern must degrade to
    // the per-frame path, never drop the media.
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      type: 'image',
      payload: { blob_ref: 'a', batch_id: 'B1', batch_index: 'two', batch_total: 3 },
    }));
    consumer(baseFrame({
      type: 'image',
      payload: { blob_ref: 'b', batch_index: 1, batch_total: 3 },
    }));
    expect(deps.routeMediaToSession).toHaveBeenCalledTimes(2);
    expect(deps.routeMediaToSession.mock.calls[0][1].batch).toBeNull();
    expect(deps.routeMediaToSession.mock.calls[1][1].batch).toBeNull();
  });

  it('falls back to a top-level frame.blob_ref when the payload has none', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({
      type: 'file', blob_ref: 'top-level-blob',
      payload: { content_type: 'audio/ogg', name: 'voice.ogg' },
    }));
    expect(deps.routeMediaToSession).toHaveBeenCalledTimes(1);
    expect(deps.routeMediaToSession.mock.calls[0][1].blobRef).toBe('top-level-blob');
  });

  it('drops a media event with no blob_ref (nothing to fetch): warns, never routes, never throws', () => {
    const deps = makeDeps();
    const warnings = [];
    deps.log = { warn: (...a) => warnings.push(a.join(' ')), error: () => {} };
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(baseFrame({ type: 'file', payload: { content_type: 'application/pdf', name: 'x.pdf' } }))).not.toThrow();
    expect(deps.routeMediaToSession).not.toHaveBeenCalled();
    expect(warnings.some(w => /blob_ref/.test(w))).toBe(true);
  });

  it('ignores agent-sender media events (loop prevention — same as text echoes)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame({ sender: 'agent:box-2' }));
    consumer(baseFrame({ type: 'image', sender: 'agent:box-2', payload: { blob_ref: 'b', content_type: 'image/png' } }));
    expect(deps.routeMediaToSession).not.toHaveBeenCalled();
    expect(deps.findSessionByConvoId).not.toHaveBeenCalled();
  });

  it('media for an unknown convo auto-resumes the session and routes the media into it, with no unknown-convo notice', () => {
    // Same contract as text: a reaped-but-resumable convo must not dead-end
    // with "no longer active" just because the frame is a file/image —
    // delivery after the wake is safe (print mode's stdin buffers; iv mode's
    // resume hold parks input until the TUI is ready).
    const resumed = { claudeSessionId: 'convo-1', resumed: true };
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => null), resumeSessionForConvo: vi.fn(() => resumed) });
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame());
    expect(deps.resumeSessionForConvo).toHaveBeenCalledWith('convo-1', { username: 'alice' });
    expect(deps.routeMediaToSession).toHaveBeenCalledTimes(1);
    const [session, media] = deps.routeMediaToSession.mock.calls[0];
    expect(session).toBe(resumed);
    expect(media.blobRef).toBe('blob-1');
    expect(deps.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('an image frame for an unknown convo auto-resumes too (both MEDIA_TYPES, top-level blob_ref fallback included)', () => {
    const resumed = { claudeSessionId: 'convo-1', resumed: true };
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => null), resumeSessionForConvo: vi.fn(() => resumed) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'image', blob_ref: 'top-img', payload: { content_type: 'image/png', name: 'shot.png' } }));
    expect(deps.resumeSessionForConvo).toHaveBeenCalledTimes(1);
    expect(deps.routeMediaToSession).toHaveBeenCalledTimes(1);
    expect(deps.routeMediaToSession.mock.calls[0][1].blobRef).toBe('top-img');
  });

  it('a media frame with no blob_ref never triggers a resume (nothing to fetch, no session spawned)', () => {
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => null), resumeSessionForConvo: vi.fn(() => ({ claudeSessionId: 'x' })) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ type: 'file', payload: { content_type: 'application/pdf', name: 'x.pdf' } }));
    expect(deps.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(deps.routeMediaToSession).not.toHaveBeenCalled();
  });

  it('media resume returning null falls back to the unknown-convo notice, never routes', () => {
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => null), resumeSessionForConvo: vi.fn(() => null) });
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame());
    expect(deps.routeMediaToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'file', username: 'alice' });
  });

  it('media for an unknown convo without a resume seam notices and drops as before', () => {
    const deps = makeDeps({ findSessionByConvoId: vi.fn(() => null) });
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame());
    expect(deps.routeMediaToSession).not.toHaveBeenCalled();
    expect(deps.noticeUnknownConvo).toHaveBeenCalledWith('convo-1', { type: 'file', username: 'alice' });
  });

  it('media in the control convo is ignored (control understands only text commands)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame({ convo_id: 'control-1' }));
    expect(deps.routeMediaToSession).not.toHaveBeenCalled();
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
  });

  it('retains live queued-card seqs while bounding only resolved tombstones', () => {
    const consumer = createJournalInputConsumer(makeDeps());
    const registry = consumer.queueRelease;

    registry.noteQueued('convo-1', { promptId: 'live', itemId: 'live::0' });
    registry.annotateSeq('convo-1', 1, 'live');

    for (let seq = 2; seq <= 514; seq++) {
      const promptId = `resolved-${seq}`;
      const itemId = `${promptId}::0`;
      registry.noteQueued('convo-1', { promptId, itemId });
      registry.annotateSeq('convo-1', seq, promptId);
      registry.dropItem('convo-1', itemId);
    }

    expect(registry.classifyBySeq('convo-1', 1)).toMatchObject({
      state: 'live',
      entry: { prompt_id: 'live', itemIds: ['live::0'], seq: 1 },
    });
    expect(registry.classifyBySeq('convo-1', 2)).toEqual({ state: 'unknown' });
    expect(registry.classifyBySeq('convo-1', 3)).toEqual({ state: 'tombstoned' });
  });

  it('without a routeMediaToSession seam, file/image frames stay pass-through (never looked up or routed)', () => {
    const deps = makeDeps({ routeMediaToSession: undefined });
    const consumer = createJournalInputConsumer(deps);
    consumer(fileFrame());
    consumer(baseFrame({ type: 'image', payload: { blob_ref: 'b', content_type: 'image/png' } }));
    expect(deps.findSessionByConvoId).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });
});

// Issue #165: value-shape classification of queue taps is RETIRED. A queue
// tap is now proven ONLY by target_seq membership in the queued-release
// registry (see the queued-release describe below). A prompt_reply whose
// `choice` merely LOOKS like a legacy queue action (`interrupt`, `cancel:2`)
// but whose target_seq is not a queued-release card is an ORDINARY answer and
// must be handled exactly like any other answer — delivered when it targets
// the current prompt, refused as stale when it targets a superseded one. This
// block is the #165 label-hijack regression for the router path.
describe('createJournalInputConsumer — queue-action-shaped labels are ordinary answers (#165)', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn((id) => ({ claudeSessionId: id })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      noticeStalePromptReply: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  const answerableFrame = (seq) => baseFrame({
    seq, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Which approach?', mode: 'pick_one',
      options: [{ id: 'opt_a', label: 'A' }, { id: 'opt_b', label: 'B' }],
    },
  });

  const queueReply = (targetSeq, choice) => baseFrame({
    seq: 100, type: 'prompt_reply',
    payload: { target_seq: targetSeq, choice, text: null },
  });

  it('#165: a genuine answer labeled "interrupt" targeting the CURRENT prompt is delivered, not hijacked', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerableFrame(10));            // latest answerable prompt: seq 10
    consumer(queueReply(10, 'interrupt'));    // genuine answer to THAT prompt
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1]).toEqual({
      target_seq: 10, choice: 'interrupt', text: null,
    });
  });

  it('#165: a genuine answer labeled "cancel:2" targeting the CURRENT prompt is delivered', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerableFrame(10));
    consumer(queueReply(10, 'cancel:2'));
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
    expect(deps.routePromptReply).toHaveBeenCalledWith(
      expect.anything(),
      { target_seq: 10, choice: 'cancel:2', text: null },
      expect.objectContaining({ username: 'alice', seq: 100, convoId: 'convo-1' }),
    );
  });

  it('a queue-action-shaped label with a mismatched target_seq is refused as stale, like any answer', () => {
    // No value-shape route-around: `interrupt` with a superseded target_seq is
    // now treated exactly like `opt_a` below — refused as stale (a notice, not
    // a silent no-op), never routed around the guard.
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerableFrame(10));
    consumer(queueReply(12, 'interrupt'));   // target_seq 12 != latest 10, not a queue card
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  it('a NON-queue choice with a mismatched target_seq is still refused as stale', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerableFrame(10));
    consumer(queueReply(12, 'opt_a'));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });
});

// Picker taps (/model, /effort, /mode) arrive as prompt_reply frames whose
// `choice` carries the button VALUE (`model:<alias>` / `effort:<level>` /
// `mode:<target>`). Like queue-tile taps, their picker frame never advances
// the staleness guard (non-answerable, issue #98), so the guard's target_seq
// comparison would wrongly refuse the tap whenever ANY answerable prompt has
// been recorded for the convo. The consumer classifies them by frame
// provenance — target_seq must name a recorded picker frame and the choice
// must be among the values that frame offered — and routes them around the
// guard (the same seq-provenance principle the queued-release path uses).
describe('createJournalInputConsumer — picker replies bypass the staleness guard', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn((id) => ({ claudeSessionId: id })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      noticeStalePromptReply: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  const answerableFrame = (seq) => baseFrame({
    seq, sender: 'agent:box-2', type: 'prompt',
    payload: {
      question: 'Which approach?', mode: 'pick_one',
      options: [{ id: 'opt_a', label: 'A' }, { id: 'opt_b', label: 'B' }],
    },
  });

  // A published picker frame (option ids model-* / effort-* / mode-*).
  const pickerFrame = (seq, opts, sender = 'agent:box-2') => baseFrame({
    seq, sender, type: 'prompt',
    payload: { question: 'pick', mode: 'pick_one', options: opts },
  });

  const pickerReply = (targetSeq, choice) => baseFrame({
    seq: 100, type: 'prompt_reply',
    payload: { target_seq: targetSeq, choice, text: null },
  });

  it.each([
    ['model:sonnet', [{ id: 'model-sonnet', value: 'model:sonnet' }]],
    ['effort:high', [{ id: 'effort-high', value: 'effort:high' }]],
    ['mode:print', [{ id: 'mode-print', value: 'mode:print' }]],
    // The /timer set-confirmation card's Cancel button rides the same path.
    ['timer:cancel:5', [{ id: 'timer-cancel-5', value: 'timer:cancel:5' }]],
    // The /sleep confirmation card too — a tap that fell through to
    // pending-prompt routing would silently fail to stop the box.
    ['sleep:confirm', [{ id: 'sleep-confirm', value: 'sleep:confirm' }, { id: 'sleep-cancel', value: 'sleep:cancel' }]],
    ['defaults:effort:high', [{ id: 'defaults-no', value: 'defaults:no' }, { id: 'defaults-yes', value: 'defaults:effort:high' }]],
  ])(
    'a %s tap whose target_seq identifies its picker frame routes (flagged picker) even past a later answerable prompt',
    (choice, opts) => {
      const deps = makeDeps();
      const consumer = createJournalInputConsumer(deps);
      consumer(pickerFrame(12, opts));       // bridge published this picker at seq 12
      consumer(answerableFrame(10));          // a later answerable prompt sets the guard
      consumer(pickerReply(12, choice));      // reply targets the picker frame → dispatched
      expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
      expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
      // Explicit provenance flag — the receiver dispatches on this, not value shape.
      expect(deps.routePromptReply.mock.calls[0][1]).toEqual({
        target_seq: 12, choice, text: null, picker: true,
      });
    },
  );

  // PR review round 3 Major 2: a picker frame must not authorize a value it
  // never offered. A reply targeting a mode-picker frame but carrying a model
  // value (globally a valid picker value) is NOT dispatched.
  it('a picker frame does not authorize a value from a different picker (cross-namespace)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(pickerFrame(12, [{ id: 'mode-print', value: 'mode:print' }])); // a MODE picker
    consumer(answerableFrame(10));
    consumer(pickerReply(12, 'model:opus')); // a MODEL value the mode frame never offered
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  // PR review round 2 Blocker 1: a genuine answer whose label equals a valid
  // picker value must NOT be dispatched as a command. It targets an
  // answerable-prompt seq (not a picker frame), so it stays subject to the
  // staleness guard — a superseded one is refused, not turned into a switch.
  it('a picker-VALUED reply targeting an answerable prompt (not a picker frame) is NOT dispatched as a command', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerableFrame(10));           // an AskUserQuestion whose option is labeled model:sonnet
    consumer(answerableFrame(15));           // superseded by a newer answerable prompt
    consumer(pickerReply(10, 'model:sonnet')); // delayed answer to the superseded prompt
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1); // refused as stale, not switched
  });

  it('a picker value whose target_seq matches no published picker frame is not bypassed', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerableFrame(10));
    consumer(pickerReply(12, 'model:sonnet')); // seq 12 was never a picker frame
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  it('a NON-picker choice targeting a picker frame is still refused (not a picker value)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(pickerFrame(12, [{ id: 'model-sonnet', value: 'model:sonnet' }]));
    consumer(answerableFrame(10));
    consumer(pickerReply(12, 'opt_a')); // targets the picker frame but isn't a picker value
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  it('a namespaced-but-INVALID value (mode:bogus) targeting a picker frame is not dispatched', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(pickerFrame(12, [{ id: 'mode-print', value: 'mode:print' }]));
    consumer(answerableFrame(10));
    consumer(pickerReply(12, 'mode:bogus')); // not a real picker value → not bypassed
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  // Task 3 review, Finding 2: option ids/values are just strings on the wire
  // — nothing stops a client device from publishing a `type:'prompt'` frame
  // shaped exactly like a picker (id 'resume-x', value 'resume:x'). Frame
  // registration must be gated on sender, the same provenance stance the
  // sibling queued_release branch already takes, or a non-bridge sender
  // could get its lookalike frame recorded and later verified as if the
  // bridge had published it.
  it('a picker-shaped frame from a non-agent sender does NOT register — a later matching reply is refused as stale, not dispatched', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(pickerFrame(12, [{ id: 'model-sonnet', value: 'model:sonnet' }], 'user:alice')); // spoofed sender
    consumer(answerableFrame(10));
    consumer(pickerReply(12, 'model:sonnet'));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  it('evictConvo clears the picker-frame record for that convo', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(pickerFrame(12, [{ id: 'model-sonnet', value: 'model:sonnet' }]));
    consumer.evictConvo('convo-1');
    consumer(answerableFrame(10));
    consumer(pickerReply(12, 'model:sonnet')); // picker record gone → no longer bypassed
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });

  // PR review round 3 Major 3: the per-convo picker record is bounded — a very
  // old picker beyond the retention window is dropped, so the map can't grow
  // without limit in a long-lived conversation.
  it('drops the oldest picker frames past the retention window (bounded record)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    // Publish more picker frames than the retention window (16); seq 1 is oldest.
    for (let seq = 1; seq <= 20; seq++) {
      consumer(pickerFrame(seq, [{ id: 'model-sonnet', value: 'model:sonnet' }]));
    }
    consumer(answerableFrame(50)); // sets the staleness guard so a non-picker reply is refused
    consumer(pickerReply(1, 'model:sonnet'));  // oldest picker — evicted → not a picker → stale
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
    consumer(pickerReply(20, 'model:sonnet')); // most recent — still dispatchable as a picker
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ target_seq: 20, picker: true });
  });

  // PR review round 4 Major: a pick_one picker is single-use. A double-tap or
  // client retry (a second prompt_reply for the same frame) must not fire the
  // switch twice (which would restart a print session twice / double-write PTY).
  it('a picker frame is single-use — a duplicate reply is not dispatched as a picker again', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(pickerFrame(12, [{ id: 'model-sonnet', value: 'model:sonnet' }]));
    consumer(answerableFrame(50)); // staleness guard, so the consumed duplicate is refused
    consumer(pickerReply(12, 'model:sonnet')); // first tap → picker dispatch, frame consumed
    consumer(pickerReply(12, 'model:sonnet')); // duplicate → no longer a picker → stale, refused
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ target_seq: 12, picker: true });
    expect(deps.noticeStalePromptReply).toHaveBeenCalledTimes(1);
  });
});

// Coverage gap (b): a full round-trip through onJournalEvent — the bridge's
// own queued_release card echoes back (agent sender) and records its seq, then
// user prompt_reply frames exercise the classify intercept: a valid action
// routes, an unknown action warns + notices, and a post-resolution (tombstoned)
// tap is dropped with a notice. No value-shape classification anywhere.
describe('createJournalInputConsumer — queued_release end-to-end', () => {
  const CONVO = 'convo-1';
  const PROMPT = 'pr_e2e';
  const ITEM = 'pr_e2e::0';
  const CARD_SEQ = 77;

  function makeDeps(overrides = {}) {
    const warnings = [];
    return {
      deps: {
        isControlConvo: () => false,
        handleControlCommand: vi.fn(),
        findSessionByConvoId: vi.fn(() => ({ claudeSessionId: CONVO })),
        routeTextToSession: vi.fn(),
        routePromptReply: vi.fn(),
        noticeUnknownConvo: vi.fn(),
        noticeStalePromptReply: vi.fn(),
        noticeQueuedReleaseIgnored: vi.fn(),
        log: { warn: (m) => warnings.push(m), error: () => {} },
        ...overrides,
      },
      warnings,
    };
  }

  // The bridge-authored card echoing back to the router (agent sender).
  const cardEcho = () => baseFrame({
    seq: CARD_SEQ, sender: 'agent:box-2', type: 'prompt',
    convo_id: CONVO,
    payload: { kind: 'queued_release', prompt_id: PROMPT, items: [{ id: ITEM, text: 'hi' }] },
  });

  const tap = (choice) => baseFrame({
    seq: 200, sender: 'user:alice', type: 'prompt_reply',
    convo_id: CONVO,
    payload: { target_seq: CARD_SEQ, choice, text: null },
  });

  it('records the card seq, routes a valid tap, notices an invalid one, and drops a tombstoned one', () => {
    const { deps, warnings } = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    // Reserve the live identity (index.js does this from notifyQueuedMessage).
    consumer.queueRelease.noteQueued(CONVO, { promptId: PROMPT, itemId: ITEM });
    // The card echoes back → annotateSeq binds CARD_SEQ to the live prompt.
    consumer(cardEcho());

    // Valid action → classify 'live' → routed to the reply seam, NOT the
    // ordinary answer echo path.
    consumer(tap('send'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1]).toEqual({
      target_seq: CARD_SEQ, choice: 'send', text: null,
    });
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();

    // 'send_one' ("send just this one, keep the rest queued") is a wire action
    // in its own right — a card offering it is dead if the router refuses the
    // reply as invalid, which is exactly what happens to any value not in
    // QUEUED_RELEASE_ACTIONS.
    consumer(tap('send_one'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(2);
    expect(deps.routePromptReply.mock.calls[1][1]).toEqual({
      target_seq: CARD_SEQ, choice: 'send_one', text: null,
    });

    // Unknown action on a known card → warn + user notice, no route.
    consumer(tap('frobnicate'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(2); // unchanged
    expect(deps.noticeQueuedReleaseIgnored).toHaveBeenCalledWith(CONVO, expect.objectContaining({ reason: 'invalid-action' }));
    expect(warnings.some(w => /invalid queued_release action/.test(w))).toBe(true);

    // Resolve the card (index.js does this via dropItem after the flush/cancel).
    consumer.queueRelease.dropItem(CONVO, ITEM);

    // A late/duplicate tap now classifies 'tombstoned' → dropped with a notice,
    // never falling through to the ordinary answer path.
    deps.noticeQueuedReleaseIgnored.mockClear();
    consumer(tap('send'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(2); // still unchanged
    expect(deps.noticeQueuedReleaseIgnored).toHaveBeenCalledWith(CONVO, expect.objectContaining({ reason: 'tombstoned' }));
  });
});

// Ghost-answer window (post-restart): a prompt_reply whose target_seq predates
// this bridge process is answering a prompt whose asking session is gone. Since
// resolvePromptChoice matches options by case-insensitive label and the
// queued-release wire values (send/cancel) are common real-prompt labels,
// routing it to the current prompt could silently answer the WRONG one. Refuse.
describe('createJournalInputConsumer — ghost-answer refusal (processStartSeq)', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn((id) => ({ claudeSessionId: id })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      noticeStalePromptReply: vi.fn(),
      noticeGhostPromptReply: vi.fn(),
      processStartSeq: 100,
      log: silentLog,
      ...overrides,
    };
  }

  const answerable = (seq) => baseFrame({
    seq, sender: 'agent:box-2', type: 'prompt',
    payload: { question: 'ok?', mode: 'pick_one', options: [{ id: 'send', label: 'Send' }] },
  });
  const reply = (targetSeq, choice) => baseFrame({
    seq: 500, type: 'prompt_reply', payload: { target_seq: targetSeq, choice, text: null },
  });

  it('refuses a reply whose target_seq predates process start, with a notice and no route', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(reply(50, 'send')); // 50 <= processStartSeq 100 → ghost
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeGhostPromptReply).toHaveBeenCalledWith('convo-1', expect.objectContaining({ targetSeq: 50 }));
  });

  it('refuses even at the exact boundary seq (<= is inclusive)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(reply(100, 'cancel'));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeGhostPromptReply).toHaveBeenCalledTimes(1);
  });

  it('delivers a reply whose target_seq is after process start (a real current answer)', () => {
    const deps = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(answerable(150));      // current prompt, seq 150 > 100
    consumer(reply(150, 'send'));   // genuine answer to it
    expect(deps.noticeGhostPromptReply).not.toHaveBeenCalled();
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({ target_seq: 150, choice: 'send' });
  });

  it('disables the check when processStartSeq is null (first boot)', () => {
    const deps = makeDeps({ processStartSeq: null });
    const consumer = createJournalInputConsumer(deps);
    consumer(answerable(5));
    consumer(reply(5, 'send'));
    expect(deps.noticeGhostPromptReply).not.toHaveBeenCalled();
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
  });
});

// The agent-chat room carve-out (spec: agent chat phase 3, Task 6). Frames in
// a conversation this bridge participates in as a room are session input even
// when agent-sent — that's the whole point of a room — so they divert to
// routeRoomFrame ABOVE the user:* loop guard. Own echoes are dropped by
// device id when both the frame's sender_device_id and our own id are known,
// by device name otherwise; unknown identity fails CLOSED (drop + warn once).
describe('agent-chat room carve-out', () => {
  const roomRecord = { sessionRoomId: '!s1:bridge', role: 'guest', state: 'joined', title: 'Test room' };

  function makeRoomDeps(overrides = {}) {
    return {
      isControlConvo: vi.fn(() => false),
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn(() => ({ claudeSessionId: 'room-1' })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      roomFor: vi.fn((id) => (id === 'room-1' ? { ...roomRecord } : null)),
      routeRoomFrame: vi.fn(),
      selfAgentName: vi.fn(() => 'box-1'),
      log: silentLog,
      ...overrides,
    };
  }

  function roomFrame(overrides = {}) {
    return baseFrame({ convo_id: 'room-1', sender: 'agent:box-2', ...overrides });
  }

  it('routes an agent text frame in an active room to routeRoomFrame (never the main input path)', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    const frame = roomFrame();
    consumer(frame);
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(1);
    const [room, routed] = deps.routeRoomFrame.mock.calls[0];
    expect(room).toMatchObject({ sessionRoomId: '!s1:bridge' });
    expect(routed).toBe(frame);
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.findSessionByConvoId).not.toHaveBeenCalled();
  });

  it('routes another PERSON\'s text (the journal\'s person: copy) to routeRoomFrame', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    const frame = roomFrame({ sender: 'person:tim', payload: { body: 'hi', person: { name: 'tim' }, via: 'agent' } });
    consumer(frame);
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(1);
    expect(deps.routeRoomFrame.mock.calls[0][1]).toBe(frame);
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('drops a person: frame that is not text, and a person: frame outside a known room', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'person:tim', type: 'image', payload: { blob_ref: 'b', name: 'x.png' } }));
    consumer(baseFrame({ convo_id: 'not-a-room', sender: 'person:tim' }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('drops every integration: frame, in a room or not, whatever its type and text', () => {
    const deps = makeRoomDeps({ onCoordinatorEvent: vi.fn(), onMemoryEvent: vi.fn() });
    const consumer = createJournalInputConsumer(deps);
    for (const body of ['yes', 'approve', '!restart', 'build']) {
      consumer(roomFrame({ sender: 'integration:CI', payload: { body } }));
      consumer(baseFrame({ sender: 'integration:CI', payload: { body } }));
      consumer(baseFrame({ convo_id: 'control', sender: 'integration:CI', payload: { body } }));
    }
    consumer(baseFrame({ sender: 'integration:CI', type: 'prompt_reply', payload: { choice: 'yes' } }));
    consumer(baseFrame({ sender: 'integration:CI', type: 'coordinator', payload: { role: 'assigned' } }));
    consumer(baseFrame({ sender: 'integration:CI', type: 'memory', payload: { action: 'saved' } }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.onCoordinatorEvent).not.toHaveBeenCalled();
    expect(deps.onMemoryEvent).not.toHaveBeenCalled();
  });

  it('routes a USER frame in an active room to routeRoomFrame, not routeTextToSession', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'user:alice', sent_tz: 'Europe/Berlin' }));
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(1);
    expect(deps.routeRoomFrame.mock.calls[0][1]).not.toHaveProperty('sent_tz');
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('routes a media (image/file) frame in an active room even without a routeMediaToSession seam', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ type: 'image', payload: { name: 'cat.png', blob_ref: 'b1' } }));
    consumer(roomFrame({ type: 'file', payload: { name: 'notes.txt', blob_ref: 'b2' } }));
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(2);
  });

  // The journal's own room lines for a transfer ("Not sent: ... declined",
  // "Delivered ...", expired, failed) are for the people reading the room.
  // They never reach a session, so the sending bridge tells its session
  // itself (lib/transfer-outcome.js) with no duplicate.
  it('drops a journal-voice line in a room (sender journal)', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'journal', payload: { body: 'Not sent: `x` was declined' } }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('drops this bridge\'s own echo (sender agent:<self>)', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:box-1' }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('warns exactly once when the peer shares our device name (own-echo drop would kill the room silently)', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({
      roomFor: vi.fn((id) => (id === 'room-1' ? { ...roomRecord, peerName: 'box-1' } : null)),
      log,
    });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:box-1' }));
    consumer(roomFrame({ sender: 'agent:box-1', payload: { body: 'again' } }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled(); // still fails safe
    const ambiguousWarns = log.warn.mock.calls.filter(([msg]) => /same device name/.test(msg));
    expect(ambiguousWarns).toHaveLength(1);
  });

  it('a distinct peer name never triggers the ambiguous-name warning on own echoes', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({
      roomFor: vi.fn((id) => (id === 'room-1' ? { ...roomRecord, peerName: 'box-2' } : null)),
      log,
    });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:box-1' }));
    expect(log.warn.mock.calls.filter(([msg]) => /same device name/.test(msg))).toHaveLength(0);
  });

  it('fails CLOSED on unknown identity: agent frames dropped, warned exactly once', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({ selfAgentName: vi.fn(() => null), log });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame());
    consumer(roomFrame({ payload: { body: 'again' } }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    const identityWarns = log.warn.mock.calls.filter(([msg]) => /identity/.test(msg));
    expect(identityWarns).toHaveLength(1);
  });

  it('a missing selfAgentName seam behaves like unknown identity (drop, fail closed)', () => {
    const deps = makeRoomDeps({ selfAgentName: undefined });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame());
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
  });

  it('drops an agent frame whose sender_device_id matches our own device id even when the sender NAME differs', () => {
    const deps = makeRoomDeps({ selfAgentDeviceId: vi.fn(() => 42) });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:someone-else', sender_device_id: 42 }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it("routes a SAME-NAMED peer's frame when its sender_device_id differs from ours (no ambiguous-name warning)", () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({
      selfAgentDeviceId: vi.fn(() => 42),
      roomFor: vi.fn((id) => (id === 'room-1' ? { ...roomRecord, peerName: 'box-1' } : null)),
      log,
    });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:box-1', sender_device_id: 7 }));
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls.filter(([msg]) => /same device name/.test(msg))).toHaveLength(0);
  });

  it('a frame WITHOUT sender_device_id falls back to name logic even when our own id is known', () => {
    const deps = makeRoomDeps({ selfAgentDeviceId: vi.fn(() => 42) });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:box-1' })); // own name, no id → dropped
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    consumer(roomFrame({ sender: 'agent:box-2' })); // peer name, no id → routes
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(1);
  });

  it('device id 0 is a real id: selfAgentDeviceId 0 + frame sender_device_id 0 drops as own echo', () => {
    // Pins Number.isInteger over truthiness: with a truthy check, id 0 would
    // fall back to the name path and this differently-named echo would route.
    const deps = makeRoomDeps({ selfAgentDeviceId: vi.fn(() => 0) });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:someone-else', sender_device_id: 0 }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('a string-typed sender_device_id warns exactly once and falls back to name matching', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({ selfAgentDeviceId: vi.fn(() => 42), log });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'agent:box-1', sender_device_id: '42' })); // own name → dropped via name path
    consumer(roomFrame({ sender: 'agent:box-2', sender_device_id: '7' })); // peer name → routes via name path
    expect(deps.routeRoomFrame).toHaveBeenCalledTimes(1);
    const w = log.warn.mock.calls.filter(([msg]) => /non-integer sender_device_id/.test(msg));
    expect(w).toHaveLength(1);
  });

  it('sender_device_id present but own identity UNKNOWN fails closed via the name path (warnOnceNoIdentity)', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({
      selfAgentDeviceId: vi.fn(() => null),
      selfAgentName: vi.fn(() => null),
      log,
    });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender_device_id: 7 }));
    consumer(roomFrame({ sender_device_id: 7, payload: { body: 'again' } }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(log.warn.mock.calls.filter(([msg]) => /identity/.test(msg))).toHaveLength(1);
  });

  it('drops a prompt_reply in a room convo entirely (prompt flows never route through rooms)', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'user:alice', type: 'prompt_reply', payload: { target_seq: 3, choice: 'opt_a' } }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routePromptReply).not.toHaveBeenCalled();
  });

  it('drops non-input frame types in a room (session_status et al.) without routing', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    for (const type of ['prompt', 'tool_output', 'session_status', 'read_marker', 'convo_meta', 'diff']) {
      consumer(roomFrame({ type }));
    }
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
  });

  it('drops a room frame whose sender is neither agent:* nor user:*', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame({ sender: 'bridge' }));
    consumer(roomFrame({ sender: 42 }));
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
  });

  it('an INACTIVE room (roomFor null) falls through to the normal guard: agent frame dropped, user frame routes to the session', () => {
    const deps = makeRoomDeps({ roomFor: vi.fn(() => null) });
    const consumer = createJournalInputConsumer(deps);
    consumer(roomFrame()); // agent-sent → loop-prevention filter drops it
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    consumer(roomFrame({ sender: 'user:alice' })); // user-sent → ordinary input
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
  });

  it('a routeRoomFrame that throws is contained (warned, consumer never throws)', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const deps = makeRoomDeps({ routeRoomFrame: vi.fn(() => { throw new Error('boom'); }), log });
    const consumer = createJournalInputConsumer(deps);
    expect(() => consumer(roomFrame())).not.toThrow();
    expect(log.warn.mock.calls.some(([msg]) => /routeRoomFrame threw: boom/.test(msg))).toBe(true);
  });

  it('non-room convos are completely unaffected by the seams being present', () => {
    const deps = makeRoomDeps();
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame()); // convo-1 — roomFor returns null for it
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    expect(deps.routeRoomFrame).not.toHaveBeenCalled();
  });
});

// The wiring half of the room carve-out: index.js can't be imported
// in-process, so pin by source inspection that the consumer actually
// receives the room seams, that room delivery's isBusy covers BOTH busy and
// the resume-hold state (sendToSession's _awaitingInputReady branch returns
// true WITHOUT setting busy — Task 5 review finding 9), and that every
// turn-end/teardown seam speaks to roomDelivery.
describe('index.js agent-chat room wiring (source inspection)', () => {
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');

  it('passes roomFor/routeRoomFrame/selfAgentName/selfAgentDeviceId to createJournalInputConsumer (before log:)', () => {
    const start = src.indexOf('createJournalInputConsumer({');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('log: console,', start);
    expect(end).toBeGreaterThan(start);
    const args = src.slice(start, end);
    expect(args).toMatch(/\broomFor\b/);
    expect(args).toMatch(/routeRoomFrame: journalOnRoomFrame/);
    expect(args).toMatch(/selfAgentName: \(\) => journalPublisher\.identity\(\)\?\.name \|\| null/);
    expect(args).toMatch(/selfAgentDeviceId: \(\) => journalPublisher\.identity\(\)\?\.deviceId \?\? null/);
    expect(args).toMatch(/agentRooms\.isActive\(convoId\)/);
  });

  it("room delivery's isBusy is the full composite: busy, resume-hold, and BOTH open-prompt states", () => {
    const start = src.indexOf('function sessionOccupiedForRoomDelivery(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('}', start);
    const body = src.slice(start, end);
    expect(body).toMatch(/session\.busy/);
    expect(body).toMatch(/session\._awaitingInputReady/);
    // Task 6 review C2: the prompt paths deliberately clear busy so the
    // user's answer types into the PTY — a room message must not take the
    // idle branch there and answer the prompt.
    expect(body).toMatch(/session\.waitingForAnswer/);
    expect(body).toMatch(/session\.pendingInteractivePrompt/);
    // …and it is what createRoomDelivery actually receives as isBusy.
    const rd = src.indexOf('createRoomDelivery({');
    expect(rd).toBeGreaterThan(-1);
    const rdEnd = src.indexOf('});', rd);
    // Another person's turn uses the stricter gate (no turn running at all).
    expect(src.slice(rd, rdEnd)).toMatch(/isBusy: \(session, \{ foreign = false \} = \{\}\) => \(foreign\s*\? sessionOccupiedForForeignTurn\(session\)\s*: sessionOccupiedForRoomDelivery\(session\)\)/);
    // The injected turn must not re-mirror into the session's own convo.
    expect(src.slice(rd, rdEnd)).toMatch(/skipJournalMirror: true/);
  });

  it('every turn-end seam flushes the pending room inbox through the ONE shared occupied-gated helper', () => {
    // Task 6 review C1/C2/I3/I4: the seams (codex, iv, print, resume-hold
    // release) plus journalOnRoomFrame's self-heal all go through
    // maybeFlushRoomDelivery — never a bare roomDelivery.flush of their own,
    // so the occupied gate can't drift per seam.
    const gated = src.match(/maybeFlushRoomDelivery\(session\)/g) || [];
    expect(gated.length).toBeGreaterThanOrEqual(5);
    const bareFlushes = src.match(/roomDelivery\.flush\(session, session\.roomId\)/g) || [];
    expect(bareFlushes).toHaveLength(1); // inside maybeFlushRoomDelivery only
    expect(src).toMatch(/function maybeFlushRoomDelivery\(session\) \{\s*\n\s*if \(sessionOccupiedForRoomDelivery\(session\)\) return;/);
    // …and a queue flush that dispatched a turn suppresses the room flush
    // (the new turn's own end seam picks it up) — one gate per seam family:
    // codex, iv onTurnEnd, print result, the resume-hold release (which
    // flushes a queue carried across a restart — see restart-deferral tests),
    // and the steer-hold backstop (releaseStaleSteerHold, lib/claude-steer.js).
    expect(src.match(/flushPendingSessionQueue\(session\) === true/g) || []).toHaveLength(5);
    // The parked-slash release path must not append a room block onto the
    // just-typed slash command (Task 6 review I3) — but ONLY when the slash
    // was actually typed; the couldn't-run/held-messages branches typed
    // nothing and must still flush (whole-branch review, M4).
    expect(src).toMatch(/if \(!parkedSlashTyped\) maybeFlushRoomDelivery\(session\);/);
    expect(src).toMatch(/parkedSlashTyped = true;\s*\n\s*debug\(`typed parked /);
  });

  // The user wants to see when the receiving chat has queued the message
  // but not had it delivered yet. A ⏳ that never
  // resolves is worse than none, so these pin both halves and the one case
  // where "busy" does NOT mean queued.
  describe('the queued-but-not-delivered state', () => {
    // The per-recipient body: journalOnRoomFrame is now a thin fan-out over
    // the room's bindings (a local room binds two sessions); the delivery
    // pipeline these tests pin lives in deliverRoomFrameTo.
    const frame = (() => {
      const start = src.indexOf('function deliverRoomFrameTo(');
      return src.slice(start, src.indexOf('\nfunction ', start + 1));
    })();

    it('reads queued-ness off the inbox, not deliver()\'s boolean', () => {
      // deliver() returns true for BOTH branches — "accepted", not
      // "delivered". Empty-before/non-empty-after is the only honest test of
      // "this message opened a pending batch".
      expect(frame).toMatch(/const queuedBefore = roomDelivery\.pendingCount\(session\.roomId\)/);
      expect(frame).toMatch(/queuedBefore === 0 && roomDelivery\.pendingCount\(session\.roomId\) > 0/);
    });

    it('publishes ⏳ only AFTER the reply-waiter short-circuit', () => {
      // During an agent_chat_send wait the session is busy but the reply is
      // consumed inline as the tool result and never queued at all. A notice
      // published before the short-circuit would claim "queued" in exactly
      // the case the peer agent answered fastest.
      const resolve = frame.indexOf('roomReplyWaiters.resolve(');
      const queued = frame.indexOf('ROOM_MESSAGE_QUEUED_NOTICE');
      expect(resolve).toBeGreaterThan(-1);
      expect(queued).toBeGreaterThan(resolve);
    });

    it('gates ⏳ on the SAME label that gates the 💬 notice it follows', () => {
      // One decision, one gate: a bare ⏳ with no 💬 above it would have
      // nothing to attach to, and a 💬 with no ⏳ under it would leave a
      // queued message looking delivered. The label (and the withholding of
      // it for an unrecognised sender) is roomEchoLabel's call — pinned
      // behaviourally in test/room-delivery.test.js.
      expect(frame).toMatch(/const echoFrom = roomEchoLabel\(sender, from\)/);
      expect(frame).toMatch(/if \(echoFrom\) \{/);
      expect(frame).toMatch(/if \(echoFrom && queuedBefore === 0/);
    });

    it("echoes Alice's OWN room messages into the member chats too", () => {
      // A `user:` frame used to be suppressed here ("they can
      // already see it in the room"), which hid the thing the room convo
      // can't show — WHICH member chats took the message straight away and
      // which queued it behind a running turn. The echo's job is that
      // receipt, not the content.
      expect(frame).not.toMatch(/isPeerAgent/);
      const notice = frame.indexOf('journalPublishNotice(');
      const queued = frame.indexOf('ROOM_MESSAGE_QUEUED_NOTICE');
      expect(notice).toBeGreaterThan(-1);
      expect(queued).toBeGreaterThan(notice);
    });

    it('publishes the 💬 echo BEFORE the reply-waiter short-circuit', () => {
      // A message that resolves an agent's `wait_seconds` waiter never
      // becomes a turn at all — it returns as the tool result. Publishing
      // the echo first is what keeps that exchange visible to Alice (and it
      // correctly gets no ⏳: nothing was queued).
      const notice = frame.indexOf('formatRoomMessageNotice(');
      const resolve = frame.indexOf('roomReplyWaiters.resolve(');
      expect(notice).toBeGreaterThan(-1);
      expect(resolve).toBeGreaterThan(notice);
    });

    it('drains an older batch BEFORE publishing this message\'s notice', () => {
      // Otherwise the journal reads out of order: the 💬 for a message that
      // arrived second appears above the 📨 closing the batch before it.
      const flush = frame.indexOf('maybeFlushRoomDelivery(session)');
      const notice = frame.indexOf('formatRoomMessageNotice(');
      expect(flush).toBeGreaterThan(-1);
      expect(notice).toBeGreaterThan(flush);
    });

    it('closes the ⏳ at the flush seam, counting BEFORE flush clears the inbox', () => {
      // The counting/flushing half lives in flushRoomInbox since the
      // Coordinator control drain took the gate's first slot.
      const start = src.indexOf('function flushRoomInbox(');
      const body = src.slice(start, src.indexOf('\n}', start));
      const count = body.indexOf('roomDelivery.pendingCount(');
      const flush = body.indexOf('roomDelivery.flush(');
      expect(count).toBeGreaterThan(-1);
      expect(flush).toBeGreaterThan(count);
      // Nothing queued => nothing to close, and no notice at all.
      expect(body).toMatch(/if \(!queued \|\| flushed === null\) return;/);
      // A refused inject must say so rather than leave the ⏳ hanging.
      // A flush is one turn's worth (own messages and each other person's
      // room go separately), so the notice counts what actually went out.
      expect(body).toMatch(/const sent = queued - roomDelivery\.pendingCount\(session\.roomId\);/);
      expect(body).toMatch(/flushed \? formatRoomDeliveredNotice\(sent\)\s*: formatRoomDeliveryFailedNotice\(sent \+ droppedRefusals, queuedRefusals \+ droppedRefusals - roomDelivery\.pendingRefusalCount\(session\.roomId\)\)/);
    });
  });

  it('terminal teardown drops the pending room inbox with the session', () => {
    const start = src.indexOf('function journalEvictConvoInput(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\nfunction ', start + 1);
    expect(src.slice(start, end)).toMatch(/roomDelivery\.dropSession\(session\?\.roomId\)/);
    // …and closes the ⏳ those dropped messages left open (Bugbot, #197): a
    // silent drop is the never-resolving indicator this feature exists to
    // avoid. Counted BEFORE the drop clears the inbox.
    const teardown = src.slice(start, end);
    expect(teardown.indexOf('roomDelivery.pendingCount(')).toBeLessThan(teardown.indexOf('roomDelivery.dropSession('));
    expect(teardown).toMatch(/if \(strandedRoomMessages && convoId\) \{\s*\n\s*journalPublishNotice\(convoId, formatRoomDeliveryFailedNotice\(strandedRoomMessages \+ droppedRefusals, strandedRefusals \+ droppedRefusals\)\)/);
    // Eviction must NOT leave the rooms (2026-09-21): the conversation is
    // still resumable and keeps them. The I4 black-hole guard lives in
    // deliverRoomFrameTo / orphanRoomBinding instead (test/agent-chat.test.js).
    expect(src.slice(start, end)).not.toMatch(/agentInvites\.leave\(/);
    expect(src.slice(start, end)).not.toMatch(/agentRooms\.setState\(/);
  });

  it('an inbound join_request never touches the room record — only the pendingJoinRequests seam (whole-branch review, C1)', () => {
    const start = src.indexOf('function journalInjectInviteRequest(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    expect(body).toMatch(/if \(isJoin\) \{[^}]*pendingJoinRequests\.set/);
    // The record() call must live in the non-join else branch only.
    const isJoinBlock = body.match(/if \(isJoin\) \{[\s\S]*?\n {4}\} else \{/)?.[0] ?? '';
    expect(isJoinBlock).not.toMatch(/agentRooms\.record/);
  });

  it('the publisher receives thunked invite/op-error dispatch into the (later-built) invite manager', () => {
    const start = src.indexOf('createJournalPublisher({');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('});', start);
    const args = src.slice(start, end);
    expect(args).toMatch(/onInviteFrame: \(frame\) => agentInvites\?\.onInviteFrame\(frame\)/);
    // Agent-spawn frames are thunked the same way, into the (later-built)
    // agentSpawnHandlers; onOpError tries the spawn side FIRST (its `true`
    // return means it consumed the ref) before falling through to invites.
    expect(args).toMatch(/onSpawnFrame: \(frame\) => agentSpawnHandlers\?\.onSpawnFrame\(frame\)/);
    expect(args).toMatch(/onOpError: \(e\) => \{\s+warnRejectedConvoUpsert\(e\);\s+if \(agentChatHandlers\.onOpError\(e\)\) return;\s+if \(sessionControlHandlers\?\.onOpError\?\.\(e\)\) return;\s+if \(agentSpawnHandlers\?\.onOpError\?\.\(e\)\) return;\s+agentInvites\?\.onOpError\(e\);/);
  });
});

describe('isResumePickerTap', () => {
  it('accepts a resume choice the frame actually offered', () => {
    expect(isResumePickerTap(new Set(['resume:abc123def456']), 'resume:abc123def456')).toBe(true);
  });

  it('rejects a resume choice the frame did not offer', () => {
    expect(isResumePickerTap(new Set(['resume:abc123def456']), 'resume:other9999999')).toBe(false);
  });

  it('rejects non-resume picker values', () => {
    expect(isResumePickerTap(new Set(['model:sonnet']), 'model:sonnet')).toBe(false);
  });

  it('rejects when there is no frame', () => {
    expect(isResumePickerTap(null, 'resume:abc123def456')).toBe(false);
    expect(isResumePickerTap(undefined, 'resume:abc123def456')).toBe(false);
  });

  it('rejects a non-string choice', () => {
    expect(isResumePickerTap(new Set(['resume:abc123def456']), null)).toBe(false);
    expect(isResumePickerTap(new Set(['resume:abc123def456']), 7)).toBe(false);
  });
});

describe('isPickerFrame with resume options', () => {
  it('classifies a resume- option frame as a picker', () => {
    expect(isPickerFrame({ options: [{ id: 'resume-abc123def456', value: 'resume:abc123def456' }] })).toBe(true);
  });
});

// The 🔊 Unmute card (2026-08-19). agent_chat_mute publishes a prompt card
// into the muting agent's own conversation; the user's tap is the way back.
// Classified by target_seq like a queued_release card and for the same reason:
// the choice value alone proves nothing (an AskUserQuestion option may be
// labelled literally `unmute:whatever`), so only a seq the bridge itself
// reserved and published may be actioned.
describe('room mute card taps', () => {
  const CONVO = 'convo-mute';
  const CARD_SEQ = 91;
  const PROMPT = 'pr_mute_1';
  const ROOM = 'room-abc';

  function makeDeps(overrides = {}) {
    const warnings = [];
    return {
      deps: {
        isControlConvo: () => false,
        handleControlCommand: vi.fn(),
        findSessionByConvoId: vi.fn(() => ({ claudeSessionId: CONVO })),
        routeTextToSession: vi.fn(),
        routePromptReply: vi.fn(),
        noticeUnknownConvo: vi.fn(),
        noticeStalePromptReply: vi.fn(),
        noticeRoomMuteIgnored: vi.fn(),
        log: { warn: (m) => warnings.push(m), error: () => {} },
        ...overrides,
      },
      warnings,
    };
  }

  const cardEcho = () => baseFrame({
    seq: CARD_SEQ, sender: 'agent:mac', type: 'prompt', convo_id: CONVO,
    payload: {
      kind: 'room_mute', prompt_id: PROMPT, question: 'Unmute this chat?',
      options: [{ id: 'unmute', label: '🔊 Unmute', value: `unmute:${ROOM}` }],
      mode: 'pick_one',
    },
  });

  const tap = (choice, targetSeq = CARD_SEQ) => baseFrame({
    seq: 300, sender: 'user:alice', type: 'prompt_reply', convo_id: CONVO,
    payload: { target_seq: targetSeq, choice, text: null },
  });

  function armed(overrides) {
    const made = makeDeps(overrides);
    const consumer = createJournalInputConsumer(made.deps);
    consumer.roomMuteCards.note(CONVO, { promptId: PROMPT, roomId: ROOM, sessionKey: '!sess' });
    consumer(cardEcho());
    return { ...made, consumer };
  }

  it('a mute card never advances the answerable-prompt staleness guard', () => {
    expect(promptExpectsReply({
      kind: 'room_mute', question: 'Unmute this chat?',
      options: [{ id: 'unmute', label: '🔊 Unmute', value: `unmute:${ROOM}` }],
    })).toBe(false);
  });

  it('routes the tap with the card entry attached, then retires it', () => {
    const { deps, consumer } = armed();
    consumer(tap(`unmute:${ROOM}`));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1]).toMatchObject({
      target_seq: CARD_SEQ,
      choice: `unmute:${ROOM}`,
      roomMute: { roomId: ROOM, sessionKey: '!sess', promptId: PROMPT },
    });
    // Not an ordinary answer: no staleness refusal, no "answered:" echo path.
    expect(deps.noticeStalePromptReply).not.toHaveBeenCalled();
  });

  it('a double tap is a no-op with an honest message, never a second unmute', () => {
    const { deps, consumer } = armed();
    consumer(tap(`unmute:${ROOM}`));
    deps.routePromptReply.mockClear();
    consumer(tap(`unmute:${ROOM}`));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeRoomMuteIgnored).toHaveBeenCalledWith(CONVO, expect.objectContaining({ reason: 'retired' }));
  });

  it('a tap on a card the AGENT already retired (agent_chat_unmute) is refused, not honoured', () => {
    const { deps, consumer } = armed();
    consumer.roomMuteCards.retire(ROOM, '!sess');
    consumer(tap(`unmute:${ROOM}`));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeRoomMuteIgnored).toHaveBeenCalledWith(CONVO, expect.objectContaining({ reason: 'retired' }));
  });

  it('accepts the bare action id as well as the option value (I2)', () => {
    // The apps send the option VALUE, but the card also carries
    // `actions: [{id:'unmute'}]` for clients with structured handling. Two
    // hand-kept lists is exactly how lib/busy-queue.js documents an action
    // going dead on one client — provenance is already proven by target_seq,
    // so accepting both costs nothing.
    const { deps, consumer } = armed();
    consumer(tap('unmute'));
    expect(deps.routePromptReply).toHaveBeenCalledTimes(1);
    expect(deps.routePromptReply.mock.calls[0][1].roomMute).toMatchObject({ roomId: ROOM });
    expect(deps.noticeRoomMuteIgnored).not.toHaveBeenCalled();
  });

  it('refuses a choice the card never offered — the value must name THIS card\'s room', () => {
    const { deps, consumer, warnings } = armed();
    consumer(tap('unmute:some-other-room'));
    consumer(tap('yes'));
    expect(deps.routePromptReply).not.toHaveBeenCalled();
    expect(deps.noticeRoomMuteIgnored).toHaveBeenCalledWith(CONVO, expect.objectContaining({ reason: 'invalid-action' }));
    expect(warnings.some(w => /invalid room_mute action/.test(w))).toBe(true);
  });

  it('a seq the bridge never reserved stays an ordinary reply (provenance, not value shape)', () => {
    const { deps, consumer } = armed();
    // Same-looking choice, different (unregistered) target seq: it must flow
    // through the normal answer path, not silently unmute anything.
    consumer(tap(`unmute:${ROOM}`, 555));
    expect(deps.noticeRoomMuteIgnored).not.toHaveBeenCalled();
    expect(deps.routePromptReply.mock.calls[0][1].roomMute).toBeUndefined();
  });

  it('a card frame published by a CLIENT cannot register itself as tappable', () => {
    const { deps } = makeDeps();
    const consumer = createJournalInputConsumer(deps);
    // No note() reservation, and a user: sender: neither half is satisfied.
    consumer(baseFrame({
      seq: CARD_SEQ, sender: 'user:alice', type: 'prompt', convo_id: CONVO,
      payload: {
        kind: 'room_mute', prompt_id: PROMPT,
        options: [{ id: 'unmute', label: '🔊 Unmute', value: `unmute:${ROOM}` }],
      },
    }));
    consumer(tap(`unmute:${ROOM}`));
    expect(deps.noticeRoomMuteIgnored).not.toHaveBeenCalled();
    expect(deps.routePromptReply.mock.calls[0][1].roomMute).toBeUndefined();
  });

  it('session teardown evicts the card registry with the rest of the convo state', () => {
    const { deps, consumer } = armed();
    consumer.evictConvo(CONVO);
    consumer(tap(`unmute:${ROOM}`));
    expect(deps.noticeRoomMuteIgnored).not.toHaveBeenCalled();
    expect(deps.routePromptReply.mock.calls[0][1].roomMute).toBeUndefined();
  });
});

describe('coordinator events', () => {
  function consumer(overrides = {}) {
    const seams = {
      isControlConvo: () => false,
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn(() => null),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      resumeSessionForConvo: vi.fn(() => null),
      noticeUnknownConvo: vi.fn(),
      onCoordinatorEvent: vi.fn(),
      log: silentLog,
      ...overrides,
    };
    return { onEvent: createJournalInputConsumer(seams), seams };
  }

  it('hands assigned/released to the seam from any sender, with the seq', () => {
    const { onEvent, seams } = consumer();
    onEvent(baseFrame({ seq: 7, type: 'coordinator', sender: 'user:alice', payload: { role: 'assigned' } }));
    onEvent(baseFrame({ seq: 8, type: 'coordinator', sender: 'agent:box', payload: { role: 'released' } }));
    onEvent(baseFrame({ seq: 9, type: 'coordinator', sender: 'system', payload: { role: 'assigned' } }));
    expect(seams.onCoordinatorEvent.mock.calls).toEqual([
      ['convo-1', { role: 'assigned', seq: 7 }],
      ['convo-1', { role: 'released', seq: 8 }],
      ['convo-1', { role: 'assigned', seq: 9 }],
    ]);
  });

  it('is never input: no text route, no resume, no unknown-convo notice', () => {
    const { onEvent, seams } = consumer();
    onEvent(baseFrame({ type: 'coordinator', payload: { role: 'assigned' } }));
    expect(seams.routeTextToSession).not.toHaveBeenCalled();
    expect(seams.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(seams.findSessionByConvoId).not.toHaveBeenCalled();
    expect(seams.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('drops an unknown role or a missing convo id', () => {
    const { onEvent, seams } = consumer();
    onEvent(baseFrame({ type: 'coordinator', payload: { role: 'promoted' } }));
    onEvent(baseFrame({ type: 'coordinator', payload: null }));
    onEvent(baseFrame({ type: 'coordinator', convo_id: '', payload: { role: 'assigned' } }));
    expect(seams.onCoordinatorEvent).not.toHaveBeenCalled();
  });

  it('a throwing seam is contained; an unwired seam is a silent drop', () => {
    const warns = [];
    const { onEvent } = consumer({ onCoordinatorEvent: () => { throw new Error('boom'); }, log: { warn: (m) => warns.push(m) } });
    expect(() => onEvent(baseFrame({ type: 'coordinator', payload: { role: 'assigned' } }))).not.toThrow();
    expect(warns.some((w) => /onCoordinatorEvent threw: boom/.test(w))).toBe(true);
    const { onEvent: bare, seams } = consumer({ onCoordinatorEvent: undefined });
    bare(baseFrame({ type: 'coordinator', payload: { role: 'assigned' } }));
    expect(seams.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('memory: hands every memory marker to onMemoryEvent from any sender, stripped payloads included', () => {
    const { onEvent, seams } = consumer({ onMemoryEvent: vi.fn() });
    onEvent(baseFrame({ seq: 7, type: 'memory', sender: 'agent:box', payload: { memory_id: 'me_1', name: 'a', action: 'saved', created: true, by: 'agent' } }));
    onEvent(baseFrame({ seq: 8, type: 'memory', sender: 'user:alice', payload: { memory_id: 'me_2', action: 'deleted' } }));
    onEvent(baseFrame({ seq: 9, type: 'memory', sender: 'user:alice', payload: null }));
    expect(seams.onMemoryEvent.mock.calls).toEqual([
      ['convo-1', { seq: 7, action: 'saved', memoryId: 'me_1' }],
      ['convo-1', { seq: 8, action: 'deleted', memoryId: 'me_2' }],
      ['convo-1', { seq: 9, action: null, memoryId: null }],
    ]);
    expect(seams.routeTextToSession).not.toHaveBeenCalled();
    expect(seams.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(seams.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('memory_proposal: the journal\'s outcome goes to onMemoryProposal; any other sender is dropped; never input', () => {
    const { onEvent, seams } = consumer({ onMemoryProposal: vi.fn() });
    const payload = { proposal_id: 'mp_1', name: 'avoid-elm', action: 'save', outcome: 'approved', item: { id: 'it_9', num: 41 } };
    onEvent(baseFrame({ seq: 7, type: 'memory_proposal', sender: 'journal', payload }));
    onEvent(baseFrame({ seq: 8, type: 'memory_proposal', sender: 'agent:box', payload }));
    onEvent(baseFrame({ seq: 9, type: 'memory_proposal', sender: 'user:alice', payload }));
    expect(seams.onMemoryProposal.mock.calls).toEqual([['convo-1', payload]]);
    expect(seams.routeTextToSession).not.toHaveBeenCalled();
    expect(seams.resumeSessionForConvo).not.toHaveBeenCalled();
    expect(seams.noticeUnknownConvo).not.toHaveBeenCalled();
    const warns = [];
    const { onEvent: thrower } = consumer({ onMemoryProposal: () => { throw new Error('boom'); }, log: { warn: (m) => warns.push(m) } });
    expect(() => thrower(baseFrame({ type: 'memory_proposal', sender: 'journal', payload }))).not.toThrow();
    expect(warns.some((w) => /onMemoryProposal threw: boom/.test(w))).toBe(true);
    const { onEvent: bare, seams: none } = consumer({ onMemoryProposal: undefined });
    bare(baseFrame({ type: 'memory_proposal', sender: 'journal', payload }));
    expect(none.noticeUnknownConvo).not.toHaveBeenCalled();
  });

  it('memory: a throwing seam is contained, an unwired seam is a silent drop, a room convo still goes to the seam', () => {
    const warns = [];
    const { onEvent } = consumer({ onMemoryEvent: () => { throw new Error('boom'); }, log: { warn: (m) => warns.push(m) } });
    expect(() => onEvent(baseFrame({ type: 'memory', payload: { memory_id: 'me_1', action: 'saved' } }))).not.toThrow();
    expect(warns.some((w) => /onMemoryEvent threw: boom/.test(w))).toBe(true);
    const { onEvent: bare, seams } = consumer({ onMemoryEvent: undefined });
    bare(baseFrame({ type: 'memory', payload: { memory_id: 'me_1', action: 'saved' } }));
    expect(seams.noticeUnknownConvo).not.toHaveBeenCalled();
    const routeRoomFrame = vi.fn();
    const onMemoryEvent = vi.fn();
    const { onEvent: roomy } = consumer({ roomFor: () => ({ peerName: 'x' }), routeRoomFrame, onMemoryEvent });
    roomy(baseFrame({ type: 'memory', payload: { memory_id: 'me_1', action: 'saved' } }));
    expect(routeRoomFrame).not.toHaveBeenCalled();
    expect(onMemoryEvent).toHaveBeenCalledTimes(1);
  });

  it('a coordinator frame in an active room convo still goes to the coordinator seam, not the room', () => {
    const routeRoomFrame = vi.fn();
    const { onEvent, seams } = consumer({ roomFor: () => ({ peerName: 'x' }), routeRoomFrame });
    onEvent(baseFrame({ type: 'coordinator', payload: { role: 'assigned' } }));
    expect(routeRoomFrame).not.toHaveBeenCalled();
    expect(seams.onCoordinatorEvent).toHaveBeenCalledTimes(1);
  });
});

describe('createJournalInputConsumer — user: frames must be the owner', () => {
  function makeDeps(overrides = {}) {
    return {
      isControlConvo: vi.fn((id) => id === 'control-1'),
      handleControlCommand: vi.fn(),
      findSessionByConvoId: vi.fn(() => ({ claudeSessionId: 'convo-1' })),
      routeTextToSession: vi.fn(),
      routePromptReply: vi.fn(),
      noticeUnknownConvo: vi.fn(),
      log: silentLog,
      ...overrides,
    };
  }

  it('routes the owner and drops another user once the owner is known', () => {
    const onForeignUser = vi.fn();
    const deps = makeDeps({ ownerName: () => 'alice', onForeignUser });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ sender: 'user:alice' }));
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    consumer(baseFrame({ sender: 'user:bob', seq: 2 }));
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    expect(onForeignUser).toHaveBeenCalledWith('bob');
    consumer(baseFrame({ sender: 'user:bob', convo_id: 'control-1', payload: { body: '/start' } }));
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
  });

  it('keeps the old behaviour when the owner name is not tracked', () => {
    const deps = makeDeps();
    createJournalInputConsumer(deps)(baseFrame({ sender: 'user:bob' }));
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
  });

  it('holds user messages while the owner name is unknown and replays the owner\'s once it is known', async () => {
    let owner = null;
    let resolveRefresh;
    const onOwnerUnknown = vi.fn(() => new Promise((r) => { resolveRefresh = r; }));
    const deps = makeDeps({ ownerName: () => owner, onOwnerUnknown });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ sender: 'user:bob', seq: 1 }));
    consumer(baseFrame({ sender: 'user:alice', seq: 2 }));
    consumer(baseFrame({ sender: 'user:bob', convo_id: 'control-1', payload: { body: '/start' }, seq: 3 }));
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
    expect(onOwnerUnknown).toHaveBeenCalled();
    owner = 'alice';
    resolveRefresh('alice');
    await Promise.resolve(); await Promise.resolve();
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
    expect(deps.routeTextToSession.mock.calls[0][2]).toMatchObject({ seq: 2 });
    expect(deps.handleControlCommand).not.toHaveBeenCalled();
  });

  it('keeps holding when the refresh settles without a name', async () => {
    const deps = makeDeps({ ownerName: () => null, onOwnerUnknown: () => Promise.resolve(null) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ sender: 'user:alice' }));
    await Promise.resolve(); await Promise.resolve();
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
  });

  it('replays at once when the owner lookup answers synchronously', () => {
    let owner = null;
    const deps = makeDeps({ ownerName: () => owner, onOwnerUnknown: () => { owner = 'alice'; } });
    createJournalInputConsumer(deps)(baseFrame({ sender: 'user:alice' }));
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
  });

  it('asks again with backoff while messages are held, and replays when the name comes in', async () => {
    let owner = null;
    const timers = [];
    const onOwnerUnknown = vi.fn(() => Promise.resolve(null));
    const deps = makeDeps({ ownerName: () => owner, onOwnerUnknown, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; }, clearTimer: () => {} });
    createJournalInputConsumer(deps)(baseFrame({ sender: 'user:alice' }));
    await Promise.resolve(); await Promise.resolve();
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(5_000);
    owner = 'alice';
    timers[0].fn();
    await Promise.resolve(); await Promise.resolve();
    expect(onOwnerUnknown).toHaveBeenCalledTimes(2);
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
  });

  it('lets the caller replay held messages when another path learns the name', () => {
    let owner = null;
    const deps = makeDeps({ ownerName: () => owner, onOwnerUnknown: () => new Promise(() => {}) });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ sender: 'user:alice' }));
    expect(deps.routeTextToSession).not.toHaveBeenCalled();
    owner = 'alice';
    consumer.replayHeldOwnerFrames();
    expect(deps.routeTextToSession).toHaveBeenCalledTimes(1);
  });

  it('holds a room message from a user while the owner name is unknown', () => {
    const routeRoomFrame = vi.fn();
    const deps = makeDeps({ ownerName: () => null, roomFor: (id) => (id === 'room-1' ? { roomId: 'room-1' } : null), routeRoomFrame });
    createJournalInputConsumer(deps)(baseFrame({ convo_id: 'room-1', sender: 'user:bob' }));
    expect(routeRoomFrame).not.toHaveBeenCalled();
  });

  it('drops another user in a room', () => {
    const routeRoomFrame = vi.fn();
    const deps = makeDeps({ ownerName: () => 'alice', roomFor: (id) => (id === 'room-1' ? { roomId: 'room-1' } : null), routeRoomFrame });
    const consumer = createJournalInputConsumer(deps);
    consumer(baseFrame({ convo_id: 'room-1', sender: 'user:bob' }));
    expect(routeRoomFrame).not.toHaveBeenCalled();
    consumer(baseFrame({ convo_id: 'room-1', sender: 'user:alice' }));
    expect(routeRoomFrame).toHaveBeenCalledTimes(1);
  });
});
