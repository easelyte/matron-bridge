import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-text assertions on index.js (the idiom of the other *-wiring tests:
// index.js has no unit harness). Routine events get a payload.notice kind
// at their emit sites; warnings stay untagged so the web app keeps them prominent.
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

  it('tags both crash-restart notices as recovered errors without changing notifications', () => {
    const sites = index.match(/if \(restarted\.sendCallback\) \{\s*announceCrashRestart\(restarted, exitCode\);/g);
    expect(sites).toHaveLength(2);
    expect(index).toMatch(/function announceCrashRestart\(session, exitCode\) \{[\s\S]*?plain\('sessionCrashRestart', \{ exitCode, attempt: session\.restartCount \}\)/);
    expect(index).toContain("const summary = plain('sessionCrashRestart') ?? '[Session crashed]';");
    expect(index).toContain("session.sendCallback(text, noticeOptions('error', text, { summary, icon: '⚠️', failed: true, recovered: true }));");
    expect(index).toMatch(/function noticeOptions\([^)]+\) \{[^}]*silenceKind: null/);
  });

  it('tags the idle, room message, and invite wakes with their cause', () => {
    expect(index).toContain("const JOURNAL_RESUME_NOTICE = plain('resumeIdle')");
    expect(index).toContain("journalResumeRoom(room.sessionRoomId, ROOM_WAKE_NOTICE, { resumeCause: 'room' })");
    expect(index).toContain("journalResumeRoom(wake.id, INVITE_WAKE_NOTICE, { resumeCause: 'invite' })");
    expect(index).toContain("journalResumeConvo(wake.id, INVITE_WAKE_NOTICE, { resumeCause: 'invite' })");
    expect(index).toMatch(/const summary = splitLeadingIcon\(claudePublish\.text\(noticeText\)\)\.rest;[\s\S]*?noticeOptions\('resume', noticeText, \{\s*summary, resumeEvent: 'resuming', resumeCause: noticeText === JOURNAL_RESUME_NOTICE \? 'message' : resumeCause,/);
    expect(index).toContain('journalPublishNotice(noticeConvoId, noticeText, notice, options);');
  });

  it('tags Claude compaction starts and completions through their callbacks', () => {
    expect(index).toMatch(/const text = plain\('compactStart'\)[^\n]+\n\s*target\.sendCallback\(text, noticeOptions\('compact', text, \{\s*compactEvent: 'compacting', summary: splitLeadingIcon\(text\)\.rest,/);
    expect(index).toMatch(/const text = plain\('compactDone'\)[^\n]+\n\s*session\.sendCallback\(text, noticeOptions\('compact', text, \{\s*compactEvent: 'compacted', summary: splitLeadingIcon\(text\)\.rest,/);
  });

  it('tags Codex compaction starts at the journal notice callback', () => {
    const app = readFileSync(new URL('../lib/codex-app-wiring.js', import.meta.url), 'utf8');
    expect(app).toMatch(/plain\('compactStart'\)[^\n]+\n\s*notice\(session, message, \{ compactEvent: 'compacting', summary: splitLeadingIcon\(message\)\.rest \}\);/);
    expect(index).toMatch(/notice: \(s, message, compactOptions\) => \{[\s\S]*?noticeOptions\('compact', message, compactOptions\);\s*return journalPublishNotice\(journalConvoIdFor\(s\), message, notice, options\);/);
  });

  it('tags the saved-note restart announcement through the shared resume path', () => {
    expect(index).toMatch(/plain\('restartNoteResumed'\)[^\n]+\n\s*target = journalResumeConvo\(note\.convoId, text, \{ restartEvent: 'resumed' \}\);/);
    expect(index).toContain("noticeOptions('restart', noticeText, { summary, restartEvent })");
    expect(index).toContain('journalPublishNotice(noticeConvoId, noticeText, notice, options);');
  });

  it('publishes the three restart cards as prompts with no notice', () => {
    expect(index).toMatch(/journalPublishCardForConvo\(convoId, \{\s*question: plain\('restartNoteCard'\)[^\n]+\n\s*options: [^\n]+\n\s*\}\)/);
    expect(index).toMatch(/plain\(rec\.foreignPerson \? 'restartCardForeign' : rec\.kind === 'background' \? 'restartCardBackground' : 'restartCardTurn'[\s\S]*?journalPublishCardForConvo\(rec\.convoId, \{\s*question,\s*options: [^\n]+\n\s*\}\)/);
    expect(index).toContain('journalPublisher.publishPrompt(convoId, { question, options, mode });');
  });

  it('keeps both session-ended callbacks untagged', () => {
    expect(index.match(/session\.sendCallback\(plain\('sessionEnded', \{ exitCode \}\) \?\? `\[Session ended \(exit \S+\)\]`\);/g)).toHaveLength(2);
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

  it('tags the Codex active-writer error and leaves other turn errors untagged', () => {
    const re = index.match(/(\/\\bthread \\S\+ already has an active writer\\b\/)\.test\(String\(error\)\)/);
    expect(re).not.toBeNull();
    const writer = new RegExp(re[1].slice(1, -1));
    expect(writer.test('thread 0199-abcd already has an active writer')).toBe(true);
    expect(writer.test('Codex turn interrupted.')).toBe(false);
    expect(writer.test('the thread already has an active writer in the pool')).toBe(false);
    expect(index).toMatch(/active writer\\b\/\.test\(String\(error\)\) && sendKindNotice\(session, 'error', message, noticeMeta\('error', claudePublish\.text\(message\), \{ failed: true \}\)\)/);
    expect(index).toMatch(/if \(!taggedWriterNotice && session\.sendCallback\) session\.sendCallback\(message\);/);
  });

  it('keeps delivery failures untagged: dropped queued messages, a failed room flush, stranded room messages, a lost timer', () => {
    // The web app collapses payload.notice rows, so these stay untagged to
    // keep their full-width warning.
    expect(index).toContain("journalPublishNotice(journalConvoIdFor(session), flushLine, flushed ? noticeMeta('queue', flushLine, { queueEvent: 'delivered', queueCount: sent }) : null);");
    expect(index).toContain('journalPublishNotice(convoId, formatRoomDeliveryFailedNotice(strandedRoomMessages + droppedRefusals, strandedRefusals + droppedRefusals));');
    expect(index).not.toContain('delivery_failed');
    expect(index).not.toContain('crash_' + 'restart');
  });

  it('adds no turn-start marker: no turn_start key is published', () => {
    expect(index).not.toMatch(/turn_start\s*:/);
  });
});
