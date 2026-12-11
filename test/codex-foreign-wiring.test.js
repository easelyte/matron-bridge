import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// index.js wiring for Codex foreign turns, read as source like the other
// foreign-turn wiring tests. The behaviour is in test/codex-foreign-dispatch.test.js.
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const fnBody = (head) => { const s = index.indexOf(head); return index.slice(s, index.indexOf('\n}\n', s)); };

describe('Codex foreign turns wiring', () => {
  it('is off unless the setting is on', () => {
    expect(index).toMatch(/const CODEX_FOREIGN_TURNS = codexForeignEnabled\(\);/);
    expect(index).toMatch(/codexForeign: \(\) => CODEX_FOREIGN_TURNS/);
  });
  it('every refusal of a Codex session keeps standing while the setting is off', () => {
    expect(fnBody('function injectForeignRoomTurn(')).toMatch(/session\?\.codex && !CODEX_FOREIGN_TURNS/);
    expect(fnBody('function deliverForeignItemTurn(')).toMatch(/session\?\.codex && !CODEX_FOREIGN_TURNS/);
    expect(fnBody('function journalInjectInviteRequest(')).toMatch(/frame\.person && session\.codex && !CODEX_FOREIGN_TURNS/);
  });
  it('a foreign Codex turn is sent as a guest turn, only with the gate armed', () => {
    expect(fnBody('function sendToSession(')).toMatch(/CODEX_FOREIGN_TURNS && foreign && session\.foreignTurn && session\.codex\?\.transport === 'app-server' \? codexGuestFor\(session\) : null/);
  });
  it('the Codex turn end disarms the gate, and a refused gate says why', () => {
    expect(fnBody('function finishCodexTurn(')).toMatch(/if \(CODEX_FOREIGN_TURNS\) foreignSessions\.end\(session\)/);
    expect(index).toMatch(/codex\.on\('guest-refused'/);
    expect(index).toMatch(/foreignGateNotice\(turn\?\.person \|\| 'another person', reason\)/);
  });
  it('the Codex hook asks strictly: no foreign turn on record is a deny', () => {
    expect(index).toMatch(/searchParams\.get\('strict'\) === '1' && !fSession\?\.foreignTurn/);
  });
  it('a Codex session is judged by its own gate, not Claude managed settings', () => {
    expect(fnBody('function foreignGateBlocked(')).toMatch(/if \(session\?\.codex\) return codexForeignStaticBlock/);
  });
});
