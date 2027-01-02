import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { curlExpansionOptionCases } from './fixtures/redaction-text.js';

describe.each([false, true])('curl expansion option boundaries (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(curlExpansionOptionCases)('protects later login options after %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      expect(safe).toContain('https://example.com/');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each([
    "'$OPT'", "'$(cmd)'", "'`cmd`'", '\\$OPT', '"\\$OPT"',
    '-d "$X"', '-d "$(cmd)"', '-d "`cmd`"', '--data="${X}"', '-d"$X"',
    '-d "$*"', '-d "${OPTS[*]}"', '-d "${#a[@]}"',
    '-d "${X@Q}"', '-d "${X:-y}"', '-d "${a[*]/x/y}"',
    "-d '${a[@]/x/y}'", '-d "\\${a[@]/x/y}"',
    '$OPT ordinary', '"$OPT" ordinary', '$OPT ""', "$OPT ''", '$OPT --',
    '-d $X ordinary', '-d $(cmd) ordinary', '-d `cmd` ordinary', '-d $X --',
    "$'--data' ordinary", '$"--header" ordinary', "$'--data' --",
  ])('keeps a literal terminator after complete data %s', prefix => {
    const text = `curl ${prefix} -- -u alice:fixtureletters https://example.com/`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
  });
  it.each(['curl $OPT -- ', 'curl -d $X -- ', 'curl --data=$(cmd) -- ',
    'curl -d "${a[@]/x/y}" -- ', 'curl --data="${!pre@}" -- ', "curl $'--data' -- "])(
    'bounds repeated expanding arguments without a login: %s', unit => {
      const text = unit.repeat(4096);
      const started = performance.now();
      expect(redact(text)).toBe(text);
      expect(performance.now() - started).toBeLessThan(1500);
    });
});
