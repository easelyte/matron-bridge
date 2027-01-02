import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import os from 'os';
import { join, basename } from 'path';
import { fileURLToPath } from 'url';
import { effectiveExtras } from '../lib/mcp-config.js';
import { isConnectorPick } from '../lib/claudeai-connectors.js';
import {
  sessionContextWindow,
  contextWindowFor,
  sameModelFamily,
  subagentContextWindow,
  contextTokensFromUsage,
  contextTokensFromAssistantEvent,
  postCompactContextTokens,
  compactTriggerFrom,
  contextGaugeText,
  buildSessionStatus,
  emailFromClaudeConfig,
  claudeIdentityFromConfig,
  statusRepaintDue,
  STATUS_REPAINT_MS,
  hostVitals,
  sampleCpuOnce,
  cpuPercent,
  cpuSampledAtMs,
  ramPercent,
  startCpuSampler,
  boxVitals,
  boxVitalsDue,
  stopCpuSampler,
  parseVmStat,
  loadReading,
  memoryReading,
  coreCount,
  MAC_MEMORY_FRESH_MS,
} from '../lib/session-status.js';

describe('sameModelFamily', () => {
  it('matches by family word, ignoring version and [1m]', () => {
    expect(sameModelFamily('claude-opus-5-5', 'claude-opus-5-5[1m]')).toBe(true);
    expect(sameModelFamily('claude-opus-4-8', 'opus[1m]')).toBe(true);
    expect(sameModelFamily('claude-haiku-4-5', 'claude-opus-5-5[1m]')).toBe(false);
  });
  it('does not match two different explicit revisions of a family', () => {
    expect(sameModelFamily('claude-opus-4-1', 'claude-opus-5-5[1m]')).toBe(false);
    expect(subagentContextWindow({ childModel: 'claude-opus-4-1', parentModel: 'claude-opus-5-5', parentWindow: 1_000_000, contextTokens: 150_000 })).toBe(200_000);
  });
  it('falls back to normalized id equality when no family word is present', () => {
    expect(sameModelFamily('foo-model-20250101', 'foo-model[1m]')).toBe(true);
    expect(sameModelFamily('foo-model', 'bar-model')).toBe(false);
    expect(sameModelFamily(null, 'claude-opus-5-5')).toBe(false);
  });
});

describe('subagentContextWindow', () => {
  it('a same-model child inherits the parent session\'s settled 1M window', () => {
    // The parent's transcript id is bare too: its 1M comes from its alias.
    const parentWindow = sessionContextWindow({ model: 'claude-opus-5-5', alias: 'opus[1m]' });
    expect(subagentContextWindow({ childModel: 'claude-opus-5-5', parentModel: 'claude-opus-5-5', parentWindow, contextTokens: 10 })).toBe(1_000_000);
    expect(subagentContextWindow({ childModel: 'claude-opus-5-5', parentModel: 'opus[1m]', parentWindow, contextTokens: 10 })).toBe(1_000_000);
  });
  it('keeps a different-family child at its own window', () => {
    expect(subagentContextWindow({ childModel: 'claude-haiku-4-5', parentModel: 'claude-opus-5-5', parentWindow: 1_000_000, contextTokens: 50_000 })).toBe(200_000);
  });
  it('stays 200k when the parent\'s window is 200k', () => {
    expect(subagentContextWindow({ childModel: 'claude-opus-4-6', parentModel: 'claude-opus-4-6', parentWindow: 200_000, contextTokens: 100_000 })).toBe(200_000);
  });
  it('reads the child\'s own id and gauge like any session: [1m], a 1M family, or a footprint above 200k', () => {
    expect(subagentContextWindow({ childModel: 'claude-opus-4-6', contextTokens: 250_000 })).toBe(1_000_000);
    expect(subagentContextWindow({ childModel: 'claude-fable-5', parentModel: 'claude-opus-5-5', parentWindow: 200_000 })).toBe(1_000_000);
    expect(subagentContextWindow({ childModel: 'claude-opus-4-6', parentModel: 'claude-opus-4-6' })).toBe(200_000);
  });
});

describe('contextWindowFor', () => {
  // Claude Code's own model table (bundle 2.1.280, context.native_1m): Opus
  // 4.7 and later, Sonnet 5, Fable and Mythos have a 1M window; Opus 4.0–4.6,
  // Sonnet 4.x and Haiku 4.5 have 200k unless started with the [1m] marker.
  it('gives natively-1M models their full window from the bare transcript id', () => {
    expect(contextWindowFor('claude-opus-5-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-opus-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-opus-4-8')).toBe(1_000_000);
    expect(contextWindowFor('claude-opus-4-7')).toBe(1_000_000);
    expect(contextWindowFor('claude-sonnet-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-fable-5-1')).toBe(1_000_000);
    expect(contextWindowFor('claude-fable-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-mythos-5')).toBe(1_000_000);
  });

  it('keeps the 200k models at 200k, [1m] marker aside', () => {
    expect(contextWindowFor('claude-opus-4-6')).toBe(200_000);
    expect(contextWindowFor('claude-opus-4-1-20250805')).toBe(200_000);
    expect(contextWindowFor('claude-opus-4-20250514')).toBe(200_000);
    expect(contextWindowFor('claude-sonnet-4-6')).toBe(200_000);
    expect(contextWindowFor('claude-sonnet-4-5[1m]')).toBe(1_000_000);
    expect(contextWindowFor('claude-haiku-4-5-20251001')).toBe(200_000);
    expect(contextWindowFor('claude-3-5-sonnet-20241022')).toBe(200_000);
    expect(contextWindowFor('<synthetic>')).toBe(200_000);
  });

  it('reads provider spellings of the same ids', () => {
    expect(contextWindowFor('us.anthropic.claude-opus-5-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-opus-4-6@20260101')).toBe(200_000);
  });

  it('handles a missing model', () => {
    expect(contextWindowFor(null)).toBe(200_000);
    expect(contextWindowFor(undefined)).toBe(200_000);
  });
});

