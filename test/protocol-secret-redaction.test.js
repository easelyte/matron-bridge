import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { redactProtocolSecrets } from '../lib/protocol-secret-redaction.js';
import { protocolRedactionCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

describe.each([false, true])('protocol secrets (room mode %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(protocolRedactionCases)('checks $label', ({ text, secrets = [STRUCTURED_SECRET] }) => {
    const safe = redact(text);
    for (const value of secrets) expect(safe).not.toContain(value);
    if (!text.startsWith('{') && text.includes('ordinary next line')) expect(safe).toContain('ordinary next line');
    if (text.startsWith('{')) expect(JSON.parse(safe).next).toBe('outer ordinary');
    const command = text.startsWith('{') ? JSON.parse(text).body : text;
    if (command.startsWith('curl ')) {
      const checkedCommand = text.startsWith('{') ? JSON.parse(safe).body : safe;
      expect(checkedCommand).toMatch(/ https:\/\/example\.com\/$/);
    }
  });
  it.each(['Authorization', 'Proxy-Authorization', 'Cookie', 'Set-Cookie'])('checks a JSON %s property', header => {
    const text = JSON.stringify({ [header]: `sid=${STRUCTURED_SECRET}; other=${STRUCTURED_SECRET}`, next: 'ordinary' });
    const safe = redact(text);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    expect(JSON.parse(safe).next).toBe('ordinary');
  });
  it('preserves a command and JSON fields around an embedded header', () => {
    const body = { message: `log Authorization: Digest response="${STRUCTURED_SECRET}"`, next: 'ordinary' };
    const safe = redact(`curl -d '${JSON.stringify(body)}' https://example.com/`);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    const parsed = JSON.parse(safe.slice(safe.indexOf("'") + 1, safe.lastIndexOf("'")));
    expect(parsed.next).toBe('ordinary');
    expect(safe).toContain('https://example.com/');
  });
  it('keeps a secret assignment around a JSON fragment protected', () => {
    const safe = redact('password: {"ordinary":"fixtureletters"}');
    expect(safe).not.toContain('fixtureletters');
  });
  it('handles line-continuation curl options', () => {
    const text = `curl \\\n  --ntlm \\\n  --user 'CORP\\alice:${STRUCTURED_SECRET}' https://example.com/`;
    expect(redact(text)).not.toContain(STRUCTURED_SECRET);
  });
  it.each(['Cookie: sid=', 'Authorization: "', 'Proxy-Authorization: '])(
    'bounds an earlier structured continuation before %s', following => {
      const prose = 'more words here\n'.repeat(40);
      const nextHeader = following + STRUCTURED_SECRET + (following.endsWith('"') ? '"' : '');
      const safe = JSON.parse(redact(JSON.stringify({ body: `Authorization: "abc" tail\n${prose}${nextHeader}`, next: 'ordinary' })));
      expect(safe.body).toContain(prose);
      expect(safe.body).toContain(following.split(':', 1)[0] + ':');
      expect(safe.body).not.toContain(STRUCTURED_SECRET);
      expect(safe.next).toBe('ordinary');
    });
  it('preserves unrelated commands', () => {
    const text = 'id -u\nprogram --user alice\ncurl -I https://example.com/';
    expect(redact(text)).toBe(text);
  });
  it.each(["'", '"'])('bounds complete quoted header values using %s', quote => {
    for (const text of [
      `Authorization: ${quote}${STRUCTURED_SECRET}${quote} \t\nordinary next line`,
      `curl -H ${quote}Authorization: ${STRUCTURED_SECRET}${quote} https://example.com/`,
      `curl -H Authorization:${quote}${STRUCTURED_SECRET}${quote} https://example.com/`,
    ]) {
      const safe = redact(text);
      expect(safe).not.toContain(STRUCTURED_SECRET);
      if (text.startsWith('curl')) expect(safe).toContain(' https://example.com/');
      else expect(safe).toContain('\nordinary next line');
    }
  });
  it.each(["'", '"'])('checks trailing content after a multiline quoted prefix %s', quote => {
    const text = `Authorization: ${quote}X\nY${quote} ${STRUCTURED_SECRET}\nordinary next line`;
    const safe = redact(text);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    expect(safe).toContain('\nordinary next line');
  });
  it.each(["'", '"'])('ends a complete scheme-prefixed header before an independent line %s', quote => {
    for (const lead of ['', 'curl -H ', 'curl --header ']) {
      const text = `${lead}Authorization: Bearer ${quote}X${quote}\n${STRUCTURED_SECRET}`;
      expect(redact(text)).toContain(`\n${STRUCTURED_SECRET}`);
    }
  });
  it.each(["'", '"'].flatMap(quote => [' ', '\t', ' \t '].map(gap => [quote, gap])))(
    'keeps the next line after a completed %s value and %j', (quote, gap) => {
      const later = `Result: ${quote}Task1234 completed${quote}\nlast line`;
      const text = `Authorization: Bearer ${quote}X${quote}${gap}\n${later}`;
      expect(redact(text)).toContain(`\n${later}`);
      const json = JSON.parse(redact(JSON.stringify({ body: text, next: 'outer ordinary' })));
      expect(json.body).toContain(`\n${later}`);
      expect(json.next).toBe('outer ordinary');
    });
  it.each(['Authorization: Bearer ', 'Proxy-Authorization: Bearer ', 'Cookie: sid=']
    .flatMap(prefix => ["'", '"'].flatMap(quote => [' ', '\t', '  ']
      .flatMap(gap => ['\n', '\r\n'].flatMap(newline => [
        'Task1234 completed, ', 'Build1234 finished, ', 'Request99 returned normally, ',
      ].map(prose => ({ prefix, quote, gap, newline, prose })))))))(
    'keeps independent ID-like prose after a completed header: %j', ({ prefix, quote, gap, newline, prose }) => {
      const later = `${prose}${quote}ordinary${quote}${newline}last line`;
      const text = `${prefix}${quote}X${quote}${gap}${newline}${later}`;
      expect(redact(text)).toContain(`${newline}${later}`);
      const json = JSON.parse(redact(JSON.stringify({ body: text, next: 'outer ordinary' })));
      expect(json.body).toContain(`${newline}${later}`);
      expect(json.next).toBe('outer ordinary');
    });
  it.each(['Authorization: Bearer ', 'Proxy-Authorization: Bearer ', 'Cookie: sid=']
    .flatMap(prefix => ["'", '"'].flatMap(quote => ['\n', '\r\n'].flatMap(newline => [
      [' ', ''], ['  ', ''], ['\t', ''], ['', ' '], ['', '\t'], [' \t', ' \t'],
    ].map(([indent, trailing]) => ({ prefix, quote, newline, indent, trailing }))))))(
    'checks folded credentials with surrounding whitespace: %j', ({ prefix, quote, newline, indent, trailing }) => {
      for (const gap of [' ', '\t']) {
        const text = `${prefix}prefix${quote}unfinished ${quote}${gap}${newline}${indent}${STRUCTURED_SECRET}${trailing}${quote}${newline}ordinary next line`;
        const safe = redact(text);
        expect(safe).not.toContain(STRUCTURED_SECRET);
        expect(safe).toContain(`${newline}ordinary next line`);
        const json = JSON.parse(redact(JSON.stringify({ body: text, next: 'outer ordinary' })));
        expect(json.body).not.toContain(STRUCTURED_SECRET);
        expect(json.body).toContain(`${newline}ordinary next line`);
        expect(json.next).toBe('outer ordinary');
      }
    });
  it.each([
    "The Authorization: header isn't set, so the call fails.",
    "Cookie: sid=abc; it's the session cookie",
    "Authorization: (don't paste it)",
    "Authorization: the user's token",
    "Authorization: that's why it 401s",
    "Authorization: Here's the log",
    "Authorization: Bearer prefix'unfinished",
    'Authorization: Bearer prefix"unfinished',
  ])('keeps following prose after %s', firstLine => {
    for (const later of ['Second line.', "Second line.\nThird line, it's fine.\nFourth line."]) {
      const text = `${firstLine}\n${later}`;
      const raw = redact(text);
      expect(raw).toContain(`\n${later}`);
      const json = JSON.parse(redact(JSON.stringify({ body: text, next: 'outer ordinary' })));
      expect(json.body).toContain(`\n${later}`);
      expect(json.next).toBe('outer ordinary');
    }
  });
  it('does not let a marker from another header exempt a quoted label', () => {
    const header = 'Authorization: FixtureHeader99';
    const marker = redact(header).match(/\[REDACTED:[^\]]+\]/)[0];
    const label = `"Authorization:" ${marker} TailFixture99`;
    for (const text of [`${header}\n${label}`, JSON.stringify({ first: header, second: label }), `${header}\n"Authorization:"${marker} TailFixture99 " stray`]) {
      expect(redact(text)).not.toContain('TailFixture99');
    }
  });
});

