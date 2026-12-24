import { readFileSync } from 'node:fs';

// Abliteration support: run the Codex agent against abliteration.ai's
// OpenAI-compatible endpoint. Like DeepSeek (lib/deepseek-provider.js), Codex
// reaches it as a custom model provider (base_url + env_key) over the Responses
// API, so a session whose model is one of these ids keeps Matron's sandboxing,
// tools and tracker. This module is the one place that knows the provider.
//
// These models have had their refusals removed. A session that runs one is
// more willing to follow whatever it reads, so they are "restricted": never
// offered to or run by the Coordinator, and never used for a turn another
// person starts (lib/codex-providers.js restrictedModelRefusal). Enable them
// only on a box that holds no production credentials.

export const ABLITERATION_BASE_URL = 'https://api.abliteration.ai/v1';
export const ABLITERATION_ENV_KEY = 'ABLITERATION_API_KEY';
// A box can point at a key file instead of putting the key in the bridge env.
export const ABLITERATION_KEY_FILE_ENV = 'ABLITERATION_API_KEY_FILE';
export const ABLITERATION_WIRE_API = 'responses';
export const ABLITERATION_PROVIDER_ID = 'abliteration';

// The models offered in Matron, by the provider's id. Kept short and current on
// purpose; `label` is what the picker shows.
export const ABLITERATION_MODELS = [
  { value: 'arlen-1', label: 'Abliteration Arlen 1' },
  { value: 'abliterated-model-large-v2', label: 'Abliterated Large v2' },
  { value: 'abliterated-model-large-flash-v2', label: 'Abliterated Large Flash v2' },
  { value: 'abliterated-model', label: 'Abliterated' },
];

const ABLITERATION_IDS = new Set(ABLITERATION_MODELS.map(m => m.value));

/**
 * Whether a model id is one of the abliterated models Matron offers.
 *
 * @param {unknown} model the selected model id
 * @returns {boolean} true for a known id
 */
export function isAbliterationModel(model) {
  return typeof model === 'string' && ABLITERATION_IDS.has(model);
}

/**
 * The Codex config overrides that make a session talk to abliteration.ai for
 * one of its models. Empty for any other model.
 *
 * @param {unknown} model the selected model id
 * @returns {object} the config overrides, or {} for another model
 */
export function abliterationConfigOverrides(model) {
  if (!isAbliterationModel(model)) return {};
  return {
    // Codex offers its hosted web search tool by default, and the provider
    // answers 403 to any request that carries it unless web search has been
    // switched on for the account. Searches there also leave the provider's
    // no-retention path, so keep the tool off.
    web_search: 'disabled',
    model_provider: ABLITERATION_PROVIDER_ID,
    model_providers: {
      [ABLITERATION_PROVIDER_ID]: {
        name: 'Abliteration',
        base_url: ABLITERATION_BASE_URL,
        env_key: ABLITERATION_ENV_KEY,
        wire_api: ABLITERATION_WIRE_API,
      },
    },
  };
}

/**
 * The API key, from the env var, else from the file named by
 * ABLITERATION_API_KEY_FILE. Never logged; returned only to place in a
 * session's env for Codex to read.
 *
 * @param {Record<string, string|undefined>} baseEnv the environment to read
 * @returns {string|null} the key, trimmed, or null when none is configured
 */
export function abliterationApiKey(baseEnv = process.env) {
  const direct = baseEnv?.[ABLITERATION_ENV_KEY];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  const file = baseEnv?.[ABLITERATION_KEY_FILE_ENV];
  if (typeof file === 'string' && file.trim() !== '') {
    try {
      const value = readFileSync(file.trim(), 'utf8').trim();
      if (value !== '') return value;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Whether these models can be offered on this box at all: a key is configured.
 *
 * @param {Record<string, string|undefined>} baseEnv the environment to read
 * @returns {boolean} true when a key is available
 */
export function abliterationAvailable(baseEnv = process.env) {
  return abliterationApiKey(baseEnv) !== null;
}

/**
 * The env to add to a Codex session so Codex can read env_key. Placed whenever
 * a key is configured on the box (the app-server child's env is fixed when it
 * spawns, so a mid-session switch onto one of these models still works).
 *
 * @param {Record<string, string|undefined>} baseEnv the environment to read
 * @returns {Record<string, string>} env additions, or {}
 */
export function abliterationKeyEnv(baseEnv = process.env) {
  const key = abliterationApiKey(baseEnv);
  return key ? { [ABLITERATION_ENV_KEY]: key } : {};
}

/**
 * The model options for the picker, or [] when no key is configured on this box.
 *
 * @param {Record<string, string|undefined>} baseEnv the environment to read
 * @returns {Array<{value: string, label: string}>} the options
 */
export function abliterationModelOptions(baseEnv = process.env) {
  return abliterationAvailable(baseEnv) ? ABLITERATION_MODELS.map(m => ({ ...m })) : [];
}
