import { afterEach, describe, expect, it, vi } from 'vitest';
import { plain, plainCopyEnabled, PLAIN_COPY_KEYS } from '../lib/plain-copy.js';
import { CodexPromptQueue } from '../lib/codex-prompts.js';
import { formatAndRoute } from '../lib/codex-event-format.js';
import { renderSlowToolNotice, slowToolNoticeSummary } from '../lib/slow-tool-notice.js';
import { formatRoomDeliveryFailedNotice } from '../lib/room-delivery.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
const on = () => vi.stubEnv('MATRON_PLAIN_COPY', '1');

function setup() {
  const respond = vi.fn(() => true), publish = vi.fn(() => true), notice = vi.fn();
  const queue = new CodexPromptQueue({ respond, reject: vi.fn(), publish, notice, submitAsync: vi.fn(() => true), timeoutMs: 1000 });
  return { queue, respond, publish, notice };
}

function codexCtx() {
  const bodies = [];
  const publisher = {
    publishText: (_id, payload) => { bodies.push(payload.body); return true; },
    publishActivity() {}, publishToolOutput() {}, publishDiff() {}, publishStatus() {},
  };
  return { bodies, ctx: { publisher, convoId: 'c:codex:r', runId: 'r', meta: { schemaVersion: 'codex-cli 0.146.0' }, state: {}, log: { warn: vi.fn() } } };
}

describe('switch', () => {
  it('is off by default and for any value other than 1', () => {
    expect(plainCopyEnabled({})).toBe(false);
    expect(plainCopyEnabled({ MATRON_PLAIN_COPY: '0' })).toBe(false);
    expect(plainCopyEnabled({ MATRON_PLAIN_COPY: '1' })).toBe(true);
    expect(plain('codexExpired', {}, {})).toBeUndefined();
  });
  it('returns undefined for an unknown key when on', () => {
    expect(plain('nope', {}, { MATRON_PLAIN_COPY: '1' })).toBeUndefined();
  });
  it('no plain text has an em-dash or the words Codex or session', () => {
    const env = { MATRON_PLAIN_COPY: '1' };
    const args = { person: 'Sam', name: 'Sam', count: 2, error: 'boom', span: 'x', elapsedMs: 180000, note: 'n', message: 'm', url: 'https://a.b/', field: { title: 't' }, params: { command: 'ls' }, index: 1, total: 2 };
    for (const key of PLAIN_COPY_KEYS) {
      const text = plain(key, args, env);
      expect(typeof text, key).toBe('string');
      expect(text, key).not.toMatch(/—|Codex|[Ss]ession/);
    }
  });
});

