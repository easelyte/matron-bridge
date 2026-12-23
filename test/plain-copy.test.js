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
  const posts = [];
  const publisher = {
    publishText: (_id, payload) => { posts.push(payload); return true; },
    publishActivity() {}, publishToolOutput() {}, publishDiff() {}, publishStatus() {},
  };
  return { posts, ctx: { publisher, convoId: 'c:codex:r', runId: 'r', meta: { schemaVersion: 'codex-cli 0.146.0' }, state: {}, log: { warn: vi.fn() } } };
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
  it('plain copy avoids em-dashes, session terminology, and unnecessary Codex references', () => {
    const env = { MATRON_PLAIN_COPY: '1' };
    const args = { person: 'Sam', name: 'Sam', count: 2, error: 'boom', span: 'x', elapsedMs: 180000, note: 'n', message: 'm', url: 'https://a.b/', field: { title: 't' }, params: { command: 'ls' }, index: 1, total: 2 };
    for (const key of PLAIN_COPY_KEYS) {
      const text = plain(key, args, env);
      expect(typeof text, key).toBe('string');
      expect(text, key).not.toContain('—');
      if (key !== 'permissionAlways' && key !== 'permissionAnswered') expect(text, key).not.toMatch(/[Ss]ession/);
      if (key !== 'codexError' && key !== 'codexTurnFailed') expect(text, key).not.toMatch(/Codex/);
    }
  });
});