it('preserves ordinary Cookie prose in room mode', () => {
  const text = 'Cookie: the banner now closes on tap';
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});

it.each(['"Authorization:"', "'-H''Authorization:'", '"Cookie:"', 'Authorization: Bearer "X"\n'])(
  'bounds repeated empty header labels %s', unit => {
    const text = unit.repeat(Math.ceil(65536 / unit.length));
    const started = performance.now();
    redactProtocolSecrets(text, () => 'fixture');
    expect(performance.now() - started).toBeLessThan(1000);
  });

it.each(['Authorization: "X" ', "Authorization: 'X' ", 'Authorization: X '])(
  'bounds overlapping same-line header checks %s', unit => {
    for (const padding of ['', ' '.repeat(32768)]) {
      const text = unit.repeat(Math.ceil(65536 / unit.length)) + padding + '\nordinary tail';
      const started = performance.now();
      redactProtocolSecrets(text, () => 'fixture');
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

it.each(['"', "'"])(
  'bounds joined quoted header words %s', quote => {
    const unit = `${quote}Authorization:x${quote}`;
    const text = unit.repeat(Math.ceil(131072 / unit.length)) + '\nordinary tail';
    const started = performance.now();
    redactProtocolSecrets(text, () => 'fixture');
    expect(performance.now() - started).toBeLessThan(1000);
  });

it.each(['"', "'"])(
  'bounds shared trailing whitespace across overlapping headers %s', quote => {
    const count = 32000;
    const text = (`\\${quote}Authorization: `).repeat(count)
      + '\n' + ' '.repeat(count * 20) + `${quote}\nordinary tail`;
    const started = performance.now();
    const safe = redactProtocolSecrets(text, () => 'fixture');
    expect(performance.now() - started).toBeLessThan(1500);
    expect(safe).toContain('\nordinary tail');
  });

it.each(['"', "'"])('indexes a long continuation shared by many headers %s', quote => {
  const unit = `Authorization: ${quote}abc${quote} tail `;
  const text = unit.repeat(Math.ceil(32768 / unit.length)) + '\n' + 'X'.repeat(65536) + STRUCTURED_SECRET;
  const started = performance.now();
  const safe = redactProtocolSecrets(text, () => 'fixture');
  expect(performance.now() - started).toBeLessThan(1500);
  expect(safe).not.toContain(STRUCTURED_SECRET);
});

it('indexes distant structured header continuations once', () => {
  const unit = 'Authorization: "abc" tail\nmore words here\n';
  const text = unit.repeat(Math.ceil(65536 / unit.length)) + 'more words here\n'.repeat(40) + STRUCTURED_SECRET;
  const started = performance.now();
  const safe = redactProtocolSecrets(text, () => 'fixture', undefined, { structured: true });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(safe).not.toContain(STRUCTURED_SECRET);
});
