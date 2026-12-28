import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { guardSend } from '../lib/outbound-text.js';

const defaults = createPublishRedactor({ env: {} });
const prose = createPublishRedactor({ env: {}, prose: true });
const marker = /\[REDACTED:secret-key:[a-f0-9]{8}\]/g;
const displayed = text => text.replace(marker, '<mask>');

// The last column pins the original publish behaviour on the very same text.
const coordination = [
  ['For the mobile session: Sam accepts the floating tab bar', 'For the mobile session: <mask>'],
  ['on a project and a session: pick a contact, then Read', 'on a project and a session: <mask>, then Read'],
  ['- New session: one status dot per box', '- New session: <mask>'],
  ['field (`session:percent`, `week_all:resets_at`)', 'field (`session:<mask>, `week_all:resets_at`)'],
  ['its own `session:resets_at` field time', 'its own `session:<mask>'],
  ['from PasswordReset.tsx and password-rules.ts: request, then the neutral reply', 'from PasswordReset.tsx and password-rules.ts: <mask>, then the neutral reply'],
  ['VIEWER_SECRET_CORS_ORIGINS=https://app.example added', 'VIEWER_SECRET_CORS_ORIGINS=<mask>'],
  ['session: ../build-v2/output ready', 'session: <mask>'],
  ['Next session: 14:30-15:30 UTC', 'Next session: <mask>'],
  ['session: docs/session-v2.md looks right', 'session: <mask>'],
  ['Session: NextSteps.tsx is ready', 'Session: <mask>'],
  ['session: https://example.com/pull/42?tab=files', 'session: <mask>'],
];

const seed = ['demo', 'Proof', '42'].join('');
const hex = Buffer.from(seed.repeat(2)).toString('hex').padEnd(40, 'a');
const base64 = Buffer.from(seed.repeat(2)).toString('base64');
const shortMixed = ['a', 'Bc', 'Defgh'].join('');
const shortDigit = 'a'.repeat(7) + '1';
const words = ['correct', 'horse', 'battery', 'staple'].join(' ');
const end = ' Please review the change.';
const credentials = [
  [`session: ${'a'.repeat(40)}${end}`, 'session: <mask>' + end, 'session: <mask>'],
  [`token: ${hex}${end}`, 'token: <mask>' + end, 'token: <mask>'],
  [`session: ${base64.slice(0, 7)}/${base64.slice(8)}${end}`, 'session: <mask>' + end, 'session: <mask>'],
  [`session=${base64}${end}`, 'session=<mask>' + end, 'session=<mask>'],
  [['API', 'KEY'].join('_') + '=' + 'a'.repeat(6) + end, 'API_KEY=<mask>' + end, 'API_KEY=<mask>'],
  [`password: ${words}`, 'password: <mask>', 'password: <mask>'],
  [`DB_PASSWORD=${words}`, 'DB_PASSWORD=<mask>', 'DB_PASSWORD=<mask>'],
  [`Authorization: Bearer ${seed}`, 'Authorization: <mask>', 'Authorization: <mask>'],
  [`auth: Basic ${base64}${end}`, 'auth: Basic <mask>' + end, 'auth: <mask>'],
  [`token: Bearer ${seed}${end}`, 'token: <mask>' + end, 'token: <mask>'],
  [`demo (/secret?token=${seed})`, 'demo (/secret?token=<mask>', 'demo (/secret?token=<mask>'],
  [`https://example.com/?token=${seed}&tab=files${end}`, 'https://example.com/?token=<mask>&tab=files' + end, null],
  [`https://demo:${seed}@example.com/files${end}`, 'https://<mask>@example.com/files' + end, `https://demo:${seed}@example.com/files${end}`],
  [`token: ${shortMixed}.${end}`, 'token: <mask>' + end, 'token: <mask>'],
  [`session: ${'a'.repeat(7)}-${'b'.repeat(8)}${end}`, 'session: <mask>' + end, 'session: <mask>'],
  [`token: ${shortDigit}, session: ${hex}.${end}`, 'token: <mask> session: <mask>.' + end, 'token: <mask>, session: <mask>'],
];

