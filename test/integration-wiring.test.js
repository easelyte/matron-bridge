import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// index.js can't be imported in-process (see start-model-flag-wiring.test.js),
// so the integration wiring is pinned by source inspection. The behaviour is
// tested in integration-*.test.js.
const indexSource = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf-8');

function block(startMarker, endMarker) {
  const start = indexSource.indexOf(startMarker);
  const end = indexSource.indexOf(endMarker, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return indexSource.slice(start, end);
}

describe('integration wiring in index.js', () => {
  it('no bridge tap shortcut acts on an item carrying integration text', () => {
    const onItem = block('function journalOnItem(', 'itemTurnRouter(session, item,');
    expect(onItem).toContain('const integrationText = !!markerIntegrationSource(item?.payload);');
    for (const guard of [
      '!integrationText && planItems.consumedReply(item?.payload)',
      '!integrationText && foreignSessions.onItemReply(session, item?.payload)',
      '!integrationText && worktreeSetup.isCardReply(item?.payload)',
      '!integrationText && hasPendingPlan && planItems.isBuildReply(session, item?.payload)',
    ]) expect(onItem).toContain(guard);
    // The flag is set before the first shortcut.
    expect(onItem.indexOf('const integrationText')).toBeLessThan(onItem.indexOf('planItems.consumedReply('));
  });

  it('the hello declares integration_framing', () => {
    const hello = block('helloExtras: () =>', '\n');
    expect(hello).toMatch(/features: \[INTEGRATION_FEATURE(?:,|\])/);
  });
});
