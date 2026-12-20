import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { noticeMeta } from '../lib/system-notice.js';
import { describe, expect, it } from 'vitest';

// Check notice publishers and their wiring without starting the bridge process.
describe('extra notice kinds are set where the events already happen', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

  it('sendKindNotice sends through sendToRoom with the notice tag and tells the caller when it could not', () => {
    const start = index.indexOf('function sendKindNotice(');
    expect(start).toBeGreaterThan(-1);
    const body = index.slice(start, index.indexOf('\n}\n', start));
    expect(body).toMatch(/if \(!meta \|\| !session\?\.roomId\) return false;/);
    expect(body).toMatch(/sendToRoom\(session\.roomId, plain, \{ notice: meta \}\)/);
    expect(body).toMatch(/\.catch\(/);
    expect(body).toMatch(/return true;/);
    expect(body).toMatch(/return false;/);
  });

  it('marks both crash-restart notices as failures in print and interactive modes', () => {
    const sites = index.match(/if \(restarted\.sendCallback\) \{\s*\n\s*restarted\.sendCallback\(\s*`\[Session crashed[\s\S]*?\);/g);
    expect(sites).toHaveLength(2);
    for (const site of sites) {
      expect(site).toContain('{ failed: true }');
    }
    expect(index).not.toContain('crash_restart');
  });

  it('tags the slow-tool notice and falls back to the plain callback', () => {
    expect(index).toMatch(/notify: \(\{ toolName, elapsedMs, reminder, description, toolUseId, file \}\) => \{/);
    expect(index).toMatch(/noticeMeta\('slow_tool', text, \{\s*summary: slowToolNoticeSummary\(\{ toolName, elapsedMs, reminder \}\),\s*description,\s*descriptionMax: SLOW_TOOL_DESCRIPTION_MAX,\s*toolUseId,\s*file,\s*\}\)/);
    expect(index).toMatch(/if \(!session\.iv\) session\.slowToolNotices\?\.toolStarted\(block\.id, toolName, input\.description, slowToolFilePath\(toolName, input\)\)/);
    expect(index).toMatch(/if \(!sendKindNotice\(session, 'slow_tool', text, meta\)\) session\.sendCallback\(text\);/);
  });

  it('tags the !restart result line', () => {
    expect(index).toMatch(/sendKindNotice\(restarted, 'restart', restartedLine\)\) await sendReply\(restartedLine\)/);
  });

  it('tags the Coordinator switch notice and falls back to the plain reply', () => {
    expect(index).toMatch(/if \(!sendKindNotice\(session, 'control', switchLine\)\) ctx\.sendReply\(switchLine\);/);
    expect(index).toContain("'🧭 This chat is now the Coordinator");
    expect(index).toContain("'🧭 This chat is no longer the Coordinator");
  });

  it('marks the Codex active-writer notice as a failure', () => {
    const re = index.match(/(\/\\bthread \\S\+ already has an active writer\\b\/)\.test\(String\(error\)\)/);
    expect(re).not.toBeNull();
    const writer = new RegExp(re[1].slice(1, -1));
    expect(writer.test('thread 0199-abcd already has an active writer')).toBe(true);
    expect(writer.test('Codex turn interrupted.')).toBe(false);
    expect(writer.test('the thread already has an active writer in the pool')).toBe(false);
    expect(index).toMatch(/active writer\\b\/\.test\(String\(error\)\) && sendKindNotice\(session, 'error', message, noticeMeta\(/);
    expect(index).toContain("noticeMeta('error', message, { failed: true })");
  });

  it('keeps failed room flushes and stranded room messages untagged', () => {
    // The web app compacts payload.notice rows.
    expect(index).toMatch(/journalPublishNotice\(journalConvoIdFor\(session\), flushLine,\s*flushed \? noticeMeta\('queue', flushLine, \{ queueEvent: 'delivered', queueCount: pending \}\) : null\);/);
    expect(index).toContain('journalPublishNotice(convoId, formatRoomDeliveryFailedNotice(strandedRoomMessages));');
    expect(index).not.toContain('delivery_failed');
  });

  it('tags the sleeping-session announcement and publishes the dropped-queue failure without payload.notice', () => {
    const published = [];
    const context = {
      JOURNAL_ENABLED: true,
      journalPublisher: { publishText: (id, payload) => published.push({ id, ...payload }) },
      claudePublish: { text: (text) => text, fields: (fields) => fields },
      noticeMeta,
      noticeSilent: () => false,
      sessions: new Map(),
      console,
      resumePersistedSession: () => ({}),
      journalConvoIdFor: () => 'convo',
      plain: () => null,
    };
    for (const fn of ['journalPublishNotice', 'resumeSleepingSession', 'notifyUndeliveredQueue']) {
      const start = index.indexOf(`function ${fn}(`);
      expect(start).toBeGreaterThan(-1);
      runInNewContext(index.slice(start, index.indexOf('\n}\n', start) + 2), context);
    }
    context.resumeSleepingSession('room', {}, 'convo', '⏳ Waking this chat up.');
    context.notifyUndeliveredQueue({}, [[{ type: 'text', text: 'message' }]]);
    expect(published).toEqual([
      { id: 'convo', body: '⏳ Waking this chat up.', from: 'assistant',
        notice: { kind: 'resume', icon: '⏳', summary: 'Waking this chat up.', resume_event: 'resuming' } },
      { id: 'convo', body: "⚠️ Couldn't deliver your queued message — the session ended before it was sent.",
        from: 'assistant' },
    ]);
  });

  it('only adds failure metadata when the journal notice has a kind', () => {
    const published = [];
    const context = {
      JOURNAL_ENABLED: true,
      journalPublisher: { publishText: (_id, payload) => published.push(payload) },
      claudePublish: { text: (text) => text, fields: (fields) => fields },
      noticeMeta,
      noticeSilent: () => false,
      console,
    };
    const start = index.indexOf('function journalPublishNotice(');
    runInNewContext(index.slice(start, index.indexOf('\n}\n', start) + 2), context);
    const message = 'Could not deliver the message.';
    context.journalPublishNotice('convo', message, null, { failed: true });
    context.journalPublishNotice('convo', message, noticeMeta('room', message), { failed: true });
    expect(published[0]).toEqual({ body: message, from: 'assistant' });
    expect(published[1].notice).toMatchObject({ kind: 'room', failed: true });
  });

  it('mirrors failure metadata and leaves the notice’s silence policy in place', async () => {
    const published = [];
    const context = {
      sessions: new Map([['room', {}]]),
      claudePublish: { text: (text) => text },
      noticeMeta,
      noticeSilent: (notice) => notice?.kind === 'control',
      flushingReplyCauses: null,
      journalPublish: (_session, method, payload) => published.push({ method, ...payload }),
    };
    const start = index.indexOf('async function sendToRoom(');
    runInNewContext(index.slice(start, index.indexOf('\n}\n', start) + 2), context);
    const notice = noticeMeta('control', 'Could not change the model.');
    await context.sendToRoom('room', 'Could not change the model.', { notice, failed: true });
    await context.sendToRoom('room', 'Could not deliver the message.', { failed: true });
    expect(published).toEqual([
      { method: 'publishText', body: 'Could not change the model.', from: 'assistant',
        notice: { ...notice, failed: true }, silent: true },
      { method: 'publishText', body: 'Could not deliver the message.', from: 'assistant' },
    ]);
    expect(notice).not.toHaveProperty('failed');
  });

  it('adds no turn-start marker: no turn_start key is published', () => {
    expect(index).not.toMatch(/turn_start\s*:/);
  });
});
