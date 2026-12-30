// Recognizable provider-issued token shapes can occur anywhere in prose,
// without a label. Prefixes and alphabets are public formats; fixtures are fake.
const TOKEN_SOURCE = String.raw`(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)`;
const TOKEN = new RegExp(TOKEN_SOURCE, 'g');
const CONTAINS_TOKEN = new RegExp(TOKEN_SOURCE);

export function containsKnownSecret(text) {
  return CONTAINS_TOKEN.test(text);
}

export function redactKnownSecrets(text, secretMarker) {
  return text.replace(TOKEN, value => `[REDACTED:known-token:${secretMarker(value)}]`);
}
