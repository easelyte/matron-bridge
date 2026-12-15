import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// index.js boots the bridge, so its wiring is pinned by source: every place
// that reads a bypassMode back from the sessions file goes through the
// rule that a saved value may only lower permissions.
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

describe('persisted bypassMode wiring', () => {
  it('createSession resolves the persisted value through resolveBypassMode and says when it was ignored', () => {
    expect(index).toMatch(/resolveBypassMode\(options\.bypass, persistedForRoom\?\.bypassMode, DEFAULT_BYPASS_MODE\)/);
    expect(index).toMatch(/trustedPersistedBypass\(persistedForRoom\?\.bypassMode, DEFAULT_BYPASS_MODE\)\.raised/);
    expect(index).toMatch(/else if \(persistedBypassIgnored\) postBypassDowngradeWarning\(roomId, PERSISTED_BYPASS_IGNORED_WARNING\)/);
  });

  it('/resume passes the persisted value on only through trustedPersistedBypass', () => {
    expect(index).toMatch(/bypass: resumeBypass != null \? resumeBypass\s*: trustedPersistedBypass\(resumePersisted\?\.bypassMode, DEFAULT_BYPASS_MODE\)\.bypass/);
    expect(index).not.toMatch(/resumePersisted\??\.bypassMode : undefined/);
  });

  it('no other site reads bypassMode from a persisted entry', () => {
    const reads = [...index.matchAll(/(\w+)\??\.bypassMode/g)].map((m) => m[1]);
    // live sessions (session, existing, live) and the two vetted persisted reads.
    for (const owner of reads) expect(['session', 'existing', 'live', 'derived', 'persistedForRoom', 'resumePersisted']).toContain(owner);
  });
});