describe('prose mode for outbound text', () => {
  it.each(coordination)('keeps %s byte for byte', (message) => {
    expect(prose(message)).toBe(message);
  });

  it.each(credentials)('masks only the credential in case %#', (message, expected) => {
    expect(displayed(prose(message))).toBe(expected);
  });

  it.each([...coordination, ...credentials])('keeps default publish semantics in case %#', (...row) => {
    expect(displayed(defaults(row[0]))).toBe(row.at(-1) ?? row[0]);
  });

  it('keeps passphrase words together even with lower-case keys or compound names', () => {
    for (const key of ['password', 'passwd', 'passphrase', 'db_passphrase', 'db-password', 'DB_PASSWD']) {
      expect(displayed(prose(key + ': ' + words))).toBe(key + ': <mask>');
    }
  });

  it('keeps explicit query credentials covered even with short values', () => {
    const query = ['token', ['mock', 'secret', 'request'].join('-')].join('=');
    expect(displayed(prose('demo (/secret?' + query + ')'))).toBe('demo (/secret?token=<mask>');
    expect(prose('https://example.com/?token=' + seed.slice(0, 3))).toContain('[REDACTED');
  });

  it('retains the existing quoted, PEM, header, CLI and operator checks', () => {
    const redact = createPublishRedactor({
      prose: true, configPath: '/fixture/policy',
      readFileSyncFn: () => 'patterns:\n  - name: fixture\n    regex: "demoProof[0-9]+"',
    });
    const label = ['PRIVATE', 'KEY'].join(' ');
    for (const input of [
      `token: "ordinary words"`, `Authorization: Basic ${seed}`,
      ['-----BEGIN ' + label + '-----', seed, '-----END ' + label + '-----'].join('\n'),
      'tool --api-key=' + seed,
    ]) expect(redact(input)).toBe(defaults(input));
    expect(redact('session: review ' + seed + end)).toContain('[REDACTED:fixture:');
  });

  it('uses prose mode at the sending boundary', async () => {
    const send = guardSend(['message'], async data => ({ status: 200, body: data }));
    const message = coordination.map(([text]) => text).join('\r\n');
    expect((await send({ message })).body).toEqual({ message });
    const sent = await send({ message: credentials[0][0] });
    expect(displayed(sent.body.message)).toBe(credentials[0][1]);
    expect(sent.body.masked).toMatch(/secret.*masked/);
  });
});

