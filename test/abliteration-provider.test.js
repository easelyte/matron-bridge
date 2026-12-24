import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isAbliterationModel, abliterationConfigOverrides, abliterationApiKey, abliterationAvailable,
  abliterationKeyEnv, abliterationModelOptions, ABLITERATION_MODELS, ABLITERATION_BASE_URL,
  ABLITERATION_ENV_KEY, ABLITERATION_KEY_FILE_ENV,
} from '../lib/abliteration-provider.js';

describe('isAbliterationModel', () => {
  it('is true for a known id', () => {
    expect(isAbliterationModel('arlen-1')).toBe(true);
    expect(isAbliterationModel('abliterated-model-large-v2')).toBe(true);
  });
  it('is false for another model, null, or a lookalike', () => {
    expect(isAbliterationModel('gpt-5-codex')).toBe(false);
    expect(isAbliterationModel(null)).toBe(false);
    expect(isAbliterationModel(undefined)).toBe(false);
    expect(isAbliterationModel('arlen-2')).toBe(false);
  });
});

describe('abliterationConfigOverrides', () => {
  it('returns the provider table for one of its models', () => {
    expect(abliterationConfigOverrides('arlen-1')).toEqual({
      web_search: 'disabled',
      model_provider: 'abliteration',
      model_providers: {
        abliteration: { name: 'Abliteration', base_url: ABLITERATION_BASE_URL, env_key: ABLITERATION_ENV_KEY, wire_api: 'responses' },
      },
    });
  });
  it('returns {} for any other model', () => {
    expect(abliterationConfigOverrides('gpt-5-codex')).toEqual({});
    expect(abliterationConfigOverrides(null)).toEqual({});
  });
});

describe('key resolution', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'abl-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('prefers the env var, trimmed', () => {
    expect(abliterationApiKey({ [ABLITERATION_ENV_KEY]: '  ak-test \n' })).toBe('ak-test');
  });
  it('falls back to the key file', () => {
    const file = join(dir, 'key');
    writeFileSync(file, 'ak-file\n');
    expect(abliterationApiKey({ [ABLITERATION_KEY_FILE_ENV]: file })).toBe('ak-file');
    expect(abliterationKeyEnv({ [ABLITERATION_KEY_FILE_ENV]: file })).toEqual({ [ABLITERATION_ENV_KEY]: 'ak-file' });
  });
  it('is null with no key, an empty key, or an unreadable file', () => {
    expect(abliterationApiKey({})).toBeNull();
    expect(abliterationApiKey({ [ABLITERATION_ENV_KEY]: '  ' })).toBeNull();
    expect(abliterationApiKey({ [ABLITERATION_KEY_FILE_ENV]: join(dir, 'missing') })).toBeNull();
    expect(abliterationAvailable({})).toBe(false);
    expect(abliterationKeyEnv({})).toEqual({});
  });
});

describe('abliterationModelOptions', () => {
  it('offers the models only when a key is configured', () => {
    expect(abliterationModelOptions({})).toEqual([]);
    const options = abliterationModelOptions({ [ABLITERATION_ENV_KEY]: 'ak-test' });
    expect(options).toEqual(ABLITERATION_MODELS);
    expect(options[0]).not.toBe(ABLITERATION_MODELS[0]);
  });
});