describe('sessionContextWindow', () => {
  it('a [1m] alias is 1M whatever the id says', () => {
    expect(sessionContextWindow({ model: 'claude-sonnet-4-6', alias: 'sonnet[1m]' })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'opus[1m]' })).toBe(1_000_000);
  });
  it('the plain `opus` alias is NOT 200k: Claude Code resolves it to Opus 5.5, a native-1M model (308k/200k on the roster, 3 Oct 2026)', () => {
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'opus', contextTokens: 120_000 })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'opus', contextTokens: 308_000 })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'default', contextTokens: 120_000 })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-opus-5-5' })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-fable-5-1', alias: 'fable' })).toBe(1_000_000);
  });
  it('the id settles the window for the 200k models, whatever the alias', () => {
    expect(sessionContextWindow({ model: 'claude-opus-4-6', alias: 'opus' })).toBe(200_000);
    expect(sessionContextWindow({ model: 'claude-sonnet-4-6', alias: 'sonnet' })).toBe(200_000);
    expect(sessionContextWindow({ model: 'claude-haiku-4-5', alias: 'haiku' })).toBe(200_000);
  });
  it('before the first transcript id, a family alias stands in for the model it resolves to', () => {
    expect(sessionContextWindow({ alias: 'opus' })).toBe(1_000_000);
    expect(sessionContextWindow({ alias: 'fable' })).toBe(1_000_000);
    expect(sessionContextWindow({ alias: 'sonnet' })).toBe(1_000_000);
    expect(sessionContextWindow({ alias: 'haiku' })).toBe(200_000);
  });
  it('`opusplan` is a mixed alias (Opus in plan mode, Sonnet otherwise): the id decides, and it rests on Sonnet before any id', () => {
    expect(sessionContextWindow({ model: 'claude-sonnet-4-6', alias: 'opusplan', contextTokens: 50_000 })).toBe(200_000);
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'opusplan', contextTokens: 50_000 })).toBe(1_000_000);
    expect(sessionContextWindow({ alias: 'opusplan' })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-sonnet-4-6', alias: 'opusplan[1m]' })).toBe(1_000_000);
  });
  it('a switch to another family makes the previous id stale: the alias decides until the new id arrives', () => {
    // opus -> haiku: the alias is haiku, the last assistant record still says
    // claude-opus-5-5 and the gauge still belongs to the old window.
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'haiku', contextTokens: 291_000 })).toBe(200_000);
    // opus -> sonnet: `sonnet` is 1M too, so the gauge does not jump to 100%.
    expect(sessionContextWindow({ model: 'claude-opus-5-5', alias: 'sonnet', contextTokens: 291_000 })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-sonnet-4-6', alias: 'opus', contextTokens: 50_000 })).toBe(1_000_000);
  });
  it('treats a gauge above 200k as proof of a 1M window when nothing else names one', () => {
    expect(sessionContextWindow({ model: 'claude-opus-4-6', contextTokens: 291_000 })).toBe(1_000_000);
    expect(sessionContextWindow({ model: 'claude-opus-4-6', contextTokens: 200_000 })).toBe(200_000);
    expect(sessionContextWindow({ model: 'claude-opus-4-6', contextTokens: NaN })).toBe(200_000);
    expect(sessionContextWindow({})).toBe(200_000);
  });
});

describe('contextTokensFromUsage', () => {
  it('sums input + cache read + cache creation (the context footprint of the last request)', () => {
    expect(contextTokensFromUsage({
      input_tokens: 12,
      cache_read_input_tokens: 250_000,
      cache_creation_input_tokens: 3_400,
      output_tokens: 999, // excluded: output is not part of the next request's context
    })).toBe(253_412);
  });

  it('treats missing fields as zero', () => {
    expect(contextTokensFromUsage({ input_tokens: 100 })).toBe(100);
  });

  it('returns null when there is no usable usage', () => {
    expect(contextTokensFromUsage(null)).toBeNull();
    expect(contextTokensFromUsage(undefined)).toBeNull();
    expect(contextTokensFromUsage({})).toBeNull();
  });
});

describe('contextTokensFromAssistantEvent', () => {
  const usage = { input_tokens: 2, cache_read_input_tokens: 28_793, cache_creation_input_tokens: 1_315 };

  it("returns the last request's context footprint from a parent-stream assistant event", () => {
    expect(contextTokensFromAssistantEvent({ type: 'assistant', parent_tool_use_id: null, message: { usage } }))
      .toBe(30_110);
  });

  it('ignores subagent events — their usage is the subagent\'s own context, not the parent\'s', () => {
    expect(contextTokensFromAssistantEvent({ type: 'assistant', parent_tool_use_id: 'toolu_01x', message: { usage } }))
      .toBeNull();
    expect(contextTokensFromAssistantEvent({ type: 'assistant', isSidechain: true, message: { usage } }))
      .toBeNull();
  });

  it('ignores non-assistant events and events without usage', () => {
    expect(contextTokensFromAssistantEvent({ type: 'result', usage })).toBeNull();
    expect(contextTokensFromAssistantEvent({ type: 'assistant', message: {} })).toBeNull();
    expect(contextTokensFromAssistantEvent(null)).toBeNull();
  });
});

describe('postCompactContextTokens', () => {
  it('reads camelCase compactMetadata (transcript files, iv-mode)', () => {
    expect(postCompactContextTokens({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'manual', preTokens: 30_115, postTokens: 2_399 },
    })).toBe(2_399);
  });

  it('reads snake_case compact_metadata (stream-json stdout, print mode)', () => {
    expect(postCompactContextTokens({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: 30_115, post_tokens: 2_399 },
    })).toBe(2_399);
  });

  it('returns null when metadata or post tokens are absent or zero', () => {
    expect(postCompactContextTokens({ type: 'system', subtype: 'compact_boundary' })).toBeNull();
    expect(postCompactContextTokens({ compactMetadata: { postTokens: 0 } })).toBeNull();
    expect(postCompactContextTokens(null)).toBeNull();
  });
});

describe('compactTriggerFrom', () => {
  it('reads camelCase compactMetadata (transcript files, iv-mode)', () => {
    expect(compactTriggerFrom({ compactMetadata: { trigger: 'manual', postTokens: 2_399 } })).toBe('manual');
  });

  it('reads snake_case compact_metadata (stream-json stdout, print mode)', () => {
    expect(compactTriggerFrom({ compact_metadata: { trigger: 'auto', post_tokens: 2_399 } })).toBe('auto');
  });

  it('returns null when the trigger is absent or malformed', () => {
    expect(compactTriggerFrom({ compactMetadata: {} })).toBeNull();
    expect(compactTriggerFrom({ compact_metadata: { trigger: '' } })).toBeNull();
    expect(compactTriggerFrom({})).toBeNull();
    expect(compactTriggerFrom(null)).toBeNull();
  });
});