describe('explicit assignments in room messages', () => {
  it.each(['a', 'b'.repeat(26), seed + '|tail', seed + '!', seed + '.)', seed + '---', 'a'.repeat(7) + '=', 'red|blue', 'a'.repeat(3) + '/x', seed + ','])('covers the entire attached value %# and keeps the following sentence', token => {
    for (const key of ['token', 'secret', 'API_KEY']) {
      const input = key + '=' + token + end;
      expect(displayed(prose(input))).toBe(key + '=<mask>' + end);
    }
  });

  it.each(["session='short'", 'session: "17:00Z-18:00Z"', 'session=', 'TOKEN=  ', 'token:\n', '?token=', 'https://example.com/?token=&page=1', 'TOKEN=https://app.example/build-2'])('keeps empty or non-credential %s', text => {
    expect(prose(text)).toBe(text);
  });

  it.each(['password', 'passwd', 'passphrase', 'pwd', 'DB_PWD', 'secret', 'token', 'API KEY', 'api_key', 'private-key', 'access_key', 'credential', 'bearer', 'authorization', 'dbToken', 'project_key', 'secret-sheet'])('checks explicit %s in prose and URL queries', key => {
    for (const token of ['a', 'one|two|three', './file.txt', 'short_name', seed + '/suffix!', '14:30-15:30']) {
      expect(displayed(prose(key + ': ' + token))).toBe(key + ': <mask>');
      const query = 'https://app.example/?' + key.replace(' ', '_') + '=';
      expect(displayed(prose(query + token + '&view=all'))).toBe(query + '<mask>&view=all');
    }
  });

  it.each(['session', 'auth', 'cookie'])('uses the same prose test for ambiguous %s with either separator', key => {
    for (const separator of ['=', ': ', '?']) {
      const field = separator === '?' ? '?' + key + '=' : key + separator;
      for (const text of ['x', 'one|two|three', 'lower_case', '123456', '15:00Z-16:00Z']) {
        expect(prose(field + text)).toBe(field + text);
      }
      expect(displayed(prose(field + seed))).toBe(field + '<mask>');
    }
  });

  it('checks nested URL queries and userinfo and keeps a clean URL', () => {
    const url = 'https://app.example/build/?tab=1';
    expect(prose('token=' + url)).toBe('token=' + url);
    expect(prose('secret="' + url + '"')).toBe('secret="' + url + '"');
    expect(displayed(prose('token=' + url + '&secret=x'))).toBe('token=<mask>');
    expect(displayed(prose('token=' + url + '&secret= x'))).toBe('token=' + url + '&secret= <mask>');
    for (const text of ['token=' + url + '&secret=x', 'password=https://user@host.example', 'auth: ' + url + '&pwd=x']) {
      expect(prose(text)).toContain('[REDACTED');
    }
  });

  it('protects paths and punctuation as credentials even when they resemble files or ordinary identifiers', () => {
    for (const text of ['token: ./a/b.py!', 'access_key=field_name', 'db-password=hello; a,b', 'authToken:a|b|c', 'db.private.key=repo/src/a.txt']) {
      expect(displayed(prose(text))).toBe(text.slice(0, text.search(/[=:]/) + 1) + (text.includes(': ') ? ' ' : '') + '<mask>');
    }
    expect(prose('api-key.py: review the setup')).toBe('api-key.py: review the setup');
    expect(displayed(prose('token=https://user@host.example/files'))).toBe('token=<mask>');
  });

  it('keeps scanning after a complete link and masks the entire line without one', () => {
    const link = '[Build](https://app.example/build)';
    expect(displayed(prose('password="a" and more ' + link))).toBe('password=<mask> ' + link);
    const nested = '[Build](https://app.example/build(1))';
    expect(displayed(prose('pwd: review ' + nested))).toBe('pwd: <mask> ' + nested);
    expect(displayed(prose('pwd: several words ' + link + ' token=x'))).toBe('pwd: <mask> ' + link + ' token=<mask>');
    expect(displayed(prose('password=a,b; c} d [incomplete](x'))).toBe('password=<mask>');
  });

  it('handles a gap in a query value and leaves subsequent fields intact', () => {
    const text = 'https://example.com/?token= ' + seed + '!&page=1' + end;
    expect(displayed(prose(text))).toBe('https://example.com/?token= <mask>&page=1' + end);
  });

  it('checks nested labels and credentials following an explicit auth scheme', () => {
    expect(displayed(prose('Build:token=' + seed))).toBe('Build:token=<mask>');
    expect(displayed(prose('token=Bearer ' + seed + '!' + end))).toBe('token=<mask>' + end);
    expect(displayed(prose('token=Basic ' + seed + end))).toBe('token=<mask>' + end);
  });

  it('masks long runs even if they look like ordinary lower-case words', () => {
    const letters = 'a'.repeat(20);
    expect(displayed(prose('session: ' + letters + end))).toBe('session: <mask>' + end);
  });

  it.each(['15:00Z-16:00Z', '2026-12-28T15:00:00.000Z', '13:30+01:00–15:30+02:00', '2025-11-02T09:00:00.5-0500', '123456', 'v12.34.56-beta.5+build.8', '14:30-15:30', '14:30', '14:30:25Z', '2026-11-29', '2026-11-29T14:30:00Z', '12-15', '1000–2000', 'v1.23.456', '1.2.3-beta.1', '99.99999%', '#12345678'])('preserves ordinary session scheduling or status %s', when => {
    const text = 'Next session: ' + when + ' UTC';
    expect(prose(text)).toBe(text);
  });
});

