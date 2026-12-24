import { deepseekConfigOverrides, deepseekKeyEnv, deepseekModelOptions } from './deepseek-provider.js';
import { abliterationConfigOverrides, abliterationKeyEnv, abliterationModelOptions,
  isAbliterationModel, ABLITERATION_ENV_KEY, ABLITERATION_KEY_FILE_ENV } from './abliteration-provider.js';

const ABLITERATION_ENV_NAMES = [ABLITERATION_ENV_KEY, ABLITERATION_KEY_FILE_ENV];

// The custom model providers the Codex agent can be pointed at, behind one
// interface: the session adapter, the picker and the spawn env ask here and
// never name a provider themselves.

/**
 * The Codex config overrides that select a custom provider for a model, or {}
 * for a model the default provider serves.
 *
 * @param {unknown} model the selected model id
 * @returns {object} config overrides
 */
export function codexProviderOverrides(model) {
  return { ...deepseekConfigOverrides(model), ...abliterationConfigOverrides(model) };
}

/**
 * The provider id a model's thread is bound to ('default' for Codex's own).
 *
 * @param {unknown} model the selected model id
 * @returns {string} the provider id
 */
export function codexProviderId(model) {
  return codexProviderOverrides(model).model_provider || 'default';
}

/**
 * Whether a model is restricted: it has had its refusals removed, so it is
 * kept away from the sessions where a compliant model can do most harm.
 *
 * @param {unknown} model the selected model id
 * @returns {boolean} true for a restricted model
 */
export function isRestrictedModel(model) {
  return isAbliterationModel(model);
}

/**
 * Why a restricted model may not run here, or null when it may. The
 * Coordinator acts across every session and box, and a turn another person
 * starts carries their words: neither runs on a model with no refusals.
 *
 * @param {unknown} model the model the turn would run on
 * @param {{coordinator?: boolean, guest?: boolean, appServer?: boolean}} where the kind of session or turn, and its transport
 * @returns {string|null} the reason, or null
 */
export function restrictedModelRefusal(model, { coordinator = false, guest = false, appServer = true } = {}) {
  if (!isRestrictedModel(model)) return null;
  if (coordinator) return `${model} has its refusals removed and cannot run the Coordinator. Pick another model.`;
  if (appServer === false) return `${model} needs the Codex app-server transport, which this bridge is not using. Pick another model.`;
  if (guest) return `this session's model (${model}) has its refusals removed, and such a model does not take turns another person starts`;
  return null;
}

/**
 * The model a session may start on: the chosen one, or undefined (the config
 * default) when it is restricted and this kind of session may not run it.
 *
 * @param {string|null|undefined} model the named, persisted or default model
 * @param {{coordinator?: boolean, appServer?: boolean}} where the kind of session and its transport
 * @returns {string|null|undefined} the model to start with
 */
export function startableCodexModel(model, where = {}) {
  return restrictedModelRefusal(model, where) ? undefined : model;
}

/**
 * A Codex session's env with the provider keys settled: every configured key
 * is added so a later model switch can authenticate. A Coordinator, and any
 * session on the legacy exec transport, never runs a restricted model, so
 * that provider's key and key-file variables are taken out of its env,
 * including ones inherited from the bridge's own environment. Without the key
 * no thread can reach the provider, whatever model a resumed thread remembers.
 *
 * @param {Record<string, string|undefined>} env the session env built so far
 * @param {{coordinator?: boolean, appServer?: boolean, baseEnv?: Record<string, string|undefined>}} where the kind of session, its transport, and where keys are read from
 * @returns {Record<string, string|undefined>} a new env object
 */
export function withCodexProviderKeys(env, { coordinator = false, appServer = true, baseEnv = process.env } = {}) {
  const out = { ...env, ...deepseekKeyEnv(baseEnv) };
  if (coordinator || !appServer) {
    for (const key of ABLITERATION_ENV_NAMES) delete out[key];
    return out;
  }
  return { ...out, ...abliterationKeyEnv(baseEnv) };
}

/**
 * The extra picker options: each provider's models, only where its key is set.
 * No restricted model for the Coordinator, or on the legacy exec transport,
 * which cannot select a provider per session.
 *
 * @param {Record<string, string|undefined>} baseEnv the environment to read
 * @param {{coordinator?: boolean, appServer?: boolean}} where the kind of session and its transport
 * @returns {Array<{value: string, label: string}>} the options
 */
export function codexProviderModelOptions(baseEnv = process.env, { coordinator = false, appServer = true } = {}) {
  return [...deepseekModelOptions(baseEnv), ...(coordinator || !appServer ? [] : abliterationModelOptions(baseEnv))];
}