describe('contextGaugeText', () => {
  it('formats tokens over the model window ("24k/200k")', () => {
    expect(contextGaugeText(24_313, 'claude-haiku-4-5')).toBe('24k/200k');
  });

  it('keeps one decimal under 10k and formats 1m-class windows', () => {
    expect(contextGaugeText(2_399, 'claude-fable-5')).toBe('2.4k/1m');
  });

  it('passes sub-1k counts through raw', () => {
    expect(contextGaugeText(950, 'claude-haiku-4-5')).toBe('950/200k');
  });

  it('returns null without a usable token count so callers fall back to non-numeric wording', () => {
    expect(contextGaugeText(null, 'claude-opus-4-8')).toBeNull();
    expect(contextGaugeText(0, 'claude-opus-4-8')).toBeNull();
    expect(contextGaugeText(undefined, 'claude-fable-5')).toBeNull();
  });
});

describe('buildSessionStatus', () => {
  it('assembles model, context gauge, and limits into one frame payload', () => {
    const status = buildSessionStatus({
      model: 'claude-fable-5',
      contextTokens: 253_412,
      limits: [{ label: 'Session', percent: 39, resets: 'Jul 14, 5:59pm (UTC)' }],
    });
    expect(status).toEqual({
      model: 'claude-fable-5',
      context: { tokens: 253_412, window: 1_000_000, pct: 25 },
      limits: [{ label: 'Session', percent: 39, resets: 'Jul 14, 5:59pm (UTC)' }],
    });
  });

  it('omits the context gauge when tokens are unknown, and limits when absent', () => {
    const status = buildSessionStatus({ model: 'claude-opus-4-8', contextTokens: null, limits: null });
    expect(status).toEqual({ model: 'claude-opus-4-8' });
  });

  it('omits the model when unknown but still reports context', () => {
    const status = buildSessionStatus({ model: null, contextTokens: 50_000, limits: [] });
    expect(status).toEqual({ context: { tokens: 50_000, window: 200_000, pct: 25 } });
  });

  it('rounds pct and clamps it to 100', () => {
    expect(buildSessionStatus({ model: 'claude-haiku-4-5', contextTokens: 1_000 }).context.pct).toBe(1);
    expect(buildSessionStatus({ model: 'claude-haiku-4-5', contextTokens: 300_000 }).context.pct).toBe(100);
  });

  it('includes the session workdir when known, omits it otherwise', () => {
    expect(buildSessionStatus({ model: 'claude-fable-5', workdir: '/opt/matron/web-journal' })).toEqual({
      model: 'claude-fable-5',
      workdir: '/opt/matron/web-journal',
    });
    expect(buildSessionStatus({ model: 'claude-fable-5', workdir: null })).toEqual({ model: 'claude-fable-5' });
    expect(buildSessionStatus({ model: 'claude-fable-5', workdir: '' })).toEqual({ model: 'claude-fable-5' });
    expect(buildSessionStatus({ model: 'claude-fable-5' })).toEqual({ model: 'claude-fable-5' });
  });

  it('includes the logged-in account email when known, omits it otherwise', () => {
    expect(buildSessionStatus({ model: 'claude-fable-5', email: 'carol@example.com' })).toEqual({
      model: 'claude-fable-5',
      email: 'carol@example.com',
    });
    expect(buildSessionStatus({ model: 'claude-fable-5', email: null })).toEqual({ model: 'claude-fable-5' });
    expect(buildSessionStatus({ model: 'claude-fable-5', email: '' })).toEqual({ model: 'claude-fable-5' });
  });

  it('carries host vitals at top level (status.vitals), never inside limits', () => {
    const vitals = { cpu_pct: 12, ram_pct: 47, sampled_at_ms: 1_753_000_000_000 };
    const status = buildSessionStatus({
      model: 'claude-fable-5',
      limits: [{ id: 'session', label: 'Session', percent: 39 }],
      vitals,
    });
    expect(status.vitals).toEqual(vitals);
    // limits[] stays the account-meter list — vitals must not leak into it.
    expect(status.limits).toEqual([{ id: 'session', label: 'Session', percent: 39 }]);
  });

  it('omits status.vitals when vitals is null/absent', () => {
    expect('vitals' in buildSessionStatus({ model: 'claude-fable-5', vitals: null })).toBe(false);
    expect('vitals' in buildSessionStatus({ model: 'claude-fable-5' })).toBe(false);
  });

  it('carries the composer argument lists as model_options / effort_levels', () => {
    const status = buildSessionStatus({
      model: 'claude-fable-5',
      modelOptions: [{ value: 'opus', label: 'Opus' }],
      effortLevels: [{ value: 'high', label: 'High' }],
    });
    expect(status.model_options).toEqual([{ value: 'opus', label: 'Opus' }]);
    expect(status.effort_levels).toEqual([{ value: 'high', label: 'High' }]);
  });

  it('publishes EMPTY lists as empties — "this agent offers nothing", not "no opinion"', () => {
    // Codex says this. Under a sticky merge, omitting the lists after a
    // mid-session /switch claude→codex would leave Claude's seven effort
    // levels offered on a session whose /effort refuses them.
    const status = buildSessionStatus({ model: 'gpt-5.6-codex', modelOptions: [], effortLevels: [] });
    expect(status.model_options).toEqual([]);
    expect(status.effort_levels).toEqual([]);
  });

  it('publishes the session extras as an array (browser tools on)', () => {
    const status = buildSessionStatus({ model: 'claude-fable-5', extras: ['browser', 'share'] });
    expect(status.extras).toEqual(['browser', 'share']);
  });

  it('publishes EMPTY extras as [] so an "off" state reaches clients', () => {
    expect(buildSessionStatus({ model: 'claude-fable-5', extras: [] }).extras).toEqual([]);
  });

  it('omits extras when the caller has no opinion (subagent / helper frames)', () => {
    expect('extras' in buildSessionStatus({ model: 'claude-fable-5' })).toBe(false);
    expect('extras' in buildSessionStatus({ model: 'claude-fable-5', extras: undefined })).toBe(false);
    expect('extras' in buildSessionStatus({ model: 'claude-fable-5', extras: null })).toBe(false);
  });

  it('keeps only non-empty string extras, deduped in order', () => {
    expect(buildSessionStatus({ extras: ['browser', '', null, 3, 'browser', 'circleci'] }).extras)
      .toEqual(['browser', 'circleci']);
  });

  it('omits the lists only when the caller has no opinion at all (old bridges, subagent frames)', () => {
    const status = buildSessionStatus({ model: 'claude-fable-5' });
    expect('model_options' in status).toBe(false);
    expect('effort_levels' in status).toBe(false);
    const explicit = buildSessionStatus({ model: 'claude-fable-5', modelOptions: undefined, effortLevels: undefined });
    expect('model_options' in explicit).toBe(false);
    expect('effort_levels' in explicit).toBe(false);
  });

  it('carries the current effort level as a string when tracked', () => {
    expect(buildSessionStatus({ model: 'claude-fable-5', effort: 'xhigh' })).toEqual({
      model: 'claude-fable-5',
      effort: 'xhigh',
    });
  });

  // The builder holds no state, so this null rides on every frame while the
  // effort is unknown, not just the first: a client that missed one converges.
  it('publishes an EXPLICIT null while effort is unknown — clients merge stickily, so absent means "unchanged"', () => {
    const status = buildSessionStatus({ model: 'claude-fable-5', effort: null });
    expect('effort' in status).toBe(true);
    expect(status.effort).toBeNull();
    // An empty string is unknown too, and must not publish as "".
    expect(buildSessionStatus({ model: 'claude-fable-5', effort: '' }).effort).toBeNull();
  });

  it('omits effort entirely when the caller passes no opinion (Codex sessions, subagent frames)', () => {
    expect('effort' in buildSessionStatus({ model: 'gpt-5.6-codex' })).toBe(false);
    expect('effort' in buildSessionStatus({ model: 'gpt-5.6-codex', effort: undefined })).toBe(false);
  });

});