describe('tool permission copy', () => {
  const env = { MATRON_PLAIN_COPY: '1' };

  it.each([
    ['mcp__claude_ai_Test_Server__list_items', 'use Test Server (list items)'],
    ['mcp__local_server__get_item', 'use local server (get item)'],
    ['Bash', 'run a command'],
    ['Read', 'read a file'],
    ['Edit', 'change a file'],
    ['Write', 'change a file'],
    ['MultiEdit', 'change a file'],
    ['NotebookEdit', 'change a file'],
    ['WebFetch', 'open a web page'],
    ['WebSearch', 'search the web'],
    ['UnknownTool', 'use UnknownTool'],
  ])('describes %s in the question and reply', (toolName, action) => {
    const preview = '{"pageSize":1}';
    expect(plain('permissionQuestion', { toolName, preview }, env)).toBe(
      `Your assistant wants to ${action}.\n\nDetails:\n${toolName}\n${preview}`,
    );
    expect(plain('permissionAnswered', { toolName, verdict: 'allow' }, env)).toBe(`Allowed once: ${action.replace(/^use /, '')}.`);
  });

  it.each([
    ['allow', 'Allowed once: read a file.'],
    ['always', 'Allowed for this session: read a file.'],
    ['deny', 'Denied: read a file.'],
  ])('formats the %s reply only in plain mode', (verdict, expected) => {
    const args = { toolName: 'Read', verdict };
    expect(plain('permissionAnswered', args, env)).toBe(expected);
    expect(plain('permissionAnswered', args, {})).toBeUndefined();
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

  it('on: plain text with the command in the headline, usual button labels', async () => {
    on();
    const h = setup(); h.queue.add(cmd); await settle();
    const q = h.publish.mock.calls[0][0].question;
    expect(q.split('\n\nDetails:\n')[0]).toBe('Your assistant wants to run: rm -rf /tmp/x\nWhy: clean up');
    expect(q.split('\n\nDetails:\n')[1]).toBe('Folder: /home/u/proj');
    expect(h.publish.mock.calls[0][0].options.map(o => o.label)).toEqual(['Allow once', 'Allow for session', 'Deny']);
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
    const { posts, ctx } = codexCtx();
    formatAndRoute({ type: 'error', message: 'unexpected status 404 Not Found' }, ctx);
    expect(posts.map(post => post.body)).toEqual(['⚠️ Codex error: `unexpected status 404 Not Found`']);
  });
  it('on: plain headline, raw span only under Details, no backticks', () => {
    on();
    const { posts, ctx } = codexCtx();
    formatAndRoute({ type: 'error', message: 'unexpected status 404 Not Found' }, ctx);
    expect(posts).toEqual([{
      body: '⚠️ Codex hit a problem and kept going.\n\nDetails:\nunexpected status 404 Not Found',
      from: 'assistant',
      notice: { kind: 'error', icon: '⚠️', summary: 'Codex hit a problem and kept going.', failed: true, recovered: true },
    }]);
  });
  it('on: turn failed', () => {
    on();
    const { posts, ctx } = codexCtx();
    formatAndRoute({ type: 'turn.failed', message: 'stream disconnected' }, ctx);
    expect(posts).toEqual([{
      body: '⚠️ Codex hit a problem and stopped. Send a message to try again.\n\nDetails:\nstream disconnected',
      from: 'assistant',
    }]);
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
  it('the locked-box refusal keeps its reason', () => {
    expect(plain('signedApprovalOnly', {}, { MATRON_PLAIN_COPY: '1' })).toBe('🔒 This box only starts chats you approve with Face ID. Use the New Chat button.');
  });

  it('foreign delivery notices', () => {
    const env = { MATRON_PLAIN_COPY: '1' };
    expect(plain('foreignNotDeliveredPerson', { person: 'Sam' }, env)).toBe('⚠️ Sam wrote to you, but your assistant can’t reply to other people yet. Their message is saved.');
  });
});

describe('wake, compaction, restart, and stop copy', () => {
  const env = { MATRON_PLAIN_COPY: '1' };

  it.each([
    ['resumeIdle', "⏳ Waking this chat up. Your message will go through when it's ready."],
    ['roomWake', '⏳ Waking this chat up to pass on a message from another chat.'],
    ['inviteWake', '⏳ Waking this chat up to handle a request from another assistant.'],
    ['compactStart', '🗜️ Compacting this chat so your assistant can keep working.'],
    ['compactDone', '✅ Chat compacted.'],
    ['restartNoteResumed', '🔄 Matron restarted. Picking this chat back up where it left off.'],
    ['restartCardTurn', '⚠️ Matron restarted while your assistant was working, so the work stopped. Tap Continue to pick it back up.'],
    ['restartCardBackground', '⚠️ Matron restarted and stopped the work running in the background. Tap Continue to pick it back up.'],
    ['restartNoteCard', "⚠️ Matron restarted and couldn't pick this chat back up. Tap Continue to carry on."],
    ['restartContinue', '▶️ Continue'],
    ['steerSent', '↪ Your assistant will see this after its current step.'],
    ['stopping', '⏹ Stopping…'],
    ['stillStopping', 'Still stopping…'],
    ['nothingToStop', 'Nothing to stop.'],
  ])('%s has the requested wording and respects the switch', (key, expected) => {
    expect(plain(key, {}, env)).toBe(expected);
    expect(plain(key, {}, {})).toBeUndefined();
  });

  it('keeps the saved note below the background restart instructions', () => {
    expect(plain('restartCardBackground', { note: 'check logs' }, env)).toBe(
      '⚠️ Matron restarted and stopped the work running in the background. Tap Continue to pick it back up.\n\nYour note: check logs',
    );
  });

  it.each([
    ['sessionCrashRestart', { exitCode: 17, attempt: 2 }, 'This chat stopped unexpectedly and restarted by itself.', 'Exit code: 17\nAttempt: 2/3'],
    ['sessionEnded', { exitCode: 0 }, 'This chat ended.', 'Exit code: 0'],
    ['codexError', { span: '`example error`' }, '⚠️ Codex hit a problem and kept going.', 'example error'],
    ['codexTurnFailed', { span: '`example error`' }, '⚠️ Codex hit a problem and stopped. Send a message to try again.', 'example error'],
  ])('%s puts diagnostics below the headline only when present', (key, args, headline, diagnostic) => {
    expect(plain(key, args, env)).toBe(`${headline}\n\nDetails:\n${diagnostic}`);
    expect(plain(key, {}, env)).toBe(headline);
    expect(plain(key, args, {})).toBeUndefined();
  });
});
