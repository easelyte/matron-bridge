import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { boundaryRegressionCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

describe.each([false, true])('credential boundaries (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(boundaryRegressionCases)('protects $label', ({ text, secrets = [STRUCTURED_SECRET] }) => {
    const safe = redact(text);
    for (const value of secrets) expect(safe).not.toContain(value);
    if (!text.startsWith('{') && text.includes('ordinary next line')) expect(safe).toContain('ordinary next line');
    if (text.startsWith('{')) expect(JSON.parse(safe).next).toBe('outer ordinary');
  });
  it('preserves a JSON document after an enclosing assignment ends', () => {
    const safe = redact('PASSWORD=before[123]TailFixture99\n{"next":"ordinary"}');
    expect(safe).not.toMatch(/before|TailFixture99/);
    expect(safe).toContain('\n{"next":"ordinary"}');
  });
  it('preserves prose separated from an attached quoted-value suffix', () => {
    const text = '"password:" "prefix"FixtureSecret99 ordinary trailing prose';
    const safe = redact(text);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    expect(safe).toContain(' ordinary trailing prose');
  });
  it('preserves prose after a complete attached quoted suffix', () => {
    const text = `"password:" "prefix"'Fixture Secret99' ordinary trailing prose`;
    const safe = redact(text);
    expect(safe).not.toContain('Secret99');
    expect(safe).toContain(' ordinary trailing prose');
  });
  it.each(['"prefix ', "'prefix "])(
    'retains nested field checks inside an enclosing quoted assignment %s', prefix => {
      const text = `password: ${prefix}[{"note":{}},{"to\\u006ben":"FixtureSecret99"}]`;
      const safe = redact(text + '\n{"next":"ordinary"}');
      expect(safe).not.toContain('FixtureSecret99');
      expect(safe).toContain('ordinary');
    });
  it.each(["Here's a command: ", "A stray ' before\n", 'A stray " before\n'])(
    'checks adjacent header values after %s', prefix => {
      for (const option of ['-H ', '-H', '--header=', '--header   ', "'-H' ", '"--header" ',
        "'-''H' ", '-sSH', '-H=', "'-H='", '-sSH=', '-H\n', '--header\r\n', '-H \\\n  ', "'--header='"]) {
        const text = `${prefix}curl ${option}'Authorization:'fixtureletters https://example.com/`;
        const safe = redact(text);
        expect(safe).not.toContain('fixtureletters');
        expect(safe).toContain('https://example.com/');
      }
    });
  it.each(["'Authorization:'FixtureSecret99", "'Authorization: Bearer 'FixtureSecret99", "'Authorization: Bearer 'Fixture'Joined99'", '"Cookie: sid="FixtureSecret99', "'Authorization: Digest 'Fixture\"Joined99\""])(
    'checks the complete header word %s', header => {
      const safe = redact(`curl -H ${header} https://example.com/`);
      expect(safe).not.toMatch(/Fixture|Joined99/);
      expect(safe).toMatch(/['"] https:\/\/example\.com\/$/);
    });
  it('bounds repeated fragments inside one credential', () => {
    const text = 'PASSWORD=prefix' + '[123]TailFixture99'.repeat(1000);
    let safe;
    try { safe = redact(text); }
    catch (error) { expect(error.message).toMatch(/work limit/); return; }
    expect(safe).not.toContain('TailFixture99');
  });
});

it.each(['token', 'password', 'secret'])('keeps chat strict for a quoted %s passphrase label', key => {
  const redact = createPublishRedactor({ env: {} });
  for (const quote of ['', '"']) {
    const text = `"${key}:" ${quote}ordinary fixture phrase${quote}`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      expect(redact(input)).not.toContain('ordinary fixture phrase');
    }
  }
});

it.each(["'", '"'])('bounds a quoted-label chat tail at its own line %s', quote => {
  const redact = createPublishRedactor({ env: {} });
  const text = `${quote}Authorization:${quote} ${quote}Bearer${quote} ${STRUCTURED_SECRET}\nordinary next line`;
  const safe = redact(text);
  expect(safe).not.toContain(STRUCTURED_SECRET);
  expect(safe).toContain('\nordinary next line');
});

it('keeps a complete quoted chat value separate from the next line', () => {
  const text = `"password:" "${STRUCTURED_SECRET}" \t\nordinary next line`;
  const safe = createPublishRedactor({ env: {} })(text);
  expect(safe).not.toContain(STRUCTURED_SECRET);
  expect(safe).toContain('\nordinary next line');
});

it('keeps room prose after an ordinary quoted session label value', () => {
  const text = '"session:" "planning" notes follow';
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});

it.each(['Cookie: the banner\nnow closes on tap', 'Session: the fix is done\nall tests pass', 'Auth: the design\nis ready'])(
  'keeps ordinary encoded multiline room prose %s', text => {
    const redact = createPublishRedactor({ env: {}, roomText: true });
    for (let depth = 0; depth < 2; depth++) {
      text = JSON.stringify({ body: text, next: 'outer ordinary' });
      expect(redact(text)).toBe(text);
    }
  });

it.each(['session', 'auth', 'cookie'])('preserves an ordinary attached path after quoted %s prose', key => {
  const redact = createPublishRedactor({ env: {}, roomText: true });
  const text = `"${key}:" "prefix"src${'\\'.repeat(4)}lib${'\\'.repeat(4)}file.js`;
  for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
});