describe('emailFromClaudeConfig', () => {
  it("extracts the logged-in account's email from a parsed ~/.claude.json", () => {
    expect(emailFromClaudeConfig({ oauthAccount: { emailAddress: 'carol@example.com', displayName: 'Carol' } }))
      .toBe('carol@example.com');
  });

  it('returns null when logged out, malformed, or missing', () => {
    expect(emailFromClaudeConfig({})).toBeNull();
    expect(emailFromClaudeConfig({ oauthAccount: {} })).toBeNull();
    expect(emailFromClaudeConfig({ oauthAccount: { emailAddress: 42 } })).toBeNull();
    expect(emailFromClaudeConfig(null)).toBeNull();
    expect(emailFromClaudeConfig(undefined)).toBeNull();
  });
});

describe('claudeIdentityFromConfig', () => {
  it('returns the email and, when present, the organisation id', () => {
    expect(claudeIdentityFromConfig({ oauthAccount: { emailAddress: 'carol@example.com', organizationUuid: 'org-1', organizationName: 'Example' } }))
      .toEqual({ email: 'carol@example.com', org_id: 'org-1' });
    expect(claudeIdentityFromConfig({ oauthAccount: { emailAddress: 'carol@example.com' } })).toEqual({ email: 'carol@example.com' });
  });

  it('returns null when logged out, and drops a malformed org id', () => {
    expect(claudeIdentityFromConfig({ oauthAccount: { organizationUuid: 'org-1' } })).toBeNull();
    expect(claudeIdentityFromConfig(null)).toBeNull();
    expect(claudeIdentityFromConfig({ oauthAccount: { emailAddress: 'carol@example.com', organizationUuid: 7 } })).toEqual({ email: 'carol@example.com' });
  });
});

