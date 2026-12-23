// Opus-family Claude sessions run at xhigh unless something chose a level:
// Claude Code starts Opus 5.6 at medium effort and does not carry over a
// level saved for an earlier Opus.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  isOpusFamilyModel,
  opusDefaultEffortFor,
  resolveClaudeSpawnEffort,
  OPUS_DEFAULT_EFFORT,
} from '../lib/effort-command.js';
import { chosenEffort, trackedEffort, noteEffortWrite, noteEffortIdle } from '../lib/effort-tracker.js';

describe('isOpusFamilyModel / opusDefaultEffortFor', () => {
  it('covers the Opus aliases and full claude-opus ids, with or without [1m]', () => {
    for (const m of ['opus', 'opus[1m]', 'OPUS', ' opus ', 'claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-opus-4-6', 'claude-opus-4-1-20250805']) {
      expect(isOpusFamilyModel(m)).toBe(true);
      expect(opusDefaultEffortFor(m)).toBe('xhigh');
    }
    expect(OPUS_DEFAULT_EFFORT).toBe('xhigh');
  });
  it('leaves every other model alone, opusplan included', () => {
    for (const m of ['fable', 'sonnet', 'sonnet[1m]', 'haiku', 'default', 'best', 'opusplan', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-fable-1', 'gpt-5.1-codex', 'opus-x', 'claude-opus-', '', null, undefined, 42]) {
      expect(isOpusFamilyModel(m)).toBe(false);
      expect(opusDefaultEffortFor(m)).toBeUndefined();
    }
  });
});

describe('resolveClaudeSpawnEffort', () => {
  const r = (args) => resolveClaudeSpawnEffort(args);
  const xhigh = { level: 'xhigh', implied: true };
  const none = { level: undefined, implied: false };
  it('gives an unchosen Opus spawn xhigh, fresh or resumed', () => {
    for (const model of ['opus', 'opus[1m]', 'claude-opus-5-6', 'claude-opus-5-6[1m]']) {
      expect(r({ model })).toEqual(xhigh);
      expect(r({ model, resumed: true })).toEqual(xhigh);
      expect(r({ model, option: 'default' })).toEqual(xhigh);
    }
  });
  it('an explicit choice always wins', () => {
    expect(r({ model: 'opus', option: 'low' })).toEqual({ level: 'low', implied: false });
    expect(r({ model: 'opus', persisted: 'medium' })).toEqual({ level: 'medium', implied: false });
    expect(r({ model: 'opus', fallback: 'high' })).toEqual({ level: 'high', implied: false });
    expect(r({ model: 'opus', option: 'default', fallback: 'max' })).toEqual({ level: 'max', implied: false });
  });
  it('a choice the flag cannot carry, or a default a resume skips, still blocks the Opus default', () => {
    expect(r({ model: 'opus', persisted: 'auto' })).toEqual(none);
    expect(r({ model: 'opus', fallback: 'high', resumed: true })).toEqual(none);
  });
  it('null as the option means no flag outright', () => {
    expect(r({ model: 'opus', option: null })).toEqual(none);
  });
  it('keeps non-Opus and unknown models exactly as before', () => {
    for (const model of ['fable', 'sonnet', 'haiku', 'default', 'best', 'opusplan', 'claude-sonnet-4-6', undefined]) {
      expect(r({ model })).toEqual(none);
      expect(r({ model, resumed: true })).toEqual(none);
      expect(r({ model, fallback: 'high' })).toEqual({ level: 'high', implied: false });
      expect(r({ model, persisted: 'low', resumed: true })).toEqual({ level: 'low', implied: false });
    }
  });
});

describe('chosenEffort', () => {
  it('publishes the implied Opus default but never persists or carries it', () => {
    const s = { _effort: { level: 'xhigh', implied: true, pending: null, awaitingConfirm: false } };
    expect(trackedEffort(s)).toBe('xhigh');
    expect(chosenEffort(s)).toBeNull();
  });
  it('a committed /effort write becomes the room\'s choice', () => {
    const s = { _effort: { level: 'xhigh', implied: true, pending: null, awaitingConfirm: false } };
    noteEffortWrite(s, 'high');
    expect(noteEffortIdle(s)).toBe(true);
    expect(chosenEffort(s)).toBe('high');
  });
  it('a chosen spawn level is the choice', () => {
    expect(chosenEffort({ _effort: { level: 'max', implied: false } })).toBe('max');
    expect(chosenEffort({ _effort: { level: null } })).toBeNull();
    expect(chosenEffort(null)).toBeNull();
  });
});

describe('index.js spawn wiring', () => {
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  it('resolves --effort against the model each spawn passes as --model', () => {
    expect(src).toContain('spawnEffortFor({ option: options.effort, persisted: persistedMode, resumed: identity.resumed, model: printModel });');
    expect(src).toContain("if (printEffort) args.push('--effort', printEffort);");
    expect(src).toContain('spawnEffortFor({ option: options.effort, persisted: persistedForRoom, resumed: identity.resumed, model });');
    expect(src).toContain("if (ivEffort) claudeArgs.push('--effort', ivEffort);");
    expect(src).toContain('return resolveClaudeSpawnEffort({ option, persisted: persisted?.claudeEffort, fallback: defaultEffortNow(), resumed, model });');
  });
  it('keeps the implied default out of the persisted room and recreates', () => {
    expect(src).toContain('derived.claudeEffort = chosenEffort(live);');
    expect(src).toContain('chosenEffort(existing) ? { effort: chosenEffort(existing) } : {}');
    expect(src).toContain('implied: printEffortImplied,');
    expect(src).toContain('implied: ivEffortImplied,');
  });
  it('an /effort-from-print return only reports a committed write as applied', () => {
    expect(src).toContain('const applied = chosenEffort(current) === level;');
  });
});
