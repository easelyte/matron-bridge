import { expect, it, vi } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';

// HEAD's lib/redact.js, run with a fixed process marker key and no policy.
// Only this test module fixes the random key, so even the marker bytes must
// match. Expected values are data, independent of the current implementation.
vi.mock('node:crypto', async importOriginal => ({
  ...await importOriginal(), randomBytes: n => Buffer.alloc(n, 7),
}));

const pemLabel = ['PRIVATE', 'KEY'].join(' ');
const frozen = [
  ["", ""],
  [" ", " "],
  ["Build: token=abc12345 do the thing", "Build: token=abc12345 do the thing"],
  ["?token= abc12345", "?token= [REDACTED:secret-key:4b25ee25]"],
  ["?token=", "?token=[REDACTED:secret-key:9dac6a74]"],
  ["TOKEN=", "TOKEN=[REDACTED:secret-key:9dac6a74]"],
  ["token=", "token=[REDACTED:secret-key:9dac6a74]"],
  ["list: a=b, token=c; x=1", "list: a=b, token=[REDACTED:secret-key:39f316f7]; x=1"],
  ["https://example.com/?token=demo&v=1", "https://example.com/?token=demo&v=1"],
  ["https://example.com/?next=1&token=d", "https://example.com/?next=1&token=d"],
  ["https://sample:demo@example.com/", "https://sample:demo@example.com/"],
  ["demo (/secret?token=sample-only)", "demo (/secret?token=[REDACTED:secret-key:87bf3ee9]"],
  ["token=\"two words\"", "token=\"[REDACTED:secret-key:cfcdde7a]\""],
  ["token=\"quoted\" remainder", "token=[REDACTED:secret-key:254bf03a]"],
  ["\"token\":\"a\", \"note\":\"b\"", "\"token\":\"[REDACTED:secret-key:4e7004be]\", \"note\":\"b\""],
  ["SESSION='quoted token'", "SESSION='[REDACTED:secret-key:3a4f02e8]'"],
  ["SESSION = word1 follow up", "SESSION = [REDACTED:secret-key:14aff0ac]"],
  ["a=1 TOKEN=x one two three", "a=1 TOKEN=x one two three"],
  ["Progress: session: editing the release notes", "Progress: session: editing the release notes"],
  ["Next session: 14:30-15:30 UTC", "Next session: [REDACTED:secret-key:dc741bdd]"],
  ["Authorization: Basic test-value", "Authorization: [REDACTED:secret-key:24adff41]"],
  ["auth: Bearer a field", "auth: [REDACTED:secret-key:4a96a5d7]"],
  ["secret: test=value", "secret: [REDACTED:secret-key:c7805676]"],
  ["unset TOKEN=", "unset TOKEN=[REDACTED:secret-key:9dac6a74]"],
  ["plain session: 2026-10-12 17:20", "plain session: [REDACTED:secret-key:5518fd81]"],
  ["project_key: 10", "project_key: [REDACTED:secret-key:1321b4f8]"],
  ["API_KEY=opaque; other=ok", "API_KEY=[REDACTED:secret-key:a0b56a24]; other=ok"],
  ["key=value", "key=value"],
  ["token=first\u0000token=second", "token=[REDACTED:secret-key:0ce52d3f]\u0000token=[REDACTED:secret-key:49b32cd4]"],
  ["password=one\r\nAUTH=two\r\n", "password=[REDACTED:secret-key:49040a3b]\r\nAUTH=[REDACTED:secret-key:af605c25]\r\n"],
  ["secret: |\n  a\n  b\n\nsafe: c", "secret: [REDACTED:secret-key:3305d81f]\nsafe: c"],
  ["--password 'value with spaces' ready", "--password '[REDACTED:secret-key:28a73ce3]' ready"],
  ["curl --api-key=demo --session here", "curl --api-key=[REDACTED:secret-key:9ea0c84a] --session [REDACTED:secret-key:85614b80]"],
  ["not --username hint", "not --username hint"],
  ["token=\"a\\\"b\"", "token=\"[REDACTED:secret-key:31a63397]\""],
  ["mixed 🍀\n token: hidden.\n", "mixed 🍀\n token: [REDACTED:secret-key:18fb4616]\n"],
  [`-----BEGIN ${pemLabel}-----\nsample\n-----END ${pemLabel}-----`, "[REDACTED:private-key-pem:fb033b3c]"],
  ["flag: true, cookie: sid=x; y=z", "flag: true, cookie: [REDACTED:secret-key:0fd6fcf7]; y=z"],
  ["--api-key=", "--api-key="],
  ["?token=val#ok", "?token=[REDACTED:secret-key:febcf4ba]"],
  ["source: https://example.com?token=abc", "source: https://example.com?token=abc"],
  ["session:reset_clock", "session:[REDACTED:secret-key:370bfc68]"],
  ["Progress: session: 85%", "Progress: session: 85%"],
  ["secret.ts: good value", "secret.ts: [REDACTED:secret-key:5d7269d6]"],
  ["password: four words make up", "password: [REDACTED:secret-key:c3a1afbd]"],
  ["yaml:\n  secret: \"first\"\n  ok: yes", "yaml:\n  secret: \"[REDACTED:secret-key:0ce52d3f]\"\n  ok: yes"],
  ["\tSECRET\t=\twords\t", "\tSECRET\t=\t[REDACTED:secret-key:7f0aca69]"],
  ["a=1;token=demo;other=same", "a=1;token=[REDACTED:secret-key:9ea0c84a];other=same"],
  ["Cookie: local=1; second=2", "Cookie: [REDACTED:secret-key:7aa17890]; second=2"],
  ["label: token: longvalue", "label: token: longvalue"],
  ["auth: Basic here", "auth: [REDACTED:secret-key:b9b8c59b]"],
  ["[token]: value", "[token]: value"],
  ["tools --session sample,more", "tools --session [REDACTED:secret-key:0b706de6]"],
  ["{\"session\":\"ordinary\",\"password\":\"one two\",\"title\":\"ok\"}", "{\"session\":\"[REDACTED:secret-key:f2271e40]\",\"password\":\"[REDACTED:secret-key:dd6f9f22]\",\"title\":\"ok\"}"],
  ["session: \"one\" plus two", "session: [REDACTED:secret-key:09c795cc]"],
  ["token: 019210aa-bcde-7000-a123-123456789abc", "token: [REDACTED:secret-key:8e649540]"],
  ["my_session: running", "my_session: running"],
  ["Contact: https://example.com", "Contact: https://example.com"],
  ["why: plain\n\nsecret: value\n", "why: plain\n\nsecret: [REDACTED:secret-key:1a275ea7]\n"],
];

const publish = createPublishRedactor({ env: {} });
it.each(frozen)('matches the frozen session output for case %#', (input, expected) => {
  expect(publish(input)).toBe(expected);
});
