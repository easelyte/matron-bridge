import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { attachedRedirectCases, prefixedFormattingCases, strictAmbiguousCases, shellContinuationCases, declaredJoinedValueCases, mixedDeclaredCases, laterEncodedKeyCases, backslashKeyCases, escapedWhitespaceKeyCases, occupiedRoomLabelCases, laterQuotedLabelCases, trailingQuotedLabelCases } from './fixtures/review-continuation-text.js';

describe.each([false, true])('reviewed continuation boundaries (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(attachedRedirectCases)('protects a login after an attached option redirect: $text', ({ text, secret }) => {
    for (const input of [text, `Before.\n${text}\nAfter.`, `\`\`\`sh\n${text}\n\`\`\``]) {
      for (const value of [input, JSON.stringify({ body: input, next: 'ordinary' })]) {
        const safe = redact(value);
        expect(safe).not.toContain(secret);
        expect(safe).toContain('https://example.com/');
        if (value.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
      }
    }
  });
  it.each(['--data=first>/dev/null', '-dfirst>/dev/null', '--data">/dev/null"', "--data'>/dev/null'", '--data\\>/dev/null'])(
    'keeps literal terminators after attached data: %s', prefix => {
      const text = `curl ${prefix} -- -u alice:fixtureletters https://example.com/`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
    });
  it.each(prefixedFormattingCases)('skips marker-prefixed formatting in JSON: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      expect(safe).toContain('The following line stays visible.');
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(['> ', '| ', '1. ', '- [x] '])('preserves multiword prose after marker %s', marker => {
    const text = `password:\n${marker}The next line is prose${marker === '| ' ? ' |' : ''}`;
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      expect(redact(input)).toBe(input);
    }
  });
  it.each(strictAmbiguousCases)('preserves the assignment policy for next-line words: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      if (!roomText || secret === 'hunter2') expect(safe).not.toContain(secret);
      else expect(safe).toBe(input);
      expect(safe).toContain('The following line stays visible.');
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(mixedDeclaredCases)('protects mixed words declared after an empty label: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      if (secret !== 'Fixtureletters29' && text.includes('The following line')) expect(safe).toContain('The following line stays visible.');
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(laterEncodedKeyCases)('recognizes a key after encoded whitespace: $text', ({ text, secret }) => {
    for (let depth = 0, input = text; depth < 4; depth++, input = JSON.stringify({ body: input, next: 'ordinary' })) {
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      if (depth) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(backslashKeyCases)('protects a literal backslash before a secret key: $text', ({ text, secret }) => {
    for (let depth = 0, input = text; depth < 4; depth++, input = JSON.stringify({ body: input, next: 'ordinary' })) {
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      if (depth) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(escapedWhitespaceKeyCases)('keeps the secret reading after an encoded escape: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each([...laterQuotedLabelCases, ...trailingQuotedLabelCases])('protects later decoded secret labels: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary outer field' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      let parsed = safe;
      for (let level = 0; level <= depth; level++) {
        const field = JSON.parse(parsed);
        expect(field.next).toBe('ordinary outer field');
        parsed = field.body;
      }
    }
  });
  it.each(['The next line is ordinary prose.', 'ntoken: fixtureletters', 'rpasswd: fixtureletters', 'ttoken: fixtureletters'])(
    'keeps a later row without a secret label: %s', later => {
      for (const newline of ['\n', '\r\n']) {
        let input = `password: Earlierfixture81${newline}${later}`;
        for (let depth = 0; depth < 3; depth++) {
          input = JSON.stringify({ body: input, next: 'ordinary outer field' });
          const safe = redact(input);
          expect(safe).not.toContain('Earlierfixture81');
          expect(safe).toContain(later);
          expect(JSON.parse(safe).next).toBe('ordinary outer field');
        }
      }
    });
  it('indexes long decoded words without rescanning each suffix', () => {
    const text = JSON.stringify({ body: `password: first\n${'a'.repeat(32000)}`, next: 'ordinary outer field' });
    const started = performance.now();
    const safe = redact(text);
    expect(JSON.parse(safe).next).toBe('ordinary outer field');
    expect(performance.now() - started).toBeLessThan(1000);
  });
  if (roomText) {
    it.each(occupiedRoomLabelCases)('does not declare a word after same-line room prose: $text', ({ text }) => {
      for (let depth = 0, input = text; depth < 4; depth++, input = JSON.stringify({ body: input, next: 'ordinary' })) {
        expect(redact(input)).toBe(input);
      }
    });
    it.each(['pending', 'fixtureletters', 'v12', 'v1.2.3', '12:34', '12:34:56', 'us-east-1'])(
      'keeps ordinary next-line room values: %s', value => {
        for (const key of ['auth', 'session', 'cookie']) for (const separator of [':', '=']) {
          for (const tail of ['', '\nThe following line stays visible.']) {
            let input = `${key}${separator}\n# note\n${value}${tail}`;
            for (let depth = 0; depth < 3; depth++) {
              input = JSON.stringify({ body: input, next: 'ordinary' });
              expect(redact(input)).toBe(input);
            }
          }
        }
      });
  }
  it.each(shellContinuationCases)('protects every joined JSON assignment line: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      expect(safe).toContain('The following line stays visible.');
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(declaredJoinedValueCases)('protects every joined declared JSON value: $text', ({ text, secret }) => {
    let input = text;
    for (let depth = 1; depth <= 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary outer field' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      let decoded = safe;
      for (let level = 0; level < depth; level++) {
        const field = JSON.parse(decoded);
        expect(field.next).toBe('ordinary outer field');
        decoded = field.body;
      }
      expect(decoded).toContain('The following line stays visible.');
    }
  });
  it.each(['\n', '\r\n'])('keeps even-backslash declared values separate: %j', newline => {
    for (const key of ['password', 'api_key', 'DB_PASSWORD']) for (const separator of [':', '=']) {
      for (const formatting of ['', '# note' + newline]) {
        let input = `${key}${separator}${newline}${formatting}firstpart\\\\${newline}lastpart${newline}The following line stays visible.`;
        for (let depth = 0; depth < 3; depth++) {
          input = JSON.stringify({ body: input, next: 'ordinary' });
          const safe = redact(input);
          expect(safe).toContain('lastpart');
          expect(safe).toContain('The following line stays visible.');
          expect(JSON.parse(safe).next).toBe('ordinary');
        }
      }
    }
  });
  it.each(declaredJoinedValueCases.filter(({ text }) => text.startsWith('password')))(
    'keeps the chat and room policy for a joined session value: $text', ({ text, secret }) => {
      let input = text.replace(/^password/, 'session');
      for (let depth = 0; depth < 3; depth++) {
        input = JSON.stringify({ body: input, next: 'ordinary' });
        const safe = redact(input);
        if (roomText) expect(safe).toBe(input);
        else expect(safe).not.toContain(secret);
        expect(safe).toContain('The following line stays visible.');
        expect(JSON.parse(safe).next).toBe('ordinary');
      }
    });
  it.each([0, 2, 4])('keeps a separate next line after %s backslashes', slashes => {
    let input = `PASSWORD=first${'\\'.repeat(slashes)}\nnextword\nThe following line stays visible.`;
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      expect(safe).toContain('nextword');
      expect(safe).toContain('The following line stays visible.');
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it('indexes long chains of continued assignments once', () => {
    const text = JSON.stringify({ body: 'PASSWORD=first\\\n'.repeat(4096) + 'suffixletters\nThe following line stays visible.', next: 'ordinary' });
    const started = performance.now();
    const safe = redact(text);
    expect(safe).not.toContain('suffixletters');
    expect(safe).toContain('The following line stays visible.');
    expect(JSON.parse(safe).next).toBe('ordinary');
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it.each(['"', "'"])('bounds repeated unmasked quoted login candidates: %s', quote => {
    const input = `curl -u ${quote}`.repeat(3000);
    const started = performance.now();
    expect(redact(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it.each([';', '\n', ' then ', '\n\n'])('still scans independent commands after unmasked candidates: %s', join => {
    const text = `curl -u "x curl y"${join}curl -u alice:fixtureletters https://example.com/`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      expect(safe).toContain('https://example.com/');
    }
  });
});
