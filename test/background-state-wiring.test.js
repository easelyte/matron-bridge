import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-text assertions on index.js (the work-hold-wiring idiom): a session
// whose agent keeps working after its turn ends shows as working in the
// journal — 'running' for a turn the harness started by itself, 'waiting'
// with background:true while background work outlives the turn.
describe('background work reaches the journal', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

  function fnBody(name) {
    const start = index.indexOf(`function ${name}(`);
    expect(start, `function ${name} is missing from index.js`).toBeGreaterThan(-1);
    const next = index.indexOf('\nfunction ', start + 1);
    return index.slice(start, next === -1 ? undefined : next);
  }

  it('a turn the harness started publishes running once it produces output', () => {
    const body = fnBody('handleClaudeEvent');
    const begin = body.indexOf("beginTurn(session, [plainCause('other')]);");
    const publish = body.indexOf("if (harnessTurnOutput(session, event) && sessionStateLatch.latched(session)?.state !== 'running') {");
    expect(begin).toBeGreaterThan(-1);
    expect(publish).toBeGreaterThan(begin);
    const branch = body.slice(publish, body.indexOf('}', publish));
    expect(branch).toContain("journalSessionState(session, 'running');");
    expect(branch).toContain("journalActivity(session, 'thinking');");
    // After the sidechain guard, so a subagent's own output never counts as
    // the parent's turn.
    expect(body.indexOf('if (isSidechainEvent(event)) return;')).toBeLessThan(publish);
  });

  it('only print-mode, non-busy output inside a turn counts as a harness turn', () => {
    const body = fnBody('harnessTurnOutput');
    expect(body).toMatch(/!session\.iv && session\.agent !== AGENT_CODEX && !session\.busy && !!session\.currentTurn/);
    expect(body).toMatch(/event\.type === 'assistant' \|\| event\.type === 'stream_event'/);
  });

  it('the latch publishes background:true on the upsert', () => {
    expect(index).toContain("publish: (session, state, options, background) => journalUpsertConvo(session, background ? { sessionState: state, background: true } : { sessionState: state }, options),");
  });

  it('every turn end checks for background work after a settle delay', () => {
    expect(fnBody('dropBackgroundMarkerWhenNoWork')).toContain('checkJournalBackgroundSoon(session);');
    const soon = fnBody('checkJournalBackgroundSoon');
    expect(soon).toMatch(/setTimeout\(/);
    expect(soon).toContain('JOURNAL_BACKGROUND_SETTLE_MS');
    expect(soon).toContain('journalBackgroundState(session, sessionHasBackgroundWork(session, table));');
    expect(soon).toMatch(/unref/);
  });

  it('background is never set while a turn runs or for a dead session', () => {
    const body = fnBody('journalBackgroundState');
    expect(body).toMatch(/if \(!session\?\.alive \|\| session\.busy \|\| session\._autoStopped\) return;/);
    expect(body).toContain('sessionStateLatch.setBackground(session, hasWork);');
  });

  it('the maintenance tick re-checks flagged sessions, even with no marker', () => {
    const body = fnBody('startBackgroundMarkerMaintenance');
    expect(body).toContain('if (sessionStateLatch.latched(session)?.background) flagged.push(session);');
    expect(body).toContain('if (!ids.length && !flagged.length) return;');
    expect(body).toContain('journalBackgroundState(session, sessionHasBackgroundWork(session, table, handoffIdleSince(session)));');
  });

  it('a finished background task re-checks at once', () => {
    const body = fnBody('handleClaudeEvent');
    const notif = body.indexOf("event.subtype === 'task_notification'");
    expect(notif).toBeGreaterThan(-1);
    const next = body.indexOf("} else if (event.subtype ===", notif + 1);
    expect(body.slice(notif, next)).toContain('refreshJournalBackground(session);');
  });
});
