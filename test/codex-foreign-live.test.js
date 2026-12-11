import { describe, it, expect } from 'vitest';
import { runTurn, gateFailures, failingHookFailures, failingGate } from './support/codex-foreign-live-run.js';

// Opt-in: runs the gate against the real `codex` binary and a real model turn.
// The model sandbox hides the Codex login, so run it outside safe-vitest, e.g.
//   MATRON_CODEX_LIVE_TEST=1 node --input-type=module -e "import { runTurn, gateFailures } from './test/support/codex-foreign-live-run.js'; console.log(gateFailures(await runTurn()))"
// It spends a few model calls. Skipped unless MATRON_CODEX_LIVE_TEST=1.
describe.skipIf(process.env.MATRON_CODEX_LIVE_TEST !== '1')('the gate hook against the real Codex', () => {
  it('blocks the shell with a deny and exit 0, and `*` covers MCP tools too', async () => {
    expect(gateFailures(await runTurn())).toEqual([]);
  }, 180_000);

  it('a gate hook that fails blocks the call (onFailure: block)', async () => {
    expect(failingHookFailures(await runTurn({ gate: failingGate() }))).toEqual([]);
  }, 180_000);
});