describe('host vitals', () => {
  // Injected os.cpus()-style tick snapshots so the CPU-diff tests are fully
  // deterministic instead of racing real jiffy accumulation between two live
  // os.cpus() reads (the old busyWait approach flaked ~50% on the zero-tick
  // preservation check — expected 96, got 100). BASE→VALID is a 50%-busy
  // window: idleDelta 400 / totalDelta 800 → busy 0.5 → 50.
  const BASE = { idle: 1000, total: 4000 };
  const VALID = { idle: 1400, total: 4800 };

  // Burn real CPU so two live sampleCpuOnce() calls bracket a non-zero tick
  // window — used only by the real-path smoke test below.
  const busyWait = (ms) => {
    const end = Date.now() + ms;
    // eslint-disable-next-line no-empty
    while (Date.now() < end) {}
  };

  it('ramPercent returns an integer 0-100', () => {
    const p = ramPercent();
    expect(typeof p).toBe('number');
    expect(Number.isInteger(p)).toBe(true);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThanOrEqual(100);
  });

  it('cpuPercent stays null until a scheduled sample produces a valid diff (deterministic)', () => {
    stopCpuSampler(); // reset module state (clears baseline + cache)
    expect(cpuPercent()).toBeNull();
    sampleCpuOnce(BASE); // establishes the baseline only — no cached value yet
    expect(cpuPercent()).toBeNull();
    sampleCpuOnce(VALID); // a real diff populates the cache
    expect(cpuPercent()).toBe(50);
  });

  it('cpuPercent populates over a real live sampling window (default snapshot path)', () => {
    stopCpuSampler();
    sampleCpuOnce(); // live baseline (default cpuTicks())
    busyWait(40);
    sampleCpuOnce(); // live diff
    const v = cpuPercent();
    expect(Number.isInteger(v)).toBe(true);
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(100);
  });

  it('hostVitals is a flat snapshot with an integer ram_pct and no limit/reset fields', () => {
    const v = hostVitals();
    expect(v).not.toBeNull();
    expect(Number.isInteger(v.ram_pct)).toBe(true);
    expect(v.ram_pct).toBeGreaterThanOrEqual(0);
    expect(v.ram_pct).toBeLessThanOrEqual(100);
    // It is a top-level object, NOT a limit entry: no id/label/percent/resets.
    expect('id' in v).toBe(false);
    expect('label' in v).toBe(false);
    expect('resets' in v).toBe(false);
    expect('resets_at' in v).toBe(false);
  });

  it('hostVitals carries a numeric sampled_at_ms so clients can expire stale replays', () => {
    // The publisher replays the last status frame to new viewers, so an idle
    // convo would show an arbitrarily old reading as current without an age
    // stamp. sampled_at_ms is the CPU cache-stamp once the sampler has warmed.
    stopCpuSampler();
    sampleCpuOnce(BASE);
    sampleCpuOnce(VALID); // cache a valid cpu reading + stamp its sample time
    const v = hostVitals();
    expect(v.cpu_pct).toBe(50);
    expect(typeof v.sampled_at_ms).toBe('number');
    expect(v.sampled_at_ms).toBeGreaterThan(0);
    expect(v.sampled_at_ms).toBe(cpuSampledAtMs());
  });

  it('hostVitals falls back to now for sampled_at_ms before the cpu sampler warms', () => {
    stopCpuSampler(); // cpu_pct + cpuSampledAtMs both null
    const before = Date.now();
    const v = hostVitals();
    expect(v.cpu_pct).toBeNull();
    expect(typeof v.ram_pct).toBe('number'); // still emits RAM
    expect(v.sampled_at_ms).toBeGreaterThanOrEqual(before);
  });

  it('cpu_pct is STABLE across two reads in the same tick (no 0/100 collapse)', () => {
    // journalStatus fires >1x per tick; the reader (hostVitals) must not mutate
    // the baseline, so back-to-back reads return the same cached value rather
    // than collapsing to a 0-interval reading of 0 or 100.
    stopCpuSampler();
    sampleCpuOnce(BASE);
    sampleCpuOnce(VALID);
    const cached = cpuPercent();
    expect(cached).toBe(50);
    // Two reads with NO intervening scheduled sample — the many-per-tick case.
    expect(hostVitals().cpu_pct).toBe(cached);
    expect(hostVitals().cpu_pct).toBe(cached); // stable, not recomputed to 0/100
  });

  it('a degenerate (zero-tick) sample preserves the prior cached value (deterministic)', () => {
    stopCpuSampler();
    sampleCpuOnce(BASE);
    sampleCpuOnce(VALID);
    const good = cpuPercent();
    expect(good).toBe(50);
    // Re-feed the SAME ticks as the last sample: idleDelta = totalDelta = 0 →
    // the sampler must preserve the cached value, not overwrite with 0/100.
    sampleCpuOnce(VALID);
    expect(cpuPercent()).toBe(good);
  });

  it('loadReading gives the 1- and 5-minute load with the core count, and nothing on Windows', () => {
    expect(loadReading('linux', [3.14159, 2.7, 1.2], 8)).toEqual({ load_1: 3.14, load_5: 2.7, cores: 8 });
    expect(loadReading('darwin', [0, 0, 0], 10)).toEqual({ load_1: 0, load_5: 0, cores: 10 });
    expect(loadReading('win32', [0, 0, 0], 8)).toBeNull();
    expect(loadReading('linux', [1, 1, 1], null)).toBeNull();
    expect(loadReading('linux', [NaN, 1, 1], 4)).toBeNull();
    expect(loadReading('linux', [], 4)).toBeNull();
    // Live path: a real reading on this box.
    const live = loadReading();
    if (process.platform !== 'win32') {
      expect(live.cores).toBe(coreCount());
      expect(live.load_1).toBeGreaterThanOrEqual(0);
    }
  });

  it('memoryReading gives free and total bytes that agree with ramPercent', () => {
    const m = memoryReading();
    expect(Number.isSafeInteger(m.free_bytes)).toBe(true);
    expect(m.total_bytes).toBeGreaterThan(0);
    expect(m.free_bytes).toBeLessThanOrEqual(m.total_bytes);
    // Both read live memory, so allow a point of drift between the two calls.
    const fromReading = Math.round(((m.total_bytes - m.free_bytes) / m.total_bytes) * 100);
    expect(Math.abs(ramPercent() - fromReading)).toBeLessThanOrEqual(1);
  });

  it('memoryReading uses a fresh vm_stat reading on macOS and falls back to os.freemem() once it goes stale', () => {
    const now = 1_800_000_000_000;
    const total = memoryReading().total_bytes;
    const mac = Math.floor(total / 3);
    expect(memoryReading({ platform: 'darwin', now, macBytes: mac, macAt: now - 5000 })).toMatchObject({ free_bytes: mac, sampled_at_ms: now - 5000 });
    expect(memoryReading({ platform: 'linux', now }).sampled_at_ms).toBe(now);
    const stale = memoryReading({ platform: 'darwin', now, macBytes: mac, macAt: now - MAC_MEMORY_FRESH_MS - 1 }).free_bytes;
    const none = memoryReading({ platform: 'darwin', now, macBytes: null, macAt: 0 }).free_bytes;
    const linux = memoryReading({ platform: 'linux', now, macBytes: mac, macAt: now }).free_bytes;
    // The fallbacks read os.freemem() live, so they are close to each other, not exactly equal.
    for (const v of [stale, none, linux]) expect(Math.abs(v - none)).toBeLessThan(total / 50);
  });

  it('coreCount is the cores the OS lists (the same scope as the load average)', () => {
    expect(coreCount()).toBe(os.cpus().length);
  });

  it('parseVmStat counts macOS memory as Activity Monitor does (app + wired + compressed is used)', () => {
    const vmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                5000.',
      'Pages active:                            300000.',
      'Pages inactive:                          290000.',
      'Pages speculative:                         4000.',
      'Pages throttled:                              0.',
      'Pages wired down:                        150000.',
      'Pages purgeable:                          10000.',
      '"Translation faults":                 123456789.',
      'File-backed pages:                       250000.',
      'Anonymous pages:                         350000.',
      'Pages occupied by compressor:             50000.',
      '',
    ].join('\n');
    const total = 16 * 1024 ** 3; // 1,048,576 pages of 16 KiB
    // used = (350000 - 10000 + 150000 + 50000) pages = 540000 pages
    expect(parseVmStat(vmStat, total)).toBe(total - 540000 * 16384);
    // Not vm_stat output, or missing a line we need: no reading (caller falls back).
    expect(parseVmStat('hello', total)).toBeNull();
    expect(parseVmStat(vmStat.replace(/Anonymous pages.*\n/, ''), total)).toBeNull();
    expect(parseVmStat(vmStat, 0)).toBeNull();
    // Never below zero or above the total.
    expect(parseVmStat(vmStat.replace('350000.', '9999999.'), total)).toBe(0);
  });

  it('boxVitals adds load, cores and memory to the CPU and RAM percentages', () => {
    stopCpuSampler();
    expect(boxVitals()).toBeNull(); // no CPU reading yet: the journal would drop the block
    sampleCpuOnce(BASE);
    sampleCpuOnce(VALID);
    const v = boxVitals();
    expect(v.cpu_pct).toBe(50);
    expect(Number.isInteger(v.ram_pct)).toBe(true);
    expect(v.mem_total_bytes).toBeGreaterThan(0);
    expect(v.mem_free_bytes).toBeLessThanOrEqual(v.mem_total_bytes);
    if (process.platform === 'win32') expect('load_1' in v).toBe(false);
    else {
      expect(typeof v.load_1).toBe('number');
      expect(typeof v.load_5).toBe('number');
      expect(v.cores).toBe(coreCount());
    }
    stopCpuSampler();
  });

  it('startCpuSampler is idempotent and .unref()s its interval', () => {
    stopCpuSampler();
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      startCpuSampler(60000);
      startCpuSampler(60000); // second call is a no-op (no duplicate interval)
      expect(setSpy).toHaveBeenCalledTimes(1);
      const handle = setSpy.mock.results[0].value;
      expect(handle.hasRef()).toBe(false);
      stopCpuSampler();
      expect(clearSpy).toHaveBeenCalledWith(handle);
      expect(cpuPercent()).toBeNull();
    } finally {
      stopCpuSampler();
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

// index.js can't be imported in-process (it starts the bridge), so pin the
// wiring by source inspection — same pattern as the context-command and
// journal-input-router wiring tests.
describe('index.js wiring', () => {
  const src = readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf-8');

  it('imports the status helpers from lib/session-status.js', () => {
    expect(src).toMatch(/import \{[^}]*buildSessionStatus[^}]*\} from '\.\/lib\/session-status\.js'/);
    expect(src).toMatch(/import \{[^}]*contextTokensFromAssistantEvent[^}]*\} from '\.\/lib\/session-status\.js'/);
    expect(src).toMatch(/import \{[^}]*postCompactContextTokens[^}]*\} from '\.\/lib\/session-status\.js'/);
  });

  it('starts the CPU sampler at boot (gated on journal-enabled) and stops it on shutdown', () => {
    // main() owns the fixed-cadence sampler so journalStatus only ever reads it.
    const main = src.slice(src.indexOf('async function main('));
    expect(main).toContain('startCpuSampler(');
    // The sampler only feeds journal frames, so it's gated on JOURNAL_ENABLED —
    // no os.cpus() polling when nothing consumes it.
    expect(main).toMatch(/if \(JOURNAL_ENABLED\) startCpuSampler\(/);
    // Shutdown now runs through the async gracefulShutdown() settle path (#536);
    // it tears down the sampler so the interval doesn't leak, and both signal
    // handlers delegate to it.
    const shutdown = src.slice(src.indexOf('async function gracefulShutdown('));
    expect(shutdown).toContain('stopCpuSampler()');
    const sigint = src.slice(src.indexOf("process.on('SIGINT'"));
    expect(sigint).toContain("gracefulShutdown('SIGINT')");
    const sigterm = src.slice(src.indexOf("process.on('SIGTERM'"));
    expect(sigterm).toContain("gracefulShutdown('SIGTERM')");
  });

  it('journalStatus wires host vitals to top-level status.vitals, never into limits[]', () => {
    const start = src.indexOf('function journalStatus(');
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    // vitals ride at top level via the buildSessionStatus vitals param.
    expect(body).toContain('hostVitals()');
    expect(body).toMatch(/vitals[,\n]/);
    // Each provider supplies its own account limits, never host vitals.
    // Codex: a fresh stream reading on the session's account beats the
    // metadata read, and the frame publishes that same choice (the final
    // Codex clean-up must not swap the metadata limits back in).
    expect(body).toContain('(sessionHasFreshCodexLimits(session) ? codexLimits.cache.lines : session._codexMetadata?.limits) || []');
    expect(body).toContain('limits: isCodex ? codexStatusLimits : (usageLimitsCache.lines || [])');
    expect(body).toContain('status.limits = codexStatusLimits;');
    expect(body).not.toContain('localLimitLines(');
    expect(body).not.toContain('status.limits = session._codexMetadata');
  });

  it('every status publisher in the tree builds its frame with buildSessionStatus', () => {
    // Replace-not-merge replay means a partial frame is not merely incomplete
    // — it REPLACES a good one for any client that cold-starts after it. So
    // the invariant is per-publisher, not per-call-site: every module that
    // calls publishStatus must build the frame through buildSessionStatus.
    // If this fails, a new publisher appeared — route it through
    // buildSessionStatus rather than widening the list.
    const libDir = fileURLToPath(new URL('../lib', import.meta.url));
    const roots = [
      fileURLToPath(new URL('../index.js', import.meta.url)),
      ...readdirSync(libDir).filter(f => f.endsWith('.js')).map(f => join(libDir, f)),
    ];
    const publishers = [];
    for (const file of roots) {
      const body = readFileSync(file, 'utf-8');
      // The publisher module DEFINES publishStatus; it doesn't call one.
      if (file.endsWith('journal-publisher.js')) continue;
      if (/publishStatus\??\.?\(/.test(body)) publishers.push([basename(file), body]);
    }
    expect(publishers.map(([name]) => name).sort()).toEqual([
      'codex-event-format.js',
      'index.js',
      'subagent-convos.js',
    ]);
    for (const [name, body] of publishers) {
      expect(body, `${name} publishes status frames`).toContain('buildSessionStatus(');
    }
  });

  it('defines a journalStatus helper that publishes via publishStatus', () => {
    const start = src.indexOf('function journalStatus(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    expect(body).toContain('buildSessionStatus(');
    expect(body).toContain('publishStatus(');
  });

  it('journalStatus publishes extras from shownExtras (legacy Codex exec has none)', () => {
    const start = src.indexOf('function journalStatus(');
    const body = src.slice(start, src.indexOf('\nfunction ', start + 1));
    expect(body).toContain('extras: isCodex && !CODEX_APP_SERVER ? [] : shownExtras(session.mcpExtras ?? [], session).filter(');
    // ...and legacy exec really gets no MCP config, which is why [].
    expect(src).toContain('const codexMcp = CODEX_APP_SERVER\n    ? codexMcpPlan({');
    expect(src).toContain(': { config: {}, skipped: [] };');
  });

  it.each([
    ['Claude', false, true],
    ['Codex app-server', true, true],
    ['Codex exec', true, false],
  ])('journalStatus reports only active extras after share setup for %s', (_label, isCodex, appServer) => {
    const start = src.indexOf('function journalStatus(');
    const body = src.slice(start, src.indexOf('\nfunction ', start + 1));
    // Evaluate the actual status argument without starting the bridge.
    const expression = body.match(/^ {4}extras: (.+),$/m)[1];
    const shown = src.match(/^const shownExtras = .+;$/m)[0];
    const extrasFor = new Function('session', 'isCodex', 'CODEX_APP_SERVER', 'effectiveExtras', 'defaultExtrasOf', 'CONNECTORS_EXTRA', 'isConnectorPick', `${shown}\nreturn ${expression};`);
    const statusFor = (session, defaults = []) => buildSessionStatus({
      extras: extrasFor(session, isCodex, appServer, effectiveExtras, () => defaults, 'connectors', isConnectorPick),
    });
    const legacyExec = isCodex && !appServer;
    // Pin-roots failure leaves no token, even though share was requested.
    const session = { mcpExtras: ['browser', 'share'] };
    expect(statusFor(session).extras).toEqual(legacyExec ? [] : ['browser']);
    expect(statusFor({ mcpExtras: ['share'] }).extras).toEqual([]);
    expect(statusFor({ mcpExtras: ['browser'] }, ['share']).extras).toEqual(legacyExec ? [] : ['browser']);
    expect(statusFor({ ...session, showFileToken: 'share-token' }).extras).toEqual(legacyExec ? [] : ['browser', 'share']);
    expect(session.mcpExtras).toEqual(['browser', 'share']);
    // A connectors opt-in the bridge refused is recorded as skipped and not reported.
    expect(statusFor({ mcpExtras: ['browser', 'connectors'], skippedMcpExtras: ['connectors'] }).extras).toEqual(legacyExec ? [] : ['browser']);
    expect(statusFor({ mcpExtras: ['browser', 'connectors'] }).extras).toEqual(legacyExec ? [] : isCodex ? ['browser'] : ['browser', 'connectors']);
    // A service picked for the chat shows as `connectors`, never by its own name.
    expect(statusFor({ mcpExtras: ['browser', 'connectors:gmail'] }, ['connectors']).extras).toEqual(legacyExec ? [] : isCodex ? ['browser'] : ['browser', 'connectors']);
  });

  it('journalStatus uses provider-specific model and effort options', () => {
    const start = src.indexOf('function journalStatus(');
    const body = src.slice(start, src.indexOf('\nfunction ', start + 1));
    expect(body).toContain('codexSessionOptions(session)');
    expect(body).toContain('modelOptions: isCodex ? codexOptions.modelOptions : modelOptions()');
    expect(body).toContain('effortLevels: isCodex ? codexOptions.effortLevels : effortOptions()');
    expect(body).toContain('effort: isCodex ? codexOptions.effort : trackedEffort(session)');
  });

  it('journalStatus has exactly ONE frame-building path, so no branch can emit a partial repaint', () => {
    // The journal's replay cache is replace-not-merge (last frame wins
    // verbatim). A second, leaner buildSessionStatus call for some fast path
    // would therefore be able to strand a cold-starting client without the
    // composer's argument lists.
    const start = src.indexOf('function journalStatus(');
    const body = src.slice(start, src.indexOf('\nfunction ', start + 1));
    expect(body.match(/buildSessionStatus\(/g)).toHaveLength(1);
  });

  it('journalStatus threads the resolved session workdir into the frame', () => {
    const start = src.indexOf('function journalStatus(');
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    // Resolved to an absolute path (session.workdir can be relative) before it
    // ships on the status frame.
    expect(body).toContain('workdir: session.workdir ? path.resolve(session.workdir) : undefined');
  });

  it("the print-mode result handler publishes status WITHOUT deriving context from result usage (it's cumulative across the turn's API calls, not a context footprint)", () => {
    const start = src.indexOf("case 'result': {");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("case 'system': {", start);
    const body = src.slice(start, end);
    expect(body).not.toContain('contextTokensFromUsage(');
    expect(body).toContain('journalStatus(session)');
    expect(body).not.toContain('refreshUsageLimits(');
  });

  it("the assistant handler tracks the last request's context footprint for the gauge", () => {
    const start = src.indexOf("case 'assistant': {");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("case 'result': {", start);
    const body = src.slice(start, end);
    expect(body).toContain('contextTokensFromAssistantEvent(');
    expect(body).toContain('_lastContextTokens');
  });

  it('the compact_boundary handler repaints the gauge from post-compact tokens', () => {
    const start = src.indexOf("subtype === 'compact_boundary'");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("case 'stream_event'", start);
    const body = src.slice(start, end);
    expect(body).toContain('postCompactContextTokens(');
    expect(body).toContain('_lastContextTokens');
    expect(body).toContain('journalStatus(session)');
  });

  it('the compact_boundary handler confirms a manual compact in chat with the fresh gauge, in both modes', () => {
    const start = src.indexOf("subtype === 'compact_boundary'");
    const end = src.indexOf("case 'stream_event'", start);
    const body = src.slice(start, end);
    // Both metadata spellings: a camelCase-only trigger read goes dark in
    // print mode (compact_metadata), which is exactly how the confirmation
    // used to get lost there.
    expect(body).toContain('compactTriggerFrom(');
    expect(body).not.toContain('event.compactMetadata?.trigger');
    expect(body).toContain('contextGaugeText(');
    expect(body).toContain('✅ Compacted — context now');
    // The non-pending manual branch (print mode) sends the confirmation too.
    expect(body).toContain("else if (trigger === 'manual')");
    // The confirm is deduped on its own dedicated field — gating it on the
    // legacy notice's shared lastCompactCompleteNotify cooldown silently
    // swallowed manual confirms that followed any recent compaction notice
    // (bugbot, PR #125). The shared field is only ever written here.
    expect(body).toContain('_lastManualCompactConfirm');
    expect(body).not.toMatch(/if \([^)]*lastCompactCompleteNotify/);
  });

  it('limits refresh is throttled through a shared cache with an inflight guard', () => {
    const start = src.indexOf('function refreshUsageLimits(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    expect(body).toContain('inflight');
    expect(body).toContain('fetchUsageLimitsText(');
    expect(body).toContain('parseUsageLimits(');
    expect(src).toContain('LIMITS_REFRESH_MS');
  });

  it('limits refresh is a no-op when the journal is disabled (nothing consumes the cache)', () => {
    const start = src.indexOf('function refreshUsageLimits(');
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    expect(body).toContain('if (!JOURNAL_ENABLED) return null;');
  });

  it('journalStatus threads the cached account email into the frame', () => {
    const gStart = src.indexOf('function getAccountIdentity(');
    expect(gStart).toBeGreaterThan(-1);
    const gEnd = src.indexOf('\nfunction ', gStart + 1);
    const gBody = src.slice(gStart, gEnd);
    expect(gBody).toContain('claudeIdentityFromConfig(');
    expect(gBody).toContain('.claude.json');
    // Re-parsed when the file changes (a re-login), not on a fixed TTL.
    expect(gBody).toMatch(/stamp === accountIdentityCache\.stamp/);
    const eStart = src.indexOf('function getAccountEmail(');
    expect(src.slice(eStart, src.indexOf('\n}\n', eStart))).toContain('getAccountIdentity()?.email');

    const jStart = src.indexOf('function journalStatus(');
    const jEnd = src.indexOf('\nfunction ', jStart + 1);
    const jBody = src.slice(jStart, jEnd);
    expect(jBody).toContain('email: getAccountEmail()');
  });
});

// Header liveness: the status frame used to publish at turn
// end only, so a brand-new chat showed a bare header until its first turn
// completed — and a long tool-heavy turn left the gauge stale for its whole
// duration. Now the frame is seeded at spawn (whatever is known pre-turn) and
// repainted mid-turn from assistant-event usage, throttled by wall clock.
describe('statusRepaintDue', () => {
  it('is due when nothing was ever published', () => {
    expect(statusRepaintDue(undefined, 1000)).toBe(true);
    expect(statusRepaintDue(null, 1000)).toBe(true);
  });
  it('suppresses repaints inside the throttle window', () => {
    expect(statusRepaintDue(10_000, 10_000 + STATUS_REPAINT_MS - 1)).toBe(false);
  });
  it('is due once the window has elapsed', () => {
    expect(statusRepaintDue(10_000, 10_000 + STATUS_REPAINT_MS)).toBe(true);
  });
  it('honors a custom interval', () => {
    expect(statusRepaintDue(10_000, 10_500, 1000)).toBe(false);
    expect(statusRepaintDue(10_000, 11_000, 1000)).toBe(true);
  });
});

describe('index.js header-liveness wiring', () => {
  const src = readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf-8');

  it('journalStatus stamps _statusPublishedAt only when a frame actually goes out', () => {
    const start = src.indexOf('function journalStatus(');
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    // The stamp must sit after every early return (no convo id / empty
    // status) AND be gated on publishStatus's return value, so throttled
    // callers aren't starved by frames that never went out — including
    // frames the socket layer dropped (journal down, unserializable).
    const stampAt = body.indexOf('session._statusPublishedAt');
    expect(stampAt).toBeGreaterThan(-1);
    expect(stampAt).toBeGreaterThan(body.lastIndexOf('return;'));
    expect(body).toMatch(/if \(journalPublisher\.publishStatus\(convoId, status\)\) \{\s*\n\s*session\._statusPublishedAt = Date\.now\(\);/);
  });

  it('publishStatus reports whether the frame actually went out', () => {
    // The throttle fix above only works if the publisher tells the truth:
    // every drop path (closed socket, unserializable payload, send throw,
    // noop publisher) must return an explicit false and the send path an
    // explicit true — a bare `return` on a new drop path would still be
    // falsy today, but the explicit contract keeps future edits honest.
    const pubSrc = readFileSync(fileURLToPath(new URL('../lib/journal-publisher.js', import.meta.url)), 'utf-8');
    expect(pubSrc).toContain('publishStatus() { return false; }'); // noop publisher
    const start = pubSrc.indexOf('publishStatus(convoId, status)');
    const bodyEnd = pubSrc.indexOf('respondRpc(', start);
    const pubBody = pubSrc.slice(start, bodyEnd);
    expect(pubBody).toContain('return true;');
    expect(pubBody).toContain('return false;');
    expect(pubBody).not.toMatch(/^\s*return;\s*$/m);
  });

  it('all three spawn branches seed the header via journalSpawnStatus', () => {
    // Definition + print + iv + codex call sites. The RPC-start re-seed is
    // gone: a fresh Codex session now gets its convo id at construction, so
    // the spawn branch itself seeds the header.
    const calls = src.match(/journalSpawnStatus\(/g) || [];
    expect(calls.length).toBe(4);
    // The helper publishes now and repaints when the limits refresh lands.
    const start = src.indexOf('function journalSpawnStatus(');
    const end = src.indexOf('\nfunction ', start + 1);
    const body = src.slice(start, end);
    expect(body).toContain('journalStatus(session)');
    expect(body).toContain('refreshUsageLimits(');
  });

  it('the assistant-event context capture repaints the header, throttled', () => {
    expect(src).toMatch(/statusRepaintDue\(session\._statusPublishedAt, Date\.now\(\)\)/);
  });

  it('the print init capture repaints so the model lands before the first turn ends', () => {
    const at = src.indexOf('session.initData = event;');
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 600)).toContain('journalStatus(session);');
  });
});

describe('box_status vitals', () => {
  const BASE = { idle: 1000, total: 4000 };
  const VALID = { idle: 1400, total: 4800 };
  const OPTS = { deltaPct: 8, heartbeatMs: 45_000 };
  const last = { cpu_pct: 40, ram_pct: 60, at: 1_000_000 };
  const cur = (cpu_pct, ram_pct) => ({ cpu_pct, ram_pct, sampled_at_ms: 1 });

  it('boxVitals is null until both readings exist, then the full block', () => {
    stopCpuSampler();
    expect(boxVitals()).toBeNull(); // no CPU sample yet: a partial block would be dropped
    sampleCpuOnce(BASE);
    sampleCpuOnce(VALID);
    const v = boxVitals();
    expect(v.cpu_pct).toBe(50);
    expect(Number.isInteger(v.ram_pct)).toBe(true);
    expect(Number.isInteger(v.sampled_at_ms)).toBe(true);
    stopCpuSampler();
  });

  it('boxVitalsDue: first reading, small moves, 8-point moves and the heartbeat', () => {
    expect(boxVitalsDue(null, cur(10, 10), 5, OPTS)).toBe(true);
    expect(boxVitalsDue(last, null, last.at + 60_000, OPTS)).toBe(false);
    expect(boxVitalsDue(last, cur(47, 67), last.at + 10_000, OPTS)).toBe(false);
    expect(boxVitalsDue(last, cur(48, 60), last.at + 10_000, OPTS)).toBe(true);
    expect(boxVitalsDue(last, cur(40, 52), last.at + 10_000, OPTS)).toBe(true);
    expect(boxVitalsDue(last, cur(40, 60), last.at + 44_999, OPTS)).toBe(false);
    expect(boxVitalsDue(last, cur(40, 60), last.at + 45_000, OPTS)).toBe(true);
  });

  it('startCpuSampler runs onSample after each scheduled sample, not after the priming one', () => {
    vi.useFakeTimers();
    try {
      stopCpuSampler();
      const onSample = vi.fn();
      startCpuSampler(10_000, onSample);
      expect(onSample).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10_000);
      expect(onSample).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(20_000);
      expect(onSample).toHaveBeenCalledTimes(3);
    } finally {
      stopCpuSampler();
      vi.useRealTimers();
    }
  });
});