describe('room credentials', () => {
  it.each(['Token', 'Digest', 'ApiKey', 'AWS4-HMAC-SHA256', 'Custom', 'Basic', 'Bearer', ''])('masks the complete %s header', scheme => {
    const value = [scheme, seed + ', extra=tail'].filter(Boolean).join(' ');
    for (const key of ['Authorization', 'Proxy-Authorization', 'Bearer']) {
      expect(displayed(prose(key + ': ' + value + '\nnext'))).toBe(key + ': <mask>\nnext');
      expect(displayed(prose(JSON.stringify({ [key]: value, other: 1 })))).toBe(JSON.stringify({ [key]: '<mask>', other: 1 }));
    }
  });

  it('resumes at header boundaries and checks later assignments', () => {
    for (const quote of ['"', "'", '`']) {
      const prefix = 'curl -H ' + quote + 'Authorization: ';
      expect(displayed(prose(prefix + 'token ' + seed + quote + ' -v'))).toBe(prefix + '<mask>' + quote + ' -v');
    }
    expect(displayed(prose("Authorization: 'token " + seed + "'\nnext"))).toBe("Authorization: '<mask>'\nnext");
    expect(displayed(prose('authorization: see [docs](https://example.org) token=x'))).toBe('authorization: <mask> [docs](https://example.org) token=<mask>');
  });

  it('keeps quoted scheme parameters inside the header and stops at the enclosing quote', () => {
    const digest = 'Digest username="demo", response="' + seed + '", nonce="tail"';
    expect(displayed(prose('Authorization: ' + digest + '\nnext'))).toBe('Authorization: <mask>\nnext');
    expect(displayed(prose("curl -H 'Authorization: " + digest + "' -v"))).toBe("curl -H 'Authorization: <mask>' -v");
    const json = JSON.stringify({ Authorization: digest, keep: true });
    expect(displayed(prose(json))).toBe('{"Authorization":"<mask>","keep":true}');
    expect(displayed(prose('Authorization: pending review\nnext'))).toBe('Authorization: <mask>\nnext');
  });

  it.each(['Cookie', 'Set-Cookie'])('checks every %s pair', key => {
    const line = key + ': theme=light; sid=x; locale=en; other=' + seed + '; connect.sid=y; Secure; HttpOnly';
    expect(displayed(prose(line))).toBe(key + ': theme=light; sid=<mask>; locale=en; other=<mask>; connect.sid=<mask>; Secure; HttpOnly');
    expect(displayed(prose(key + ': theme=light; Secure; sid="x"; Path=/'))).toBe(key + ': theme=light; Secure; sid="<mask>"; Path=/');
    for (const name of ['sess', 'session', 'auth', 'token', 'jwt', 'csrf', 'sessionid', 'PHPSESSID']) {
      const prefix = key + ': theme=light; ' + name + '=';
      expect(displayed(prose(prefix + 'x; Path=/'))).toBe(prefix + '<mask>; Path=/');
    }
  });

  it('covers curl logins and cookie strings, not container user ids', () => {
    const value = 'q7Zk29fLmXw8Tn4B';
    for (const text of [`curl --user bob:${value} https://host.example`, `curl --user "bob:${value}"`,
      `curl -b "theme=light; sid=${value}" https://host.example`, `connect.sid=${value}`]) {
      expect(prose(text)).not.toContain(value);
    }
    for (const text of ['docker run --user 1000:1000 app', 'docker run -u 1000:1000 app', 'chown --user app:staff',
      'sid: pending', 'session_id: 3f2b8c1e-0a4d-4a5e-9b7c-2d1e6f7a8b9c']) {
      expect(prose(text)).toBe(text);
    }
  });

  it.each(['X-Api-Key: ', 'X-Auth-Token: ', 'Private-Token: ', 'curl -u user:', 'curl --password '])('covers %s', prefix => {
    expect(prose(prefix + seed)).not.toContain(seed);
  });

  it('preserves ordinary labels', () => {
    const text = 'session: 5 PM, auth: done, Cookie: theme=light; locale=en';
    expect(prose(text)).toBe(text);
  });
});

describe('bounded send scans', () => {
  const size = 256 * 1024;
  const cases = [
    ['punctuation with final letter', 'token: ' + '!'.repeat(size - 8) + 'a'],
    ...[...'!?.)]\x60=:;|&+-_./\\\'",$ \t\r\n'].map(char => [JSON.stringify(char), char.repeat(size)]),
    ...['Cookie: a=b; ', 'Authorization: see [', 'curl -u x ', 'password=see [', 'session=https://host.example/?session=a&', 'token:', 'a=', 'api_key=', 'session: ', 'token=!', 'API_KEY=x ', 'token:"\\\\', '-----BEGIN PRIVATE KEY-----\n'].map(
      word => [JSON.stringify(word), word.repeat(Math.ceil(size / word.length)).slice(0, size)]),
  ];
  it.each(cases)('checks a 256 KiB run of %s under 500 ms', (_, message) => {
    const start = performance.now();
    const result = prose(message);
    const elapsed = performance.now() - start;
    expect(typeof result).toBe('string');
    expect(elapsed).toBeLessThan(500);
  });
});
