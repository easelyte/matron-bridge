import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-text assertions on index.js (same idiom as test/items-wiring.test.js
// — index.js has no unit harness): the journal-resident box status
// (matron-journal #82) only works if this bridge actually reports itself, at
// the three moments that matter, with the same blocks the recent_folders
// reply carries. Each coupling below fails silently if lost — a box that
// never reports simply shows no usage in every client.
describe('box status wiring', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const fn = index.slice(index.indexOf('function publishBoxStatus('), index.indexOf('function publishBoxStatus(') + 3200);

  it('sends a box_status op built from the same capacity thunks as the recent_folders reply', () => {
    expect(fn).toMatch(/if \(!JOURNAL_ENABLED\) return false;/);
    expect(fn).toMatch(/buildActivity\(\{ sessions, persisted: loadPersistedSessions\(\) \}\)/);
    expect(fn).toMatch(/buildLimits\(usageLimitsCache, codexLimits\.cache\)/);
    expect(fn).toMatch(/buildDisk\(\{ path: DEFAULT_WORKDIR \}\)/);
    expect(fn).toMatch(/getAccountIdentity\(\)/);
    expect(fn).toMatch(/journalPublisher\.sendRoomOp\(\{\n\s*op: 'box_status',/);
    // Blocks are omitted, never sent null: the journal rejects a report with
    // no valid block, and a null block would be "malformed", not "absent".
    expect(fn).toMatch(/\.\.\.\(logins \? \{ logins \} : \{\}\)/);
    expect(fn).toMatch(/\.\.\.\(activity \? \{ activity \} : \{\}\)/);
    expect(fn).toMatch(/\.\.\.\(accountEmail \? \{ account: \{ email: accountEmail,/);
    expect(fn).toMatch(/if \(!activity && !limits && !disk && !accountEmail && !vitals && !defaults && !logins\) return false;/);
    // Host CPU/RAM ride the same report (omitted until both readings exist).
    expect(fn).toMatch(/vitals = boxVitals\(\)/);
    expect(fn).toMatch(/\.\.\.\(vitals \? \{ vitals \} : \{\}\)/);
    // This box's effective defaults for new sessions (agent_boxes, the
    // spawn consent card), from the same resolvers a start uses.
    expect(fn).toMatch(/const \{ agent, source \} = defaultAgentInfo\(\);/);
    expect(fn).toMatch(/\.\.\.\(defaults \? \{ defaults \} : \{\}\)/);
  });

  it('reports on every hello_ok, after a successful usage-limits refresh, and first thing at shutdown', () => {
    const reconnect = index.slice(index.indexOf('function handleJournalReconnect()'), index.indexOf('function publishBoxStatus('));
    expect(reconnect).toMatch(/journalOnReconnect\(\);\n[\s\S]*?publishBoxStatus\('reconnect'\);/);
    const refresh = index.slice(index.indexOf('function refreshUsageLimits('), index.indexOf('function refreshUsageLimits(') + 4000);
    expect(refresh).toMatch(/if \(parsed\.ok\) \{\n\s*usageLimitsCache\.lines = mergeUsageReading\(usageLimitsCache, parsed\.lines, startedAt\);[\s\S]*?publishBoxStatus\('limits refresh'\);/);
    const shutdownStart = index.indexOf('async function gracefulShutdown(');
    const shutdown = index.slice(shutdownStart, index.indexOf('\n}\n', shutdownStart) + 2);
    // Before the sessions are killed, so `activity` still describes what ran.
    expect(shutdown).toMatch(/publishBoxStatus\('shutdown'\);\n\s*stopCpuSampler\(\);\n\s*for \(const \[, session\] of sessions\) \{\n\s*killSession\(session\);/);
    // ...and the publisher flush that waits for the room-op write to be
    // confirmed (lib/journal-publisher.js sendRoomOp/flush) still runs after
    // it, before process.exit — otherwise the report races the exit.
    expect(shutdown).toMatch(/publishBoxStatus\('shutdown'\);[\s\S]*?await journalPublisher\.flush\(\{ timeoutMs: FLUSH_TIMEOUT_MS \}\);[\s\S]*?process\.exit\(exitCode\);/);
  });

  it('feeds Codex lines from the account reader, only where Codex runs, on the Claude throttle', () => {
    const block = index.slice(index.indexOf('const codexLimits = createCodexLimitsRefresher('), index.indexOf('const codexLimits = createCodexLimitsRefresher(') + 700);
    expect(block).toMatch(/read: \(\{ force \} = \{\}\) => codexAccountReader\.read\(DEFAULT_WORKDIR, \{ force \}\)/);
    expect(block).toMatch(/available: \(\) => detectCodexBinary\(\)/);
    expect(block).toMatch(/refreshMs: LIMITS_REFRESH_MS/);
    expect(block).toMatch(/onFresh: \(\) => publishBoxStatus\('codex limits refresh'\)/);
    // Claude cache: throttle on attemptedAt, as_of (fetchedAt) only on success.
    const claudeRefresh = index.slice(index.indexOf('function refreshUsageLimits('), index.indexOf('function refreshUsageLimits(') + 4000);
    expect(claudeRefresh).toMatch(/Date\.now\(\) - usageLimitsCache\.attemptedAt < LIMITS_REFRESH_MS/);
    expect(claudeRefresh).toMatch(/if \(parsed\.ok\) \{\n\s*usageLimitsCache\.lines = mergeUsageReading\(usageLimitsCache, parsed\.lines, startedAt\);\n\s*usageLimitsCache\.fetchedAt = usageLimitsCache\.attemptedAt;/);
    expect(claudeRefresh.match(/usageLimitsCache\.fetchedAt =/g)).toHaveLength(1);
    const refresh = index.slice(index.indexOf('function refreshUsageLimits('), index.indexOf('function refreshUsageLimits(') + 600);
    expect(refresh).toMatch(/if \(!JOURNAL_ENABLED\) return null;[\s\S]*?refreshCodexLimits\(\);/);
    expect(refresh).toMatch(/refreshCodexLimits\(\);\n\s*if \(!claudeSpawnable\(\)\) return null;/);
    // The recent_folders reply carries the same merged limits as box_status.
    expect(index).toMatch(/getLimits: \(\) => \{ heartbeatClaudeLimits\(\); return buildLimits\(usageLimitsCache, codexLimits\.cache\); \}/);
  });

  it('re-publishes on an unref\'d 5-minute heartbeat on every box, refreshing Codex where it runs and Claude on its schedule', () => {
    expect(index).toMatch(/_boxStatusRepublishHandle = setInterval\(\(\) => \{\n\s*if \(codexSpawnable\(\)\) refreshCodexLimits\(\);\n\s*heartbeatClaudeLimits\(\);\n\s*integrationSettings\.retry\(\);\n\s*publishBoxStatus\('heartbeat'\);\n\s*publishIntegrationsReport\(\);\n\s*codexIntegrations\.refresh\(\);\n\s*\}, BOX_STATUS_REPUBLISH_MS\);\n\s*if \(typeof _boxStatusRepublishHandle\.unref === 'function'\) _boxStatusRepublishHandle\.unref\(\);/);
    // Session start/stop stamp lastLiveSessionAt too, so a session shorter than a tick still counts.
    expect(index).toMatch(/class SessionMap extends Map \{[\s\S]*?set\(key, value\) \{ lastLiveSessionAt = Date\.now\(\);[\s\S]*?delete\(key\) \{ if \(this\.has\(key\)\) lastLiveSessionAt = Date\.now\(\);/);
    expect(index).toMatch(/const sessions = new SessionMap\(\);/);
    expect(index).toMatch(/read: \(\{ force \} = \{\}\) => codexAccountReader\.read\(DEFAULT_WORKDIR, \{ force \}\),/);
    const hb = index.slice(index.indexOf('function heartbeatClaudeLimits('), index.indexOf('function heartbeatClaudeLimits(') + 700);
    expect(hb).toMatch(/if \(!JOURNAL_ENABLED \|\| !claudeSpawnable\(\)\) return null;/);
    expect(hb).toMatch(/syncClaudeIdentity\(\);/);
    expect(hb).toMatch(/if \(live > 0\) lastLiveSessionAt = now;/);
    expect(hb).toMatch(/claudeLimitsHeartbeatDue\(\{\n?\s*cache: usageLimitsCache, now, liveSessions: live, lastActiveAt: lastLiveSessionAt, refreshMs: LIMITS_REFRESH_MS,/);
    expect(hb).toMatch(/return refreshUsageLimits\(DEFAULT_WORKDIR, \{ force: true \}\);/);
    const shutdownStart = index.indexOf('async function gracefulShutdown(');
    const shutdown = index.slice(shutdownStart, index.indexOf('\n}\n', shutdownStart) + 2);
    expect(shutdown).toMatch(/clearInterval\(_boxStatusRepublishHandle\)/);
  });

  it('re-reads stale limits (bounded) before the shutdown report, except on a restart', () => {
    const shutdownStart = index.indexOf('async function gracefulShutdown(');
    const shutdown = index.slice(shutdownStart, index.indexOf('\n}\n', shutdownStart) + 2);
    expect(shutdown).toMatch(/await refreshLimitsBeforeShutdown\(signal\);\n\s*publishBoxStatus\('shutdown'\);/);
    const fnStart = index.indexOf('async function refreshLimitsBeforeShutdown(');
    const fn = index.slice(fnStart, index.indexOf('\n}\n', fnStart) + 2);
    // The signal decides the wait: 0 on a restart (box-status.test.js).
    // ...so the restart paths must keep passing the names it knows.
    expect(index).toContain("void gracefulShutdown('http');");
    expect(index).toContain("void gracefulShutdown('code-update', { exitCode: CODE_UPDATE_EXIT_CODE });");
    expect(fn).toMatch(/const waitMs = shutdownLimitsWaitMs\(process\.env, signal\);\n\s*if \(waitMs <= 0\) return;/);
    expect(fn).toMatch(/now - usageLimitsCache\.okAt >= LIMITS_REFRESH_MS/);
    expect(fn).toMatch(/refreshUsageLimits\(DEFAULT_WORKDIR, \{ force: true \}\)/);
    expect(fn).toMatch(/codexLimits\.refresh\(\{ force: true \}\)/);
    expect(fn).toMatch(/Promise\.race\(\[Promise\.all\(pending\), deadline\]\)/);
    // A read still running when the wait runs out is killed, not orphaned.
    expect(fn).toMatch(/if \(timedOut\) killUsageFetches\(\);/);
    const killStart = index.indexOf('function killUsageFetches(');
    expect(index.slice(killStart, index.indexOf('\n}\n', killStart))).toMatch(/for \(const proc of usageFetchProcs\)[\s\S]*?killProcessTree\(proc\.pid, 'SIGKILL'/);
    const fetchStart = index.indexOf('function fetchUsageLimitsText(');
    const fetchFn = index.slice(fetchStart, index.indexOf('\n}\n', fetchStart));
    expect(fetchFn).toMatch(/usageFetchProcs\.add\(proc\);/);
    expect(fetchFn).toMatch(/usageFetchProcs\.delete\(proc\);/);
  });

  it('ties the Claude reading to the login it was read under', () => {
    const refresh = index.slice(index.indexOf('function refreshUsageLimits('), index.indexOf('function refreshUsageLimits(') + 4000);
    // A re-login clears the cache before the throttle is consulted...
    expect(refresh).toMatch(/syncClaudeIdentity\(\);\n\s*if \(!force && Date\.now\(\) - usageLimitsCache\.attemptedAt < LIMITS_REFRESH_MS\) return null;/);
    // ...a read that straddles one is dropped, and a kept one is stamped.
    expect(refresh).toMatch(/const identityBefore = accountKey\(getAccountIdentity\(\{ fresh: true \}\)\);/);
    expect(refresh).toMatch(/if \(parsed\.ok && identityAfter !== identityBefore\) \{/);
    expect(refresh).toMatch(/usageLimitsCache\.identityKey = identityAfter;/);
    // The report names the login (with its org) and the Codex login its lines came from.
    // A re-login drops the old lines before this report reads them.
    expect(fn).toMatch(/syncClaudeIdentity\(\);\n\s*const identity = getAccountIdentity\(\);[\s\S]*?try \{ limits = buildLimits/);
    expect(fn).toMatch(/account: \{ email: accountEmail, \.\.\.\(accountOrg \? \{ org_id: accountOrg \} : \{\}\) \}/);
    expect(fn).toMatch(/\.\.\.\(codexAccount \? \{ codex_account: codexAccount \} : \{\}\)/);
    expect(fn).toMatch(/const codexAccount = limits\?\.codex && codexLimits\.cache\.account/);
  });

  it('follows the CPU sampler with a vitals-only box_status, sent only when due', () => {
    const vitalsFn = index.slice(index.indexOf('function publishBoxVitals('), index.indexOf('function publishBoxVitals(') + 900);
    expect(vitalsFn).toMatch(/if \(!JOURNAL_ENABLED\) return false;/);
    expect(vitalsFn).toMatch(/boxVitalsDue\(lastBoxVitalsSent, vitals, now,/);
    expect(vitalsFn).toMatch(/sendRoomOp\(\{ op: 'box_status', vitals \}\)/);
    // Remembered only once the frame went out, so a dropped one is retried.
    expect(vitalsFn).toMatch(/if \(sent\) lastBoxVitalsSent = /);
    expect(index).toMatch(/startCpuSampler\(HOST_VITALS_SAMPLE_MS, publishBoxVitals\)/);
    expect(index).toMatch(/HOST_VITALS_DELTA_PCT \|\| '8'/);
    expect(index).toMatch(/HOST_VITALS_HEARTBEAT_MS \|\| '45000'/);
  });
});