describe('approval card', () => {
  const cmd = { id: 1, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /tmp/x', cwd: '/home/u/proj', reason: 'clean up' } };

  it('off: unchanged text and labels', async () => {
    const h = setup(); h.queue.add(cmd); await settle();
    const card = h.publish.mock.calls[0][0];
    expect(card.question).toBe('Codex requests permission\nrm -rf /tmp/x\nclean up\nDirectory: /home/u/proj');
    expect(card.options.map(o => o.label)).toEqual(['Allow once', 'Allow for session', 'Deny']);
  });

  it('on: plain text, command only under Details', async () => {
    on();
    const h = setup(); h.queue.add(cmd); await settle();
    const q = h.publish.mock.calls[0][0].question;
    expect(q.split('\n\nDetails:\n')[0]).toBe('Your assistant wants to run something on your computer.\nWhy: clean up');
    expect(q).toContain('\n\nDetails:\nrm -rf /tmp/x');
    expect(h.publish.mock.calls[0][0].options.map(o => o.label)).toEqual(['Allow this once', 'Allow until I close this chat', 'Don’t allow']);
  });

  it('on: file change names the file, not the path or JSON', async () => {
    on();
    const h = setup();
    h.queue.add({ id: 2, method: 'item/fileChange/requestApproval', params: { fileChanges: { '/home/u/proj/budget.xlsx': { type: 'update' } }, grantRoot: '/home/u/proj' } });
    await settle();
    const q = h.publish.mock.calls[0][0].question;
    expect(q).toBe('Your assistant wants to change budget.xlsx.\nIt may also change other files in the folder proj.');
  });

  it('on: tapping each button resolves by value to the same decision as before', async () => {
    on();
    for (const [index, decision] of [[0, 'accept'], [1, 'acceptForSession'], [2, 'decline']]) {
      const h = setup(); h.queue.add(cmd); await settle();
      const value = h.queue.active.options[index].value;
      expect(h.queue.answer({ choice: value })).not.toBeNull();
      expect(h.respond).toHaveBeenCalledWith(1, { decision });
    }
  });

  it('on: tapping by option id works too', async () => {
    on();
    const h = setup(); h.queue.add(cmd); await settle();
    h.queue.answer({ choice: h.queue.active.options[2].id });
    expect(h.respond).toHaveBeenCalledWith(1, { decision: 'decline' });
  });

  it('on: typed new label and typed old label both resolve', async () => {
    on();
    for (const [text, decision] of [['Allow this once', 'accept'], ['allow once', 'accept'], ['Allow for session', 'acceptForSession'], ['Don’t allow', 'decline'], ['Deny', 'decline'], ["Don't allow", 'decline']]) {
      const h = setup(); h.queue.add(cmd); await settle();
      expect(h.queue.answer({ text }), text).not.toBeNull();
      expect(h.respond).toHaveBeenCalledWith(1, { decision });
    }
  });

  it('on: permissions approvals keep their scope mapping', async () => {
    on();
    const h = setup();
    h.queue.add({ id: 3, method: 'item/permissions/requestApproval', params: { permissions: { network: { enabled: true } } } });
    await settle();
    expect(h.publish.mock.calls[0][0].question).toMatch(/^Your assistant wants to use the internet\./);
    h.queue.answer({ choice: h.queue.active.options[1].value });
    expect(h.respond).toHaveBeenCalledWith(3, { permissions: { network: { enabled: true } }, scope: 'session' });
  });

  it('on: multi-question prefix and expiry/secret notices are plain; off they are not', async () => {
    on();
    const h = setup();
    h.queue.add({ id: 4, method: 'item/tool/requestUserInput', params: { questions: [
      { id: 'a', question: 'A?', options: [{ label: 'Yes' }] }, { id: 'b', question: 'B?', options: [{ label: 'Yes' }] }] } });
    await settle();
    expect(h.publish.mock.calls[0][0].question).toBe('Question 1 of 2: A?');
    h.queue.add({ id: 5, method: 'item/tool/requestUserInput', params: { questions: [{ id: 's', question: 'pw', isSecret: true }] } });
    expect(h.notice.mock.calls[0][0]).toMatch(/^Your assistant asked for a password/);
    vi.unstubAllEnvs();
    const o = setup();
    o.queue.add({ id: 6, method: 'item/tool/requestUserInput', params: { questions: [{ id: 's', question: 'pw', isSecret: true }] } });
    expect(o.notice.mock.calls[0][0]).toBe('Codex requested sensitive input. Use Matron’s request_secret tool to open the secure form.');
  });

  it('expiry notice', async () => {
    vi.useFakeTimers(); on();
    const h = setup(); h.queue.add(cmd);
    vi.advanceTimersByTime(1001);
    expect(h.notice).toHaveBeenCalledWith('Your assistant was waiting for your answer, but it took too long, so I said no. Ask it to try again.');
    vi.useRealTimers();
  });
});

describe('codex errors', () => {
  it('off: old text', () => {
    const { bodies, ctx } = codexCtx();
    formatAndRoute({ type: 'error', message: 'unexpected status 404 Not Found' }, ctx);
    expect(bodies).toEqual(['⚠️ Codex error: `unexpected status 404 Not Found`']);
  });
  it('on: plain headline, raw span only under Details, no backticks', () => {
    on();
    const { bodies, ctx } = codexCtx();
    formatAndRoute({ type: 'error', message: 'unexpected status 404 Not Found' }, ctx);
    expect(bodies).toEqual(['⚠️ Your assistant hit a problem and stopped. Try again.\n\nDetails:\nunexpected status 404 Not Found']);
  });
  it('on: turn failed', () => {
    on();
    const { bodies, ctx } = codexCtx();
    formatAndRoute({ type: 'turn.failed', error: { message: 'stream disconnected' } }, ctx);
    expect(bodies.at(-1)).toMatch(/^⚠️ Your assistant couldn’t finish that\. Try asking again\./);
  });
});

describe('slow step notice', () => {
  const event = { toolName: 'shell', elapsedMs: 7 * 60000, reminder: true };
  it('off: old text', () => {
    expect(renderSlowToolNotice(event)).toBe('⏳ `shell` is STILL running (7m). If it seems stuck, tap Stop (or send "interrupt") to cancel it.');
    expect(slowToolNoticeSummary(event)).toBe('shell is STILL running (7m)');
  });
  it('on: no tool name, no command words', () => {
    on();
    expect(renderSlowToolNotice(event)).toBe('⏳ Still working (7 minutes so far). Tap Stop if it seems stuck.');
    expect(renderSlowToolNotice({ ...event, reminder: false })).not.toMatch(/shell|interrupt|!esc/);
    expect(slowToolNoticeSummary(event)).toBe('Still working (7 minutes)');
  });
});

describe('constants read at import', () => {
  it('room notices follow the switch', async () => {
    const off = await import('../lib/room-delivery.js');
    expect(off.ROOM_MUTED_NOT_DELIVERED_NOTICE).toBe('🔇 Not delivered — this chat is muted.');
    expect(formatRoomDeliveryFailedNotice(1)).toContain('agent_chat_read');
    vi.resetModules(); on();
    const onMod = await import('../lib/room-delivery.js');
    expect(onMod.ROOM_MUTED_NOT_DELIVERED_NOTICE).toBe('🔇 Not sent: this chat is switched off.');
    expect(onMod.formatRoomDeliveryFailedNotice(2)).toBe('⚠️ Couldn’t pass on 2 waiting messages. They’re saved, and your assistant can read them later.');
  });
});

describe('before and after examples', () => {
  it('foreign and restart notices', () => {
    const env = { MATRON_PLAIN_COPY: '1' };
    expect(plain('foreignNotDeliveredPerson', { person: 'Sam' }, env)).toBe('⚠️ Sam wrote to you, but your assistant can’t reply to other people yet. Their message is saved.');
    expect(plain('restartNoteCard', {}, env)).toBe('⚠️ Matron restarted and couldn’t pick this chat back up. Tap to carry on.');
    expect(plain('restartCardBackground', { note: 'check logs' }, env)).toBe('⚠️ Matron restarted and the background work stopped partway. Tap to carry on.\n\nYour note: check logs');
  });
});
