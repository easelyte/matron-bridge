import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-text assertions on index.js (the work-hold-wiring idiom): a session
// whose agent keeps working after its turn ends shows as working in the
// journal: 'running' for a turn the harness started by itself, 'waiting'
// with a background_until lease while background work outlives the turn.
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
    const branch = body.slice(publish, body.indexOf('\n  }', publish));
    expect(branch).toContain("journalSessionState(session, 'running', { harness: true });");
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

  it('the end of a harness turn is silent; a turn the user starts is not', () => {
    const body = fnBody('journalSessionState');
    expect(body).toContain("if (state === 'running') session._harnessTurnRunning = harness;");
    expect(body).toMatch(/else if \(session\._harnessTurnRunning\) \{\n\s*silent = true;\n\s*session\._harnessTurnRunning = false;/);
    expect(body).toContain('sessionStateLatch.offer(session, state, { silent });');
    // Every other caller publishes running without the harness option.
    const harnessCalls = index.match(/journalSessionState\(session, 'running', \{ harness: true \}\)/g) || [];
    expect(harnessCalls).toHaveLength(1);
  });

  it('the latch publishes the lease and the silent marker on the upsert', () => {
    const start = index.indexOf('const sessionStateLatch = createSessionStateLatch({');
    const block = index.slice(start, index.indexOf('});', start));
    expect(block).toContain('...(backgroundUntil ? { backgroundUntil } : {}),');
    expect(block).toContain('...(silent ? { silent: true } : {}),');
  });

  it('the scanner is off without the journal and reads the shared work rule', () => {
    const start = index.indexOf('const backgroundScanner = createBackgroundScanner({');
    const block = index.slice(start, index.indexOf('});', start));
    expect(block).toContain('enabled: () => JOURNAL_ENABLED,');
    expect(block).toContain('readTable: () => readProcessTableAsync(),');
    expect(block).toContain('hasWork: (session, table) => sessionHasBackgroundWork(session, table, handoffIdleSince(session)),');
    expect(block).toContain('setBackground: (session, until) => sessionStateLatch.setBackground(session, until),');
  });

  it('every turn end schedules one settled scan', () => {
    expect(fnBody('dropBackgroundMarkerWhenNoWork')).toContain('backgroundScanner.schedule(session, BACKGROUND_SETTLE_MS);');
  });

  it('the compact-boundary turn end clears the turn before scheduling', () => {
    const end = index.indexOf('            endTurn(session);\n            dropBackgroundMarkerWhenNoWork(session);');
    expect(end).toBeGreaterThan(-1);
  });

  it('the maintenance tick renews leases on its one table, with generations taken before the read', () => {
    const body = fnBody('startBackgroundMarkerMaintenance');
    expect(body).toContain('leases.push([session, backgroundScanner.begin(session)]);');
    expect(body).toMatch(/JOURNAL_ENABLED && backgroundScanEligible\(session\)/);
    expect(body).toContain('if (!background.length && !leases.length) return;');
    expect(body.indexOf('leases.push(')).toBeLessThan(body.indexOf('await readProcessTableAsync()'));
    expect(body).toContain('for (const [session, ticket] of leases) backgroundScanner.apply(session, ticket, table);');
  });

  it('a finished background task re-checks a leased session at once', () => {
    const body = fnBody('handleClaudeEvent');
    const notif = body.indexOf("event.subtype === 'task_notification'");
    expect(notif).toBeGreaterThan(-1);
    const next = body.indexOf("} else if (event.subtype ===", notif + 1);
    expect(body.slice(notif, next)).toContain('if (sessionStateLatch.latched(session)?.background) backgroundScanner.schedule(session);');
  });

  it('a replacement session settles a turn the harness started, silently', async () => {
    const { runInNewContext } = await import('node:vm');
    const names = ['journalSessionState', 'settleHarnessTurnOnReplace'];
    const body = names.map((n) => fnBody(n)).join('\n');
    const offers = [];
    const ctx = { sessionStateLatch: { offer: (session, state, opts) => offers.push([session.id, state, opts.silent]) } };
    const fns = runInNewContext(`${body}\n({ journalSessionState, settleHarnessTurnOnReplace });`, ctx);
    // A turn the harness started is running when the process dies.
    const dead = { id: 'old' };
    fns.journalSessionState(dead, 'running', { harness: true });
    const replacement = { id: 'new' };
    fns.settleHarnessTurnOnReplace(dead, replacement);
    expect(offers).toEqual([['old', 'running', false], ['new', 'waiting', true]]);
    expect(replacement._harnessTurnRunning).toBe(false);
    // A user's turn is left to the crash recovery: nothing published.
    const user = { id: 'user' };
    fns.journalSessionState(user, 'running');
    fns.settleHarnessTurnOnReplace(user, { id: 'user-new' });
    expect(offers).toHaveLength(3);
    // Every replacement site settles it.
    expect(index.match(/settleHarnessTurnOnReplace\((session, restarted|existing, next)\);/g)).toHaveLength(4);
  });

  it('shutdown drops every lease before the sessions are killed and the queue flushed', () => {
    const body = fnBody('gracefulShutdown');
    const drop = body.indexOf('if (sessionStateLatch.latched(session)?.background) sessionStateLatch.setBackground(session, null);');
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(body.indexOf('killSession(session);'));
    expect(drop).toBeLessThan(body.indexOf('await journalPublisher.flush('));
  });
});
