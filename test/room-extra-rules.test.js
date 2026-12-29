import { describe, expect, it } from 'vitest';
import { createOutboundRedactor } from '../lib/outbound-redaction.js';
import { createPublishRedactor } from '../lib/redact.js';

const room = createOutboundRedactor({ env: {} });
const value = ['demo', 'Proof', '42'].join('');
const displayed = text => text.replace(/\[REDACTED:secret-key:[a-f0-9]{8}\]/g, '<mask>');
const masked = text => displayed(room(text));

describe('cookie headers', () => {
  it.each(['Cookie', 'Set-Cookie'])('checks every %s pair', key => {
    expect(masked(`${key}: theme=light; sid=x; locale=en; other=${value}; connect.sid=y; Secure; HttpOnly`))
      .toBe(`${key}: theme=light; sid=<mask>; locale=en; other=<mask>; connect.sid=<mask>; Secure; HttpOnly`);
    expect(masked(`${key}: theme=light; Secure; sid="x"; Path=/`)).toBe(`${key}: theme=light; Secure; sid="<mask>"; Path=/`);
  });

  it.each(['sess', 'session', 'auth', 'token', 'jwt', 'csrf', 'sessionid', 'PHPSESSID'])('masks a later %s cookie', name => {
    expect(masked(`Cookie: theme=light; ${name}=x; Path=/`)).toBe(`Cookie: theme=light; ${name}=<mask>; Path=/`);
  });

  it('stays inside its own string and leaves plain cookies alone', () => {
    expect(masked(JSON.stringify({ note: `Cookie: a=b; sid=${value}`, next: 'ordinary; x=1' })))
      .toBe('{"note":"Cookie: a=b; sid=<mask>","next":"ordinary; x=1"}');
    const plain = 'session: 5 PM, auth: done, Cookie: theme=light; locale=en';
    expect(room(plain)).toBe(plain);
  });
});

describe('authorization headers', () => {
  const digest = `Digest username="demo", response="${value}", nonce="tail"`;

  it.each(['Token', 'Digest', 'ApiKey', 'AWS4-HMAC-SHA256', 'Custom'])('masks a %s header past its first comma', scheme => {
    for (const key of ['Authorization', 'Proxy-Authorization', 'Bearer']) {
      const text = `${key}: ${scheme} a=b, extra=${value}`;
      expect(masked(`${text}\nnext`)).toBe(`${key}: <mask>\nnext`);
      expect(masked(JSON.stringify({ [key]: `${scheme} a=b, extra=${value}`, other: 1 }))).toBe(JSON.stringify({ [key]: '<mask>', other: 1 }));
    }
  });

  it('keeps quoted fields inside the header and stops at the enclosing quote', () => {
    expect(masked(`Authorization: ${digest}\nnext`)).toBe('Authorization: <mask>\nnext');
    expect(masked(`curl -H 'Authorization: ${digest}' -v`)).toBe("curl -H 'Authorization: <mask>' -v");
    expect(masked(`curl -H "Authorization: ${digest}" -v`)).toBe('curl -H "Authorization: <mask>" -v');
    expect(masked(JSON.stringify({ cmd: `Authorization: ${digest}\nnext`, keep: 'yes' }))).toBe('{"cmd":"Authorization: <mask>\\nnext","keep":"yes"}');
  });
});

describe('curl logins', () => {
  it.each([
    [`curl -u bob:${value} https://host.example`, 'curl -u <mask> https://host.example'],
    [`curl --user bob:${value} https://host.example`, 'curl --user <mask> https://host.example'],
    [`curl --user "bob:${value}" x`, 'curl --user "<mask>" x'],
    [`\`curl -u bob:${value}\` then`, '`curl -u <mask>` then'],
    [JSON.stringify({ cmd: `curl -u "bob:${value}" x`, y: 'z' }), '{"cmd":"curl -u \\"<mask>\\" x","y":"z"}'],
  ])('masks the login in %s', (text, expected) => expect(masked(text)).toBe(expected));

  it.each(['docker run --user 1000:1000 app', 'docker run -u 1000:1000 app', 'chown --user app:staff', 'git push -u origin'])(
    'keeps %s', text => expect(room(text)).toBe(text));
});

