import { describe, expect, it, vi } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { createOutboundRedactor, outboundRedaction, protectOutboundHandlers } from '../lib/outbound-redaction.js';

const room = () => createPublishRedactor({ env: {}, roomText: true, throwOnOversize: true });
const prose = [
  'One question about the design session: does Alice want the count in the tab title?',
  'Session: the fix is done and all tests pass',
  'Next session: 14:30 to 15:30 UTC',
  'Auth: the sign-in fix is ready for review',
  'Cookie: the banner wording is ready',
];

describe('room-text redaction', () => {
  it.each(prose)('preserves prose: %s', (text) => {
    expect(room()(text)).toBe(text);
    expect(createPublishRedactor({ env: {} })(text)).not.toBe(text);
  });
  it.each(['session', 'auth', 'cookie'])('still masks credential-looking %s values', (key) => {
    for (const assignment of [`${key}: fixtureValue123456`, `${key}="fixtureValue123456"`, `"${key}": "fixtureValue123456"`]) {
      expect(room()(assignment)).not.toContain('fixtureValue123456');
      expect(room()(assignment)).toContain('[REDACTED:');
    }
  });
  it.each(['session', 'auth', 'cookie'])('checks %s credentials after an unmatched quote and space', (key) => {
    const value = 'Abcd1234Efgh56';
    const text = `${key}:" ${value}`;
    expect(room()(text)).not.toContain(value);
    expect(createPublishRedactor({ env: {} })(text)).not.toContain(value);
    const prose = `${key}:" ordinary prose remains readable`;
    expect(room()(prose)).toBe(prose);
  });
  it('masks a UUID after session and leaves a time range alone', () => {
    const uuid = '12345678-1234-4321-8123-123456789abc';
    expect(room()(`session: ${uuid}`)).not.toContain(uuid);
    expect(room()('session: 14:30 to 15:30 UTC')).toBe('session: 14:30 to 15:30 UTC');
  });
  it.each([
    '**Auth:** Bearer abc.def.ghi123',
    '**Auth:** ghp_' + 'Ab3'.repeat(12),
    '`session:` ghp_' + 'Ab3'.repeat(12),
    '__auth:__ ghp_' + 'Ab3'.repeat(12),
    '**Cookie:** sid=abc123def456',
  ])('checks values after Markdown label formatting: %s', (text) => {
    expect(room()(text)).not.toMatch(/abc\.def\.ghi123|ghp_|abc123def456/);
    if (!text.startsWith('__')) expect(createPublishRedactor({ env: {} })(text)).not.toMatch(/abc\.def\.ghi123|ghp_|abc123def456/);
  });
  it('preserves prose after a Markdown label', () => {
    const text = '**Session:** the alice one, on bob';
    expect(room()(text)).toBe(text);
  });
  it.each(['auth', 'session', 'cookie'])('checks complete quoted %s values after Markdown markers', (key) => {
    for (const marker of ['**', '__', '`']) {
      for (const quote of ['"', "'"]) {
        const value = 'p4ss,w0rd;x}y';
        const text = `${marker}${key}:${marker} ${quote}${value}${quote}`;
        if (marker !== '__') expect(createPublishRedactor({ env: {} })(text)).not.toContain('p4ss');
        for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
          const safe = room()(input);
          expect(safe).not.toMatch(/p4ss|w0rd|x\}y/);
          if (input !== text) expect(JSON.parse(safe).next).toBe('ordinary');
        }
      }
    }
  });
  it.each(['\\n', '\\r\\n', '\\r'])('checks quoted credentials after an encoded %s outside JSON fields', (newline) => {
    const value = 'FixtureToken12345';
    const text = `"token:"${newline}"${value}"`;
    expect(createPublishRedactor({ env: {} })(text)).not.toContain(value);
    expect(room()(text)).not.toContain(value);
    expect(room()(`Fragment: ${text}`)).not.toContain(value);
    const prose = `Fragment: "token:"${newline}"ordinary prose"`;
    expect(room()(prose)).toBe(prose);
  });
  it.each(['auth', 'session', 'cookie'])('checks next-line quoted %s credentials after Markdown markers', (key) => {
    for (const marker of ['**', '__', '`']) {
      for (const newline of ['\n', '\r\n', '\r', '\\n', '\\r\\n', '\\r']) {
        for (const quote of ['"', "'"]) {
          const text = `${marker}${key}:${marker}${newline}  ${quote}p4ss,w0rd;x}y${quote}`;
          for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
            const safe = room()(input);
            expect(safe).not.toMatch(/p4ss|w0rd|x\}y/);
            if (input !== text) expect(JSON.parse(safe).next).toBe('ordinary');
          }
        }
      }
    }
  });
  it.each(['{ ', '{"a":1, ', '- ', 'The value of ', ''])('checks next-line quoted values after a quoted label with prefix %s', (prefix) => {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = `${prefix}"token:"${newline}"ghp_${'Ab3'.repeat(12)}"${prefix.startsWith('{') ? ' }' : ''}`;
      expect(room()(text)).not.toContain('ghp_');
      let encoded = text;
      for (let depth = 0; depth < 3; depth++) {
        encoded = JSON.stringify(encoded);
        expect(room()(encoded)).not.toContain('ghp_');
      }
      const safe = JSON.parse(room()(JSON.stringify({ body: text, next: 'ordinary' })));
      expect(safe.body).not.toContain('ghp_');
      expect(safe.next).toBe('ordinary');
    }
  });
  it.each(['auth', 'session', 'cookie'])('classifies the complete quoted value of %s', (key) => {
    const value = 'p4ss,w0rd;x}y';
    for (const text of [`${key}: "${value}"`, `"${key}:" "${value}"`, `--${key}="${value}"`]) {
      expect(room()(text)).not.toMatch(/p4ss|w0rd|x\}y/);
    }
    expect(createPublishRedactor({ env: {} })(`${key}: "${value}"`)).not.toMatch(/p4ss|w0rd|x\}y/);
    expect(outboundRedaction(createOutboundRedactor({ env: {} })).value({ [key]: value, next: 'ordinary' }))
      .toEqual({ [key]: expect.stringMatching(/^\[REDACTED:/), next: 'ordinary' });
  });
  it.each(['password', 'secret', 'token', 'apikey', 'bearer', 'authorization', 'service_key'])('keeps %s strict even for a single word', (key) => {
    const text = `${key}: word`;
    expect(room()(text)).toMatch(/: \[REDACTED:[^\]]+\]$/);
  });
  it.each(['postgres://user:fixture-password@example.com/db', 'password: made,up;pass}word'])('masks the entire credential in %s', (text) => {
    const result = room()(text);
    expect(result).toContain('[REDACTED:');
    expect(result).not.toMatch(/fixture-password|made,up|pass\}word/);
  });
  it('protects URI userinfo and comma-containing passwords in chat and rooms', () => {
    const chat = createPublishRedactor({ env: {} });
    const uri = 'postgres://user:password@example.com/db';
    expect(chat(uri)).toMatch(/^postgres:\/\/\[REDACTED:[^\]]+\]@example\.com\/db$/);
    expect(room()(uri)).toMatch(/^postgres:\/\/\[REDACTED:[^\]]+\]@example\.com\/db$/);
    expect(chat('password: made,up;pass}word')).toMatch(/^password: \[REDACTED:[^\]]+\]$/);
    expect(room()('password: made,up;pass}word')).toMatch(/^password: \[REDACTED:[^\]]+\]$/);
  });
  it.each(['[fixture](value)', 'made,up [fixture](value)'])('masks Markdown-shaped password values: %s', (value) => {
    expect(room()(`password: ${value}`)).toMatch(/^password: \[REDACTED:[^\]]+\]$/);
  });
  it.each(['made@up', 'made/up', 'made?up', 'made#up'])('masks raw URI password punctuation: %s', (value) => {
    expect(room()(`postgres://user:${value}@example.com/db`)).toMatch(/^postgres:\/\/\[REDACTED:[^\]]+\]@example\.com\/db$/);
  });
  it.each(['p@ss/word', 'made@up?word', 'made@up#word', 'made@up/wo@rd'])('masks raw URI passwords with both @ and an authority delimiter: %s', (value) => {
    expect(room()(`postgres://app:${value}@example.com/db`)).toMatch(/^postgres:\/\/\[REDACTED:[^\]]+\]@example\.com\/db$/);
  });
  it.each(['https://example.com/path/user@example.com', 'https://example.com/?user=alice@example.com'])('keeps URLs without userinfo unchanged: %s', (url) => {
    expect(room()(url)).toBe(url);
  });
  it.each(['https://example.com:8443/path/alice@example.com', 'https://example.com:443/?email=alice@example.com', 'https://example.com:443/#alice@example.com'])('keeps ported URLs without userinfo unchanged: %s', (url) => {
    expect(room()(url)).toBe(url);
  });
  it.each(['https://user:fixtureword@example.com:443/path/alice@example.com', 'https://user@example.com/path?email=alice@example.com'])('conservatively masks through a later email when userinfo is present: %s', (url) => {
    expect(room()(url)).toMatch(/^https:\/\/\[REDACTED:[^\]]+\]@example\.com$/);
  });
  it.each(['https://example.com:443/?next=', 'https://user:firstword@example.com:443/?next='])('checks nested credentialed URLs after %s', (prefix) => {
    const safe = room()(`${prefix}postgres://user:secondword@example.com/db`);
    expect(safe).not.toMatch(/firstword|secondword/);
    if (prefix.includes('firstword')) {
      expect(safe).toMatch(/^https:\/\/\[REDACTED:[^\]]+\]@example\.com\/db$/);
    } else {
      expect(safe).toContain('postgres://[REDACTED:');
    }
  });
  it.each(['password', 'token', 'service_key'])('masks an entire later %s value before rewriting URI userinfo', (key) => {
    for (const value of ['left@right', '"left@right"']) {
      const text = `https://user:firstword@example.com/?${key}=${value}`;
      expect(room()(text)).not.toMatch(/firstword|left|right/);
    }
  });
  it('preserves JSON while masking userinfo and a later credential containing @', () => {
    const text = JSON.stringify({ url: 'https://user:firstword@example.com/', token: 'left@right' });
    const safe = room()(text);
    expect(safe).not.toMatch(/firstword|left|right/);
    expect(JSON.parse(safe)).toMatchObject({ token: expect.stringMatching(/^\[REDACTED:/) });
  });
  it.each([',', ';', '}'])('masks URI password tails inside secret assignments containing %s', (separator) => {
    for (const key of ['token', 'service_key']) {
      const text = `${key}=postgres://user:prefix${separator}suffix@example.com/db`;
      expect(room()(text)).not.toMatch(/prefix|suffix/);
    }
  });
  it.each(['token', 'password'])('checks original URI userinfo when its password contains a %s assignment', (key) => {
    const text = `postgres://user:prefix?${key}=suffix@example.com/db`;
    expect(room()(text)).not.toMatch(/prefix|suffix/);
  });
  it.each(['token:\n "fixture-value"', 'password: "first-fixture" second-fixture', '--token="postgres://user:prefix,suffix@example.com/db"'])('keeps quoted and flag values covered while merging spans: %s', (text) => {
    expect(room()(text)).not.toMatch(/fixture|prefix|suffix/);
  });
  it.each(['prefix"suffix', 'prefix@part"suffix', 'prefix",suffix'])('does not treat a quote in a raw URI password as a field boundary: %s', (password) => {
    const text = `url="postgres://user:${password}@example.com/db"`;
    expect(room()(text)).not.toMatch(/prefix|suffix/);
  });
  it('keeps valid JSON with escaped quotes in a URI password', () => {
    const text = JSON.stringify({ url: 'postgres://user:prefix@part"suffix@example.com/db', next: 'ordinary' });
    const safe = room()(text);
    expect(safe).not.toMatch(/prefix|suffix/);
    expect(JSON.parse(safe).next).toBe('ordinary');
  });
  it.each(['https', 'postgres'])('checks the complete %s URL when the password begins with a quote', (scheme) => {
    const safe = room()(`${scheme}://app:"fixtureword@example.com/db`);
    expect(safe).not.toContain('fixtureword');
    expect(safe).toContain('[REDACTED:');
  });
  it.each(['https://', 'postgres://host"/'].flatMap((prefix) =>
    ['', 'example.com/path?email=alice@example.com', 'postgres://app:fixtureword@example.com/db'].map((suffix) => [prefix, suffix]),
  ))('bounds parsing work for repeated %s with suffix %s', (prefix, suffix) => {
    const text = prefix.repeat(512) + suffix;
    const redact = room();
    const NativeURL = globalThis.URL;
    let parsedCharacters = 0;
    vi.stubGlobal('URL', class extends NativeURL {
      constructor(input, base) {
        parsedCharacters += input.length;
        super(input, base);
      }
    });
    try {
      const safe = redact(text);
      expect(parsedCharacters).toBeLessThanOrEqual(text.length * 4);
      if (suffix.includes('fixtureword')) expect(safe).not.toContain('fixtureword');
      else expect(safe).toBe(text);
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(['array', 'nested-array', 'spaced-key'])('bounds every JSON string in %s values', (shape) => {
    const uri = 'https://app:fixtureword@example.com/';
    const other = 'https://example.com/?email=alice@example.com';
    const input = shape === 'array' ? [uri, other]
      : shape === 'nested-array' ? { values: [uri, other] } : { 'connection URL': uri, other };
    const safe = JSON.parse(room()(JSON.stringify(input)));
    const values = shape === 'array' ? safe : shape === 'nested-array' ? safe.values : Object.values(safe);
    expect(values).toHaveLength(2);
    expect(values[0]).not.toContain('fixtureword');
    expect(values[1]).toBe(other);
  });
  it.each(['"password"', "'password'"])('masks entire unquoted values after quoted keys: %s', (key) => {
    expect(room()(`${key}: made,up;pass}word`)).toMatch(/: \[REDACTED:[^\]]+\]$/);
  });
  describe.each(['"', "'"])('quoted labels using %s', (quote) => {
    const text = `Discuss ${quote}token:${quote}\nthen ${quote}password:${quote} and ${quote}secret:${quote}.\nKeep these lines.\nThe later ${quote}ordinary word${quote} is prose.`;
    it('preserves labels and prose across later quote marks', () => {
      expect(room()(text)).toBe(text);
      expect(createPublishRedactor({ env: {} })(text)).not.toBe(text);
    });
    it.each(['string', 'object', 'array'])('preserves labels inside a JSON %s', (shape) => {
      const input = shape === 'string' ? text : shape === 'object' ? { body: text } : [text, 'ordinary'];
      const json = JSON.stringify(input, null, 2);
      expect(room()(json)).toBe(json);
      expect(JSON.parse(room()(json))).toEqual(input);
    });
    it('still masks real assignments after quoted labels', () => {
      const input = `${quote}token:${quote}\npassword: ${quote}fixture-one${quote}\nsecret: fixture-two\n${quote}ordinary word${quote}`;
      const safe = room()(input);
      expect(safe).toContain(`${quote}token:${quote}`);
      expect(safe).not.toMatch(/fixture-one|fixture-two/);
    });
    it.each(['token', 'password', 'secret'])('keeps quoted %s keys strict', (key) => {
      for (const input of [`${quote}${key}${quote}: ${quote}fixtureword${quote}`, `${quote}${key}:fixtureword${quote}`]) {
        expect(room()(input)).not.toContain('fixtureword');
      }
    });
    it('still masks a quoted label used as an actual secret value', () => {
      expect(room()(`password: ${quote}token:${quote}`)).toMatch(/^password: ["']\[REDACTED:[^\]]+\]["']$/);
    });
  });
  it.each([0, 2])('preserves JSON label values alongside actual credentials (indent=%s)', (indent) => {
    const input = { labels: ['token:', 'password:', 'secret:'], token: 'fixtureword', later: 'ordinary word' };
    const safe = JSON.parse(room()(JSON.stringify(input, null, indent)));
    expect(safe.labels).toEqual(input.labels);
    expect(safe.token).toMatch(/^\[REDACTED:/);
    expect(safe.later).toBe(input.later);
  });
  it.each(['token', 'password', 'secret'])('masks credentials under a JSON %s key containing its colon', (key) => {
    const input = { [`${key}:`]: 'fixture,leftpart', later: 'ordinary' };
    const safe = room()(JSON.stringify(input));
    expect(safe).not.toMatch(/fixture|leftpart/);
    expect(JSON.parse(safe)).toEqual({ [`${key}:`]: expect.stringMatching(/^\[REDACTED:/), later: 'ordinary' });
  });
  it.each(['"ordinary"token:"fixtureword"', '"ordinary "password:"fixtureword"', "'ordinary 'secret:'fixtureword'"])(
    'does not mistake an earlier closing quote for a label opener: %s', (input) => {
      expect(room()(input)).not.toContain('fixtureword');
    },
  );
  it.each([0, 1, 2, 3])('checks closing quotes through %s JSON encodings', (depth) => {
    for (const quote of ['"', "'"]) {
      for (const count of [0, 2, 4, 6]) {
        const slash = '\\'.repeat(count);
        let input = `${quote}ordinary${slash}${quote}token:${slash}${quote}fixtureword${quote}`;
        for (let level = 0; level < depth; level++) input = JSON.stringify(input);
        expect(room()(input)).not.toContain('fixtureword');
      }
    }
  });
  it.each([1, 2, 3])('preserves quoted labels through %s JSON encodings', (depth) => {
    let input = '"ordinary" then "token:"\n\n"password:" and later "ordinary word"';
    for (let level = 0; level < depth; level++) input = JSON.stringify(input);
    expect(room()(input)).toBe(input);
  });
  it.each([0, 1, 2, 3])('keeps assignments strict after an unmatched quote through %s JSON encodings', (depth) => {
    for (const quote of ['"', "'"]) {
      for (const count of [0, 2, 4]) {
        const slash = '\\'.repeat(count);
        let input = `${quote}unmatched ${quote}ordinary ${slash}${quote}token:${slash}${quote}fixtureword${quote}`;
        for (let level = 0; level < depth; level++) input = JSON.stringify(input);
        expect(room()(input)).not.toContain('fixtureword');
      }
    }
  });
  it.each(['"', "'"])('keeps assignments to colon-bearing %s keys strict in prose', (quote) => {
    expect(room()(`${quote}password:${quote} = ${quote}fixture,leftpart${quote}`)).not.toMatch(/fixture|leftpart/);
  });
  it('preserves label references after ordinary quotes, apostrophes and backslashes', () => {
    const input = `"ordinary" Don't mask 'token:' or "password:".\n${'\\'.repeat(4096)} x\n'secret:' is another label.`;
    expect(room()(input)).toBe(input);
  });
  it.each([
    { body: 'Use "token:" as a label.', later: 'An "unfinished quote' },
    { labels: ['token:', 'password:'], later: 'An "unfinished quote' },
  ])('keeps independent JSON strings from changing label interpretation: %j', async (input) => {
    const text = JSON.stringify(input);
    expect(room()(text)).toBe(text);
    const handler = protectOutboundHandlers({ write: async (data) => ({ status: 200, body: data }) }, { write: ['data'] }, { redact: room() });
    expect(await handler.write({ data: input })).toEqual({ status: 200, body: { data: input } });
  });
  it('keeps real JSON credentials strict beside unrelated unmatched quotes', () => {
    const input = { label: 'token:', token: 'fixtureword', later: 'An "unfinished quote' };
    const safe = JSON.parse(room()(JSON.stringify(input)));
    expect(safe).toEqual({ ...input, token: expect.stringMatching(/^\[REDACTED:/) });
  });
  it('does not add a credential marker when an assignment has no value', () => {
    for (const text of ['token:', 'password:', '{"token":"","password":""}']) expect(room()(text)).toBe(text);
  });
  it.each([
    ['"token:"', 'ghp_' + 'Ab3'.repeat(12)],
    ['"password:"', 'FixtureSecret99'],
    ['"api_key:"', 'sk_live_' + 'Ab3'.repeat(8)],
    ["'token:'", 'ghp_' + 'Ab3'.repeat(12)],
    ['"secret:"', 'ghp_' + 'Ab3'.repeat(12)],
    ['"token:"', 'ghp_' + 'x'.repeat(36)],
    ['"api_key:"', 'sk_live_' + 'x'.repeat(24)],
  ])('checks credential-looking values after quoted label %s', (label, value) => {
    const text = `${label} ${value}`;
    expect(room()(text)).not.toContain(value);
    expect(createPublishRedactor({ env: {} })(text)).not.toContain(value);
    const json = JSON.stringify({ body: text, next: 'ordinary' });
    const safe = JSON.parse(room()(json));
    expect(safe.body).not.toContain(value);
    expect(safe.next).toBe('ordinary');
  });
  it.each([
    'Labels like "token:" and "password:" stay strict.\nThe 5" screen is fine.',
    'Use "token:" as the label.\nLater, a "quoted" word.\nAnd a stray " here.',
  ])('keeps later unmatched quotes from consuming earlier prose: %s', (text) => {
    expect(room()(text)).toBe(text);
    expect(room()(JSON.stringify({ body: text }))).toBe(JSON.stringify({ body: text }));
  });
  it.each(['token', 'password', 'secret'])('masks inline multiline quoted %s assignments', (key) => {
    for (const quote of ['"', "'"]) {
      for (const prefix of ['Details: ', '"ordinary"', 'export ']) {
        const text = `${prefix}${key}: ${quote}FixtureFirst99\nfixture-tail${quote}`;
        expect(room()(text)).not.toMatch(/FixtureFirst99|fixture-tail/);
      }
    }
  });
  it('masks an exported password assignment split across lines', () => {
    const text = 'export PASSWORD="first-fixture\nfixture-tail"';
    expect(room()(text)).not.toMatch(/first-fixture|fixture-tail/);
    expect(createPublishRedactor({ env: {} })(text)).not.toMatch(/first-fixture|fixture-tail/);
  });
  it.each(['', ',', ';', '}'])('masks complete quoted values after labels with %s inside', (punctuation) => {
    for (const quote of ['"', "'"]) {
      const text = `"token:" ${quote}FixtureSecret99${punctuation}fixture-tail${quote}`;
      expect(room()(text)).not.toMatch(/FixtureSecret99|fixture-tail/);
      for (const input of [text, { body: text, next: 'ordinary' }]) {
        const safe = room()(JSON.stringify(input));
        expect(safe).not.toMatch(/FixtureSecret99|fixture-tail/);
        expect(() => JSON.parse(safe)).not.toThrow();
      }
    }
  });
  it.each([0, 1, 2, 3])('keeps escaped quotes inside label values covered through %s JSON encodings', (depth) => {
    for (const prefix of ['', ',first']) {
      for (const quote of ['"', "'"]) {
        let text = `${quote}token:${quote} ${quote}FixtureSecret99${prefix}\\${quote}fixture-tail${quote}`;
        for (let level = 0; level < depth; level++) text = JSON.stringify(text);
        expect(room()(text)).not.toMatch(/FixtureSecret99|fixture-tail/);
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('interprets quoted %s values before classifying them', (key) => {
    const value = 'FixtureSecret99"fixture-tail';
    const guard = outboundRedaction(createOutboundRedactor({ env: {} }));
    expect(JSON.stringify(guard.value({ [key]: value }))).not.toMatch(/FixtureSecret99|fixture-tail/);
    expect(guard.masked).toBe(true);
    for (const text of [`${key}: ${JSON.stringify(value)}`, `"${key}:" ${JSON.stringify(value)}`, `--${key}=${JSON.stringify(value)}`]) {
      expect(room()(text)).not.toMatch(/FixtureSecret99|fixture-tail/);
    }
  });
  it.each(['label', 'assignment', 'flag'])('checks %s credentials inside nested serialized objects and arrays', (form) => {
    const text = form === 'label' ? "'token:' 'FixtureSecret99,first\\'fixture-tail'"
      : form === 'assignment' ? "session: 'FixtureSecret99\\'fixture-tail'"
        : "tool --session='FixtureSecret99\"fixture-tail'";
    for (const wrap of [(value) => ({ body: value }), (value) => [value]]) {
      let encoded = text;
      for (let depth = 0; depth < 3; depth++) {
        encoded = JSON.stringify(wrap(encoded));
        expect(room()(encoded)).not.toMatch(/FixtureSecret99|fixture-tail/);
        expect(() => JSON.parse(room()(encoded))).not.toThrow();
      }
    }
  });
  it.each(['C:\\FixtureFolder99\\fixture-tail', './FixtureFolder99/fixture-tail', 'C:\\temp99', 'folder\\nested\\temp99', 'C:\\u0061'])('preserves genuine quoted paths: %s', (value) => {
    const guard = outboundRedaction(createOutboundRedactor({ env: {} }));
    expect(guard.value({ session: value })).toEqual({ session: value });
    for (const prefix of ['session: ', '"session:" ', '--session=']) {
      const text = prefix + JSON.stringify(value);
      expect(room()(text)).toBe(text);
      const wrapped = JSON.stringify({ body: text, next: 'ordinary' });
      expect(room()(wrapped)).toBe(wrapped);
    }
    let text = '"session:" ' + JSON.stringify(value);
    for (let depth = 0; depth < 3; depth++) {
      text = JSON.stringify(text);
      expect(room()(text)).toBe(text);
    }
  });
  it.each(['session', 'auth', 'cookie'])('interprets JSON control escapes in quoted %s credentials', (key) => {
    for (const control of ['\n', '\r', '\t', '\b', '\f']) {
      const value = `FixtureSecret99${control}fixture-tail`;
      const text = JSON.stringify({ [key]: value, next: 'ordinary' });
      expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
      const unicode = text.replace(JSON.stringify(control).slice(1, -1), `\\u${control.charCodeAt(0).toString(16).padStart(4, '0')}`);
      for (const encoded of [text, unicode]) {
        const safe = JSON.parse(room()(encoded));
        expect(safe[key]).not.toMatch(/FixtureSecret99|fixture-tail/);
        expect(safe.next).toBe('ordinary');
      }
      const guard = outboundRedaction(room());
      expect(guard.value({ [key]: value, next: 'ordinary' })[key]).not.toMatch(/FixtureSecret99|fixture-tail/);
      expect(guard.masked).toBe(true);
      const label = JSON.stringify({ body: `${key}: "${value}"`, next: 'ordinary' });
      expect(room()(label)).not.toMatch(/FixtureSecret99|fixture-tail/);
      expect(JSON.parse(room()(label)).next).toBe('ordinary');
    }
  });
  it.each(['session', 'auth', 'cookie'])('interprets a JSON-escaped slash in a quoted %s credential', (key) => {
    const text = JSON.stringify({ [key]: 'FixtureSecret99+/fixture-tail', next: 'ordinary' }).replace('/', '\\/');
    expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
    const safe = JSON.parse(room()(text));
    expect(safe[key]).not.toMatch(/FixtureSecret99|fixture-tail/);
    expect(safe.next).toBe('ordinary');
  });
  it.each(['session', 'auth', 'cookie'])('interprets control escapes in JSON-contained bare %s values', (key) => {
    for (const prefix of [`${key}: `, `tool --${key}=`]) {
      for (const control of ['\n', '\r', '\t']) {
        const input = { body: `${prefix}FixtureSecret99${control}fixture-tail`, next: 'ordinary' };
        const safe = JSON.parse(room()(JSON.stringify(input)));
        expect(safe.body).not.toMatch(/FixtureSecret99|fixture-tail/);
        expect(safe.next).toBe('ordinary');
        expect(outboundRedaction(room()).value(input).body).not.toMatch(/FixtureSecret99|fixture-tail/);
        const path = JSON.stringify({ body: `${prefix}C:\\temp99`, next: 'ordinary' });
        expect(room()(path)).toBe(path);
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('classifies complete punctuation-containing bare --%s tokens', (key) => {
    for (const punctuation of [',', ';', '}']) {
      for (const separator of ['=', ' ']) {
        for (const suffix of ['FixtureSecret99', 'ab\tFixtureSecret99']) {
          let text = `tool --${key}${separator}p4ss${punctuation}${suffix}`;
          for (let depth = 0; depth < 5; depth++) {
            if (depth || !suffix.includes('\t')) {
              expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
              const safe = room()(text);
              expect(safe).not.toMatch(/p4ss|FixtureSecret99/);
              let inner = safe;
              for (let layer = 0; layer < depth; layer++) {
                const parsed = JSON.parse(inner);
                expect(parsed.next).toBe('ordinary');
                inner = parsed.body;
              }
              expect(inner).toContain('[REDACTED:');
            }
            text = JSON.stringify({ body: text, next: 'ordinary' });
          }
        }
      }
    }
  });
  it.each([
    'curl --cookie lang=en,sid=FixtureSecret99 https://example.com/',
    'curl --cookie=lang=en,sid=FixtureSecret99 https://example.com/',
    'tool --session=v2,FixtureSecret99',
    'tool --auth=svc,FixtureSecret99',
  ])('checks CLI credential tails after ordinary prefixes: %s', (fixture) => {
    for (const punctuation of [',', ';']) {
      const text = fixture.replace(',', punctuation);
      expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
      expect(room()(text)).not.toContain('FixtureSecret99');
      const safe = JSON.parse(room()(JSON.stringify({ body: text, next: 'ordinary' })));
      expect(safe.body).not.toContain('FixtureSecret99');
      expect(safe.next).toBe('ordinary');
      if (fixture.startsWith('curl')) expect(safe.body).toContain('https://example.com/');
    }
  });
  it.each(['session', 'auth', 'cookie'])('preserves ordinary bare --%s tokens and their following prose', (key) => {
    for (const value of ['ordinary', 'ordinary,prose', 'enabled,secure', 'C:\\Users\\fixture\\x.txt', 'src\\lib\\x.js']) {
      let text = `tool --${key}=${value} next line here`;
      for (let depth = 0; depth < 4; depth++) {
        expect(room()(text)).toBe(text);
        text = JSON.stringify({ body: text, next: 'ordinary' });
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('checks credential tails after decoded whitespace in bare --%s values', (key) => {
    for (const control of ['\n', '\r', '\t', '\b', '\f']) {
      const input = { body: `tool --${key}=note${control}FixtureSecret99`, next: 'ordinary' };
      const text = JSON.stringify(input);
      const unicode = text.replace(JSON.stringify(control).slice(1, -1), `\\u${control.charCodeAt(0).toString(16).padStart(4, '0')}`);
      for (const encoded of [text, unicode]) {
        expect(createPublishRedactor({ env: {} })(encoded)).not.toContain('FixtureSecret99');
        const safe = JSON.parse(room()(encoded));
        expect(safe.body).not.toContain('FixtureSecret99');
        expect(safe.next).toBe('ordinary');
      }
      const guard = outboundRedaction(room());
      expect(guard.value(input).body).not.toContain('FixtureSecret99');
      expect(guard.masked).toBe(true);
    }
  });
  it.each([['session', '\n'], ['auth', '\t']])('checks a decoded tail in a space-separated --%s value', (key, control) => {
    const text = JSON.stringify({ cmd: `x --${key} ab${control}FixtureSecret99` });
    expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
    expect(JSON.parse(room()(text)).cmd).not.toContain('FixtureSecret99');
  });
  it.each(['x --session ab\nnext line here', '"session:" the alice one\nsee you'])('preserves prose after encoded control escapes: %s', (body) => {
    expect(room()(body)).toBe(body);
    const text = JSON.stringify({ body, next: 'ordinary' });
    expect(room()(text)).toBe(text);
    expect(outboundRedaction(room()).value({ body })).toEqual({ body });
  });
  it.each(['session', 'auth', 'cookie', 'token'])('checks decoded credential tails after a quoted %s label', (key) => {
    for (const control of ['\n', '\r', '\t', '\b', '\f']) {
      const text = JSON.stringify({ body: `"${key}:" note${control}FixtureSecret99`, next: 'ordinary' });
      const safe = JSON.parse(room()(text));
      expect(safe.body).not.toContain('FixtureSecret99');
      expect(safe.next).toBe('ordinary');
    }
  });
  it.each(['session', 'auth', 'cookie'])('checks bare --%s values through nested JSON string layers', (key) => {
    for (const separator of ['=', ' ']) {
      for (const control of ['\n', '\t']) {
        let text = `tool --${key}${separator}FixtureSecret99${control}fixture-tail`;
        for (let depth = 0; depth < 3; depth++) {
          text = JSON.stringify({ body: text, next: 'ordinary' });
          expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
          const safe = room()(text);
          expect(safe).not.toMatch(/FixtureSecret99|fixture-tail/);
          expect(JSON.parse(safe).next).toBe('ordinary');
        }
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('preserves genuine paths through nested JSON string layers for --%s', (key) => {
    let text = `tool --${key}=C:\\temp99`;
    for (let depth = 0; depth < 3; depth++) {
      text = JSON.stringify({ body: text, next: 'ordinary' });
      expect(room()(text)).toBe(text);
    }
  });
  it.each(['session', 'auth', 'cookie'])('checks quoted --%s control escapes at the verified JSON depth', (key) => {
    for (const quote of ['"', "'"]) {
      for (const separator of ['=', ' ']) {
        for (const control of ['\n', '\r', '\t', '\b', '\f']) {
          let text = `tool --${key}${separator}${quote}ab${control}FixtureSecret99${quote}`;
          for (let depth = 0; depth < 4; depth++) {
            text = JSON.stringify({ body: text, next: 'ordinary' });
            expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
            const safe = room()(text);
            expect(safe).not.toContain('FixtureSecret99');
            let inner = safe;
            for (let layer = 0; layer <= depth; layer++) {
              const parsed = JSON.parse(inner);
              expect(parsed.next).toBe('ordinary');
              inner = parsed.body;
            }
            expect(inner).toContain('[REDACTED:');
          }
        }
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('preserves quoted --%s paths and prose through nested JSON layers', (key) => {
    for (const value of ['C:\\temp99', 'folder\\nested\\temp99', 'ordinary prose']) {
      let text = `tool --${key}='${value}'`;
      for (let depth = 0; depth < 4; depth++) {
        text = JSON.stringify({ body: text, next: 'ordinary' });
        expect(room()(text)).toBe(text);
      }
    }
  });
  it.each(['auth', 'session', 'cookie'])('checks single-backslash domain logins after %s labels and flags', (key) => {
    const value = 'CORP\\svc:FixtureSecret99';
    for (const prefix of [`${key}: `, `${key}: '`, `run --${key} `, `run --${key} '`]) {
      let text = prefix + value + (prefix.endsWith("'") ? "'" : '');
      for (let depth = 0; depth < 5; depth++) {
        if (depth === 0 || prefix.startsWith('run ')) {
          expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureSecret99');
        }
        const safe = room()(text);
        expect(safe).not.toContain('FixtureSecret99');
        let inner = safe;
        for (let layer = 0; layer < depth; layer++) {
          const parsed = JSON.parse(inner);
          expect(parsed.next).toBe('ordinary');
          inner = parsed.body;
        }
        text = JSON.stringify({ body: text, next: 'ordinary' });
      }
    }
  });
  it.each(['C:\\Users\\fixture\\x.txt', '\\\\example.com\\share\\x.txt', '.\\FixtureFolder99', '..\\FixtureFolder99', 'src\\lib\\x.js'])('preserves recognizable Windows paths: %s', (value) => {
    for (const prefix of ['auth: ', "auth: '", 'run --auth ', "run --auth '"]) {
      const text = prefix + value + (prefix.endsWith("'") ? "'" : '');
      expect(room()(text)).toBe(text);
      const encoded = JSON.stringify({ body: text, next: 'ordinary' });
      expect(room()(encoded)).toBe(encoded);
    }
  });
  it.each(['fixtureword', 'fixtureword.txt'])('recognizes the domain-login shape with an otherwise ordinary password: %s', (fixtureValue) => {
    for (const prefix of ['auth: ', "auth: '", "run --auth '"]) {
      const text = prefix + `CORP\\svc:${fixtureValue}` + (prefix.endsWith("'") ? "'" : '');
      expect(createPublishRedactor({ env: {} })(text)).not.toContain(fixtureValue);
      expect(room()(text)).not.toContain(fixtureValue);
    }
  });
  it.each(['token', 'password', 'session'])('preserves inner JSON fields when masking an unquoted --%s value', (key) => {
    const inner = JSON.stringify({ body: `tool --${key}=FixtureSecret99`, next: 'ordinary' });
    const input = { does: inner, next: 'outer' };
    const safe = outboundRedaction(room()).value(input);
    expect(safe.next).toBe('outer');
    expect(JSON.parse(safe.does)).toEqual({ body: expect.stringMatching(/\[REDACTED:/), next: 'ordinary' });
    expect(safe.does).not.toContain('FixtureSecret99');
  });
  it.each(['"', '\\"', "'"])('keeps literal %s quotes inside nested CLI credentials masked', (quote) => {
    const body = `tool --token=FixtureSecret99${quote}fixture-tail`;
    const raw = room()(body);
    expect(raw).not.toMatch(/FixtureSecret99|fixture-tail/);
    const input = { does: JSON.stringify({ body, next: 'ordinary' }) };
    const safe = outboundRedaction(room()).value(input);
    const inner = JSON.parse(safe.does);
    expect(inner.body).not.toMatch(/FixtureSecret99|fixture-tail/);
    expect(inner.next).toBe('ordinary');
  });
  it('fails closed when repeated JSON decoding exceeds a linear work budget', () => {
    let text = 'ordinary '.repeat(8192);
    for (let depth = 0; depth < 10; depth++) text = JSON.stringify(text);
    const parse = JSON.parse;
    let parsed = 0;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((input, ...args) => {
      parsed += String(input).length;
      return parse(input, ...args);
    });
    try {
      expect(() => outboundRedaction(room()).text(text)).toThrow('Nothing sent: secret redaction is unavailable.');
    } finally { spy.mockRestore(); }
    expect(parsed).toBeLessThanOrEqual(text.length * 16);
  });
  it.each(['session', 'auth', 'cookie'])('checks encoded quoted --%s values within their JSON field', (key) => {
    for (const quote of ['"', "'"]) {
      for (const separator of ['=', ' ']) {
        let text = `tool --${key}${separator}${quote}FixtureSecret99,fixture-tail${quote}`;
        expect(room()(text)).not.toMatch(/FixtureSecret99|fixture-tail/);
        for (let depth = 0; depth < 3; depth++) {
          text = JSON.stringify({ body: text, next: 'ordinary' });
          const safe = room()(text);
          expect(safe).not.toMatch(/FixtureSecret99|fixture-tail/);
          expect(JSON.parse(safe).next).toBe('ordinary');
        }
      }
    }
  });
  it.each(['password', 'token', 'api-key'])('bounds unquoted --%s values and checks later JSON fields', (key) => {
    const input = { body: `tool --${key}=FixtureSecret99`, next: `tool --${key}=FixtureSecond88`, tail: 'ordinary' };
    const safe = JSON.parse(room()(JSON.stringify(input)));
    expect(JSON.stringify(safe)).not.toMatch(/FixtureSecret99|FixtureSecond88/);
    expect(safe.tail).toBe('ordinary');
    const guard = outboundRedaction(room());
    const checked = guard.value(input);
    expect(JSON.stringify(checked)).not.toMatch(/FixtureSecret99|FixtureSecond88/);
    expect(checked.tail).toBe('ordinary');
    expect(guard.masked).toBe(true);
  });
  it.each(['password', 'session'])('keeps an unterminated --%s quote inside its JSON field', (key) => {
    const input = { body: `tool --${key}='FixtureSecret99`, next: "ordinary'" };
    const safe = JSON.parse(room()(JSON.stringify(input)));
    expect(safe.body).not.toContain('FixtureSecret99');
    expect(safe.next).toBe(input.next);
  });
  it.each(['"', "'"])('masks multiline %s values following quoted labels', (quote) => {
    const text = `"token:" ${quote}FixtureSecret99,\nfixture-tail${quote}`;
    expect(room()(text)).not.toMatch(/FixtureSecret99|fixture-tail/);
    for (const input of [text, { body: text, next: 'ordinary' }]) {
      const safe = room()(JSON.stringify(input));
      expect(safe).not.toMatch(/FixtureSecret99|fixture-tail/);
      expect(() => JSON.parse(safe)).not.toThrow();
    }
  });
  it('preserves ordinary quoted words after labels', () => {
    const text = 'Use "token:" "as a label" and "password:" "as another label".';
    expect(room()(text)).toBe(text);
    expect(room()(JSON.stringify({ body: text }))).toBe(JSON.stringify({ body: text }));
  });
  it.each(['Details: token: "FixtureFirst99', '"token:" "FixtureFirst99'])('checks overlapping multiline assignments after %s', (prefix) => {
    const text = `${prefix}\npassword: "second-part\nfixture-tail"`;
    expect(room()(text)).not.toMatch(/FixtureFirst99|second-part|fixture-tail/);
  });
  it.each(['TOKEN=fixturetoken ', '"token:" FixtureToken99 ', 'TOKEN="fixturetoken" '])('checks an overlapping unquoted password after %s', (prefix) => {
    const text = `${prefix}PASSWORD=FixtureFirst99,fixture-tail`;
    expect(room()(text)).not.toMatch(/FixtureFirst99|fixture-tail/);
    const safe = JSON.parse(room()(JSON.stringify({ body: text, next: 'ordinary' })));
    expect(safe.body).not.toMatch(/FixtureFirst99|fixture-tail/);
    expect(safe.next).toBe('ordinary');
  });
  it('checks overlapping unquoted keys with bounded scanning work', () => {
    const text = 'TOKEN=fixturetoken '.repeat(256) + 'PASSWORD=FixtureFirst99,fixture-tail';
    const exec = RegExp.prototype.exec;
    let scanned = 0;
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (input) {
      const result = exec.call(this, input);
      scanned += result?.[0].length ?? 0;
      return result;
    });
    let safe;
    try { safe = room()(text); } finally { spy.mockRestore(); }
    expect(safe).not.toMatch(/FixtureFirst99|fixture-tail/);
    expect(scanned).toBeLessThan(text.length * 20);
  });
  it.each(['password: FixtureSecret99', 'note password: FixtureSecret99'])('preserves JSON boundaries around %s', (body) => {
    const safe = JSON.parse(room()(JSON.stringify([body, 'ordinary'])));
    expect(safe[0]).not.toContain('FixtureSecret99');
    expect(safe[1]).toBe('ordinary');
    expect(safe).toHaveLength(2);
  });
  it.each(["token: 'FixtureFirst99", "note: 'token: 'FixtureFirst99"])('keeps quoted matches within their JSON string: %s', (body) => {
    const safe = JSON.parse(room()(JSON.stringify([body, "ordinary'"])));
    expect(safe[0]).not.toContain('FixtureFirst99');
    expect(safe[1]).toBe("ordinary'");
    expect(safe).toHaveLength(2);
  });
  it('checks a later JSON credential after clipping an earlier quoted match', () => {
    const safe = room()(JSON.stringify(["token: 'FixtureFirst99", "password: 'FixtureSecond99'"]));
    expect(safe).not.toMatch(/FixtureFirst99|FixtureSecond99/);
    expect(JSON.parse(safe)).toHaveLength(2);
  });
  it('leaves non-secret quoted labels and their values unchanged', () => {
    const text = '"count:" 12345678 "items"';
    expect(room()(text)).toBe(text);
    expect(room()(JSON.stringify({ body: text }))).toBe(JSON.stringify({ body: text }));
  });
  it.each(['=', ':'])('keeps escaped colon-bearing keys strict with %s assignments', (separator) => {
    for (const quote of ['"', "'"]) {
      const text = `${quote}password:${quote} ${separator} short`;
      for (const input of [text, { body: text, next: 'ordinary' }]) {
        const safe = room()(JSON.stringify(input));
        expect(safe).not.toContain('short');
        expect(() => JSON.parse(safe)).not.toThrow();
      }
    }
  });
  it('keeps configured patterns active on prose that the room mode allows', () => {
    const redact = createPublishRedactor({ env: {}, roomText: true, configPath: '/fixture-policy',
      readFileSyncFn: () => 'patterns:\n  - name: fixture\n    regex: fixturephrase\n',
    });
    expect(redact('session: fixturephrase is ready')).not.toContain('fixturephrase');
  });
  it.each(['session: done token: fixtureword', 'session:token:fixtureword', 'Build:token:fixtureword'])('checks strict assignments inside prose: %s', (text) => {
    expect(room()(text)).not.toContain('fixtureword');
  });
  it.each(['session', 'auth', 'cookie'])('checks %s values in quoted, block and flag forms', (key) => {
    for (const text of [`${key}: |\n  fixtureValue123456\nNext line`, `--${key} fixtureValue123456`, `${key}: Bearer fixtureword`]) {
      expect(room()(text)).not.toMatch(/fixtureValue123456|fixtureword/);
    }
    expect(room()(`${key}: "ordinary prose here"`)).toBe(`${key}: "ordinary prose here"`);
  });
  it.each(['session', 'auth', 'cookie'])('checks %s YAML credentials after quote-only lines', (key) => {
    for (const style of ['|', '>']) {
      for (const quotes of ['"', "'", "\"'\n  \n  '\""]) {
        const text = `${key}: ${style}\n  ${quotes}\n  FixtureToken12345\nnext: ordinary`;
        const safe = room()(text);
        expect(createPublishRedactor({ env: {} })(text)).not.toContain('FixtureToken12345');
        expect(safe).not.toContain('FixtureToken12345');
        expect(safe).toContain('next: ordinary');
        const prose = text.replace('FixtureToken12345', 'ordinary prose');
        expect(room()(prose)).toBe(prose);
      }
      const outside = `${key}: ${style}\n    "\n  FixtureToken12345`;
      expect(room()(outside)).toBe(outside);
    }
  });
  it.each(['session', 'auth', 'cookie'])('classifies complete quoted %s YAML credentials', (key) => {
    for (const style of ['|', '>']) {
      for (const quote of ['"', "'"]) {
        for (const prefix of ['', `${quote}\n  `]) {
          const text = `${key}: ${style}\n  ${prefix}${quote}p4ss,w0rd;x}y${quote}\nnext: ordinary`;
          expect(createPublishRedactor({ env: {} })(text)).not.toContain('p4ss');
          const safe = room()(text);
          expect(safe).not.toMatch(/p4ss|w0rd|x\}y/);
          expect(safe).toContain('next: ordinary');
          const prose = text.replace('p4ss,w0rd;x}y', 'ordinary prose');
          expect(room()(prose)).toBe(prose);
        }
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('classifies quoted %s YAML credentials across content lines', (key) => {
    for (const style of ['|', '>']) {
      for (const quote of ['"', "'"]) {
        const text = `${key}: ${style}\n  ${quote}p4ss,\n  w0rd123${quote}\nnext: ordinary`;
        expect(createPublishRedactor({ env: {} })(text)).not.toContain('w0rd123');
        const safe = room()(text);
        expect(safe).not.toMatch(/p4ss|w0rd123/);
        expect(safe).toContain('next: ordinary');
        const prose = `${key}: ${style}\n  ${quote}ordinary\n  prose${quote}\nnext: ordinary`;
        expect(room()(prose)).toBe(prose);
        const outside = `${key}: ${style}\n    ${quote}p4ss,\n  w0rd123${quote}`;
        expect(room()(outside)).toBe(outside);
      }
    }
  });
  it.each(['session', 'auth', 'cookie'])('checks padded continuation lines in quoted %s YAML credentials', (key) => {
    for (const style of ['|', '>']) {
      for (const quote of ['"', "'"]) {
        for (const padding of [' '.repeat(200), ' '.repeat(4096), '\t'.repeat(200)]) {
          const text = `${key}: ${style}\n  ${quote}p4ss,\n${padding}w0rd123${quote}\nnext: ordinary`;
          expect(createPublishRedactor({ env: {} })(text)).not.toContain('w0rd123');
          const safe = room()(text);
          expect(safe).not.toMatch(/p4ss|w0rd123/);
          expect(safe).toContain('next: ordinary');
          const prose = text.replace('p4ss,', 'ordinary').replace('w0rd123', 'prose');
          expect(room()(prose)).toBe(prose);
        }
      }
    }
  });
  it('bounds scans of repeated padded quoted YAML blocks', () => {
    const unit = `session: |\n  "p4ss,\n${' '.repeat(200)}w0rd123"\nnext: ordinary\n`;
    const text = unit.repeat(Math.ceil(64 * 1024 / unit.length));
    const exec = RegExp.prototype.exec;
    let scanned = 0;
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (input) {
      const result = exec.call(this, input);
      scanned += result?.[0].length ?? 0;
      return result;
    });
    let safe;
    try { safe = room()(text); } finally { spy.mockRestore(); }
    expect(safe).not.toMatch(/p4ss|w0rd123/);
    expect(scanned).toBeLessThan(text.length * 30);
  });
  it.each(['session', 'auth', 'cookie'])('checks deeply indented and blank-padded quoted %s YAML blocks', (key) => {
    for (const style of ['|', '>']) {
      for (const quote of ['"', "'"]) {
        for (const gap of ['', '\n'.repeat(130), '  \n'.repeat(512)]) {
          const indent = ' '.repeat(200);
          const text = `${key}: ${style}\n${indent}${quote}p4ss,\n${gap}${indent}w0rd123${quote}\nnext: ordinary`;
          expect(createPublishRedactor({ env: {} })(text)).not.toContain('w0rd123');
          const safe = room()(text);
          expect(safe).not.toMatch(/p4ss|w0rd123/);
          expect(safe).toContain('next: ordinary');
          const prose = text.replace('p4ss,', 'ordinary').replace('w0rd123', 'prose');
          expect(room()(prose)).toBe(prose);
        }
      }
    }
  });
  it('bounds scans through repeated blank-padded YAML credentials', () => {
    const unit = `session: |\n  "p4ss,\n${'\n'.repeat(200)}  w0rd123"\nnext: ordinary\n`;
    const text = unit.repeat(Math.ceil(64 * 1024 / unit.length));
    const exec = RegExp.prototype.exec;
    let scanned = 0;
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (input) {
      const result = exec.call(this, input);
      scanned += result?.[0].length ?? 0;
      return result;
    });
    let safe;
    try { safe = room()(text); } finally { spy.mockRestore(); }
    expect(safe).not.toMatch(/p4ss|w0rd123/);
    expect(scanned).toBeLessThan(text.length * 30);
  });
  it.each(['session', 'auth', 'cookie'])('checks quoted %s YAML credentials across Unicode blank rows', (key) => {
    for (const style of ['|', '>']) {
      for (const whitespace of ['\u00a0', '\u2003', '\u202f', '\u3000', '\ufeff', '\v', '\f']) {
        const text = `${key}: ${style}\n  "p4ss,\n${whitespace}\n  w0rd123"\nnext: ordinary`;
        expect(createPublishRedactor({ env: {} })(text)).not.toContain('w0rd123');
        const safe = room()(text);
        expect(safe).not.toMatch(/p4ss|w0rd123/);
        expect(safe).toContain('next: ordinary');
      }
    }
  });
  it('scans nested prose blocks without repeatedly visiting their contents', () => {
    const text = Array.from({ length: 256 }, (_, depth) => `${' '.repeat(depth)}session: |`).join('\n')
      + `\n${' '.repeat(256)}password: |\n${' '.repeat(257)}FixtureSecret99\nordinary`;
    const exec = RegExp.prototype.exec;
    let scanned = 0;
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (input) {
      const result = exec.call(this, input);
      scanned += result?.[0].length ?? 0;
      return result;
    });
    let safe;
    try { safe = room()(text); } finally { spy.mockRestore(); }
    expect(safe).not.toContain('FixtureSecret99');
    expect(safe).toContain('session: |');
    expect(safe).toContain('ordinary');
    expect(scanned).toBeLessThan(text.length * 30);
  });
  it.each([
    ['quoted label', '"token:" ' + "\\'abcdefgh "],
    ['next-line label', '"token:"\n' + "\\'x "],
    ['ambiguous key', "auth: \\'abcdefgh1 "],
  ])('bounds escaped-apostrophe searches after a repeated %s', (_name, unit) => {
    const text = unit.repeat(Math.ceil(64 * 1024 / unit.length));
    const exec = RegExp.prototype.exec;
    let scanned = 0;
    RegExp.prototype.exec = function (input) {
      const result = exec.call(this, input);
      scanned += result?.[0].length ?? 0;
      return result;
    };
    let safe;
    try { safe = room()(text); } finally { RegExp.prototype.exec = exec; }
    expect(typeof safe).toBe('string');
    expect(scanned).toBeLessThan(text.length * 30);
  });
  it('keeps quoted passwords and structured data valid', () => {
    const text = '{"password":"made,up;pass}word","next":"ordinary"}';
    const safe = JSON.parse(room()(text));
    expect(safe.password).toMatch(/^\[REDACTED:/);
    expect(safe.next).toBe('ordinary');
  });
  it('uses room mode by default only for outbound handlers', async () => {
    const text = prose[1];
    const h = protectOutboundHandlers({ send: async (data) => ({ status: 200, body: data }) }, { send: ['text'] });
    expect(await h.send({ text })).toEqual({ status: 200, body: { text } });
    expect(createOutboundRedactor({ env: {} })(text)).toBe(text);
    expect(createPublishRedactor({ env: {} })(text)).not.toBe(text);
  });
});
