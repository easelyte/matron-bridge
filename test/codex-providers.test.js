import { describe, it, expect } from 'vitest';
import { codexProviderOverrides, codexProviderId, isRestrictedModel, restrictedModelRefusal,
  withCodexProviderKeys, codexProviderModelOptions, startableCodexModel } from '../lib/codex-providers.js';

const env = { DEEPINFRA_API_KEY: 'sk-test', ABLITERATION_API_KEY: 'ak-test' };

describe('provider selection', () => {
  it('routes each provider\'s models to that provider and everything else to the default', () => {
    expect(codexProviderId('deepseek-ai/DeepSeek-V4.1-Flash')).toBe('deepinfra');
    expect(codexProviderId('arlen-1')).toBe('abliteration');
    expect(codexProviderId('gpt-test')).toBe('default');
    expect(codexProviderId(null)).toBe('default');
    expect(codexProviderOverrides('gpt-test')).toEqual({});
    expect(Object.keys(codexProviderOverrides('arlen-1').model_providers)).toEqual(['abliteration']);
  });
});

describe('restricted models', () => {
  it('marks only models with their refusals removed', () => {
    expect(isRestrictedModel('arlen-1')).toBe(true);
    expect(isRestrictedModel('deepseek-ai/DeepSeek-V4.1-Flash')).toBe(false);
    expect(isRestrictedModel('gpt-test')).toBe(false);
  });
  it('refuses them for the Coordinator and for a turn another person starts', () => {
    expect(restrictedModelRefusal('arlen-1')).toBeNull();
    expect(restrictedModelRefusal('arlen-1', { coordinator: true })).toMatch(/Coordinator/);
    expect(restrictedModelRefusal('arlen-1', { guest: true })).toMatch(/another person/);
    expect(restrictedModelRefusal('arlen-1', { appServer: false })).toMatch(/app-server/);
    expect(restrictedModelRefusal('gpt-test', { coordinator: true, guest: true, appServer: false })).toBeNull();
  });
});

describe('startableCodexModel', () => {
  it('drops a restricted model for the Coordinator and on the exec transport, and keeps anything else', () => {
    expect(startableCodexModel('arlen-1')).toBe('arlen-1');
    expect(startableCodexModel('arlen-1', { coordinator: true })).toBeUndefined();
    expect(startableCodexModel('arlen-1', { appServer: false })).toBeUndefined();
    expect(startableCodexModel('gpt-test', { coordinator: true, appServer: false })).toBe('gpt-test');
    expect(startableCodexModel(undefined, { coordinator: true })).toBeUndefined();
    expect(startableCodexModel(null)).toBeNull();
  });
});

describe('keys and picker options', () => {
  it('hands an ordinary session every configured key', () => {
    expect(withCodexProviderKeys({ PATH: '/bin' }, { baseEnv: env })).toEqual({ PATH: '/bin', ...env });
    expect(withCodexProviderKeys({ PATH: '/bin' }, { baseEnv: {} })).toEqual({ PATH: '/bin' });
  });
  it('keeps the restricted provider\'s key and models from the Coordinator, inherited ones too', () => {
    const inherited = { PATH: '/bin', ABLITERATION_API_KEY: 'ak-inherited', ABLITERATION_API_KEY_FILE: '/keys/abl' };
    expect(withCodexProviderKeys(inherited, { coordinator: true, baseEnv: env })).toEqual({ PATH: '/bin', DEEPINFRA_API_KEY: 'sk-test' });
    expect(inherited.ABLITERATION_API_KEY).toBe('ak-inherited'); // the caller's object is not changed
    // The exec transport cannot select the provider, so it gets no key either.
    expect(withCodexProviderKeys(inherited, { appServer: false, baseEnv: env })).toEqual({ PATH: '/bin', DEEPINFRA_API_KEY: 'sk-test' });
    const values = codexProviderModelOptions(env, { coordinator: true }).map(o => o.value);
    expect(values).toContain('deepseek-ai/DeepSeek-V4.1-Flash');
    expect(values).not.toContain('arlen-1');
    expect(codexProviderModelOptions(env).map(o => o.value)).toContain('arlen-1');
    expect(codexProviderModelOptions(env, { appServer: false }).map(o => o.value)).not.toContain('arlen-1');
    expect(codexProviderModelOptions({})).toEqual([]);
  });
});
