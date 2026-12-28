import { describe, it, expect } from 'vitest';
import { isUsersOwn, markOwnTurn, isOwnTurn, ownTurnMustWait, inTurnNotUsersOwn, ownTurnBatchSize, tagCauses } from '../lib/turn-cause.js';
import { compactBatchSize, batchDeferralReason } from '../lib/compact-priority.js';
import { holdEntry } from '../lib/queue-edit-hold.js';
import { queueFlushNotice } from '../lib/queue-flush-notice.js';

const c = (kind, ref = null) => ({ kind, ...(ref ? { ref } : {}), at: 1 });
const entry = (text, causes) => tagCauses([{ type: 'text', text }], causes);
const tap = (text = 'tapped "Send it"') => markOwnTurn(entry(text, [c('item_tap', 'item:7@x')]));
const reminder = () => entry('reminder', [c('reminder')]);
const typed = () => entry('typed', [c('user_message', 'convo:3')]);

describe('isUsersOwn', () => {
  it('is true only when every cause is the user\'s message, reply or tap', () => {
    expect(isUsersOwn([c('item_tap')])).toBe(true);
    expect(isUsersOwn([c('user_message'), c('item_reply')])).toBe(true);
    expect(isUsersOwn([c('room_message'), c('item_tap')])).toBe(false);
    expect(isUsersOwn([c('integration')])).toBe(false);
    expect(isUsersOwn([c('carry_on')])).toBe(false);
  });
  it('is false with no causes: an unknown start is not the user\'s', () => {
    expect(isUsersOwn(null)).toBe(false);
    expect(isUsersOwn([])).toBe(false);
    expect(isUsersOwn(undefined)).toBe(false);
  });
});

describe('the own-turn mark', () => {
  it('rides on the entry without showing in its JSON', () => {
    const e = tap();
    expect(isOwnTurn(e)).toBe(true);
    expect(JSON.stringify(e)).toBe('[{"type":"text","text":"tapped \\"Send it\\""}]');
    expect(isOwnTurn(typed())).toBe(false);
    expect(isOwnTurn(null)).toBe(false);
  });
});

describe('ownTurnMustWait', () => {
  const busy = (causes) => ({ busy: true, currentTurn: causes ? { causes, startedAt: 1 } : null });
  it('holds a marked reply out of a turn anything but the user started', () => {
    expect(ownTurnMustWait(busy([c('room_message')]), [tap()])).toBe(true);
    expect(ownTurnMustWait(busy([c('item_tap'), c('alert')]), [tap()])).toBe(true);
    expect(ownTurnMustWait(busy(null), [tap()])).toBe(true);
  });
  it('lets it into a turn the user started, and into a free session', () => {
    expect(ownTurnMustWait(busy([c('user_message')]), [tap()])).toBe(false);
    expect(ownTurnMustWait({ busy: false, currentTurn: null }, [tap()])).toBe(false);
  });
  it('holds it out of a turn paused at a prompt: busy is clear but the turn is still open', () => {
    const paused = { busy: false, currentTurn: { causes: [c('room_message')], startedAt: 1 } };
    expect(inTurnNotUsersOwn(paused)).toBe(true);
    expect(ownTurnMustWait(paused, [tap()])).toBe(true);
    expect(inTurnNotUsersOwn({ busy: false, currentTurn: { causes: [c('item_reply')], startedAt: 1 } })).toBe(false);
    expect(inTurnNotUsersOwn({ busy: false, currentTurn: null })).toBe(false);
  });
  it('never holds a batch with no marked reply', () => {
    expect(ownTurnMustWait(busy([c('room_message')]), [typed(), reminder()])).toBe(false);
  });
});

describe('batches around a reply that starts its own turn', () => {
  it('keeps the whole queue when no entry is marked', () => {
    const queue = [typed(), reminder(), typed()];
    expect(ownTurnBatchSize(queue)).toBe(3);
    expect(compactBatchSize(queue)).toBe(3);
  });
  it('sends what is not the user\'s first, and the tap in the next turn', () => {
    const queue = [reminder(), entry('no cause', null), tap()];
    expect(compactBatchSize(queue)).toBe(2);
    expect(batchDeferralReason(queue.slice(0, 2), queue.slice(2))).toBe('ownTurn');
    expect(compactBatchSize(queue.slice(2))).toBe(1);
  });
  it('sends the tap first when it is at the front, with the user\'s other input', () => {
    expect(compactBatchSize([tap(), typed(), reminder(), tap()])).toBe(2);
    expect(compactBatchSize([tap(), reminder()])).toBe(1);
    expect(compactBatchSize([tap(), tap()])).toBe(2);
  });
  it('still stops at an entry held for editing, and says so', () => {
    const held = typed();
    holdEntry(held, { setTimer: () => 0 });
    const queue = [tap(), held, reminder()];
    expect(compactBatchSize(queue)).toBe(1);
    expect(batchDeferralReason(queue.slice(0, 1), queue.slice(1))).toBe('edit');
  });
  it('keeps the old reasons when the deferred entries are not given', () => {
    expect(batchDeferralReason([[{ type: 'text', text: '/compact' }]])).toBe('compact');
    expect(batchDeferralReason([typed()])).toBe('edit');
  });
});

describe('queueFlushNotice for a reply that starts its own turn', () => {
  it('echoes the batch and says the rest go in the next turn', () => {
    const n = queueFlushNotice('turnEnd', { queued: 1, deferred: 1, deferredBy: 'ownTurn', summary: { plain: '  1. reminder' } });
    expect(n.plain).toBe('📬 Sending 1 queued message:\n  1. reminder\n— the other 1 queued message goes after this turn: a reply on an item starts a turn of its own.');
    const m = queueFlushNotice('sendNow', { queued: 1, deferred: 2, deferredBy: 'ownTurn', summary: { plain: '  1. x' } });
    expect(m.plain).toBe('⚡ Sending 1 queued message now:\n  1. x\n— the other 2 messages go after this turn: a reply on an item starts a turn of its own.');
  });
});
