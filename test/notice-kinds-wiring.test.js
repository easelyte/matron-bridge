import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-text assertions on index.js (the idiom of the other *-wiring tests:
// index.js has no unit harness). Routine events get a payload.notice kind
// at their emit sites.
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

  it('marks both crash-restart notices as failures', () => {
    const sites = index.match(/const text = `\[Session crashed[^\n]*\n\s*restarted\.sendCallback\(text, noticeOptions\('error', text, \{ failed: true \}\)\);/g);
    expect(sites).toHaveLength(2);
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

  it('marks the Codex active-writer error and other turn failures', () => {
    expect(index).toMatch(/active writer\\b\/\.test\(String\(error\)\) && sendKindNotice\(session, 'error', message, noticeMeta\('error', claudePublish\.text\(message\), \{ failed: true \}\)\)/);
    expect(index).toMatch(/if \(!taggedWriterNotice && session\.sendCallback\) session\.sendCallback\(message, noticeOptions\('error', message, \{ failed: true \}\)\);/);
  });

  it('tags queue receipts, merged sends and delivery outcomes with their counts', () => {
    const queued = index.match(/noticeMeta\('queue', ROOM_MESSAGE_QUEUED_NOTICE, \{ queueEvent: 'queued', queueCount: 1 \}\)/g);
    expect(queued).toHaveLength(2);
    expect(index).toMatch(/session\.sendCallback\(notice\.plain, noticeOptions\('queue', notice\.plain, \{ queueEvent: 'sending', queueCount: queued\.length \}\)\)/);
    expect(index).toMatch(/noticeMeta\('queue', flushLine, \{ queueEvent: 'delivered', queueCount: sent \}\)/);
    expect(index).toMatch(/journalPublishFailure\(journalConvoIdFor\(session\), flushLine, 'queue', \{ queueCount: sent \}\)/);
    expect(index).toContain('journalPublishFailure(convoId, formatRoomDeliveryFailedNotice(strandedRoomMessages));');
  });

  it('adds no turn-start marker: no turn_start key is published', () => {
    expect(index).not.toMatch(/turn_start\s*:/);
  });
});
