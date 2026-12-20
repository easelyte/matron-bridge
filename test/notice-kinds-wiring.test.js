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

  it('keeps both crash-restart notices untagged (print mode and interactive mode)', () => {
    const sites = index.match(/if \(restarted\.sendCallback\) \{\s*\n\s*restarted\.sendCallback\(\s*`\[Session crashed[\s\S]*?\);/g);
    expect(sites).toHaveLength(2);
    for (const site of sites) {
      expect(site).not.toMatch(/sendKindNotice|noticeMeta/);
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
    expect(index).toContain('journalPublishNotice(convoId, formatRoomDeliveryFailedNotice(strandedRoomMessages));');
    expect(index).not.toContain('delivery_failed');
    expect(index).not.toContain('crash_' + 'restart');
  });

  it('adds no turn-start marker: no turn_start key is published', () => {
    expect(index).not.toMatch(/turn_start\s*:/);
  });
});