describe('further credential names', () => {
  it.each(['passphrase', 'pwd', 'DB_PWD', 'API key', 'private key', 'access key', 'dbToken', 'clientSecret', 'accessToken', 'privatekey', 'accesskey'])('masks %s', key => {
    expect(masked(`${key}: ${value}`)).toBe(`${key}: <mask>`);
    expect(masked(`${key}="${value}" next`)).toBe(`${key}="<mask>" next`);
    expect(masked(`**${key}:** ${value}`)).toBe(`**${key}:** <mask>`);
    expect(masked(JSON.stringify({ [key]: value, next: 'ordinary' }))).toBe(JSON.stringify({ [key]: '<mask>', next: 'ordinary' }));
  });

  it.each(['sid', 'connect.sid', 'jsessionid', 'PHPSESSID'])('masks %s only when its value looks like a credential', key => {
    expect(masked(`${key}=${value}`)).toBe(`${key}=<mask>`);
    expect(room(`${key}: pending`)).toBe(`${key}: pending`);
  });

  it('covers the rest of an unbroken token after a comma, semicolon or brace', () => {
    for (const mark of [',', ';', '}']) expect(room(`token: ab${mark}${value}`)).not.toContain(value);
    expect(masked('https://app.example/?pwd=x&view=all')).toBe('https://app.example/?pwd=<mask>&view=all');
  });
});

describe('quoted labels', () => {
  it.each(['"clientSecret:" names it, and the rest, too', "'API key:' is what we call it, fine", '`pwd:` is a label; next',
    '"Authorization:" is a label, and this = that; stays "too"', 'The "our clientSecret:" is ready, "ok"'])(
    'does not swallow the text after %s', text => expect(room(text)).toBe(text));

  it('still masks a credential right after a quoted label', () => {
    expect(masked(`"clientSecret:" ${value} then`)).toBe('"clientSecret:" <mask> then');
    expect(masked(`"API key:" ${value}, then more`)).toBe('"API key:" <mask>, then more');
    expect(room(`"Authorization:" Digest a="b", response="${value}"`)).not.toContain(value);
  });

  it('lets a stray quote mask no more than the rest of its own line', () => {
    for (const quote of ['"', "'"]) {
      const rest = `\nThe next line is ${quote}ordinary${quote}`;
      expect(masked(`pwd:${quote} stray${rest}`)).toBe(`pwd:${quote}<mask>${rest}`);
    }
  });
});

it('applies to room text only', () => {
  for (const text of [`clientSecret: ${value}`, `curl -u bob:${value}`, `Cookie: a=b; sid=${value}`]) {
    expect(createPublishRedactor({ env: {} })(text)).toContain(value);
  }
});

it('masks whole private keys and keeps the text around them', () => {
  const label = ['PRIVATE', 'KEY'].join(' ');
  const key = kind => ['-----BEGIN ' + kind + label + '-----', value, '-----END ' + kind + label + '-----'].join('\n');
  expect(room(`before\n${key('')}\nbetween\n${key('RSA ')}\nafter`))
    .toMatch(/^before\n\[REDACTED:private-key-pem:[a-f0-9]{8}\]\nbetween\n\[REDACTED:private-key-pem:[a-f0-9]{8}\]\nafter$/);
});

describe('bounded scans', () => {
  const size = 200 * 1024;
  it.each(['Cookie: a=b; ', 'Cookie: ', 'Authorization: see [', 'Authorization: "a', '"Authorization:" ', 'curl -u x ', 'curl -u "x:',
    'clientSecret:"a ', 'clientSecret:x,', 'api key: x ', 'sid=a', '&token=a', '\\', '\\"', '`', '"', 'a_', '-u "a:b', '-----BEGIN PRIVATE KEY-----\n'])('checks a 200 KiB run of %s quickly', word => {
    const text = word.repeat(Math.ceil(size / word.length)).slice(0, size);
    const start = performance.now();
    room(text);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
