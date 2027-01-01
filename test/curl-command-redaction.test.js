import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { redactProtocolSecrets } from '../lib/protocol-secret-redaction.js';
import { curlDynamicOptionCases, curlLineContinuationCases, curlSeparatorContinuationCases, curlClobberBoundaryCases, curlUnmaskedArgumentCases, curlRedirectLoginCases, curlReviewBoundaryCases, earlierCurlMentions, laterCurlLoginForms, quotedCurlArgumentCases } from './fixtures/redaction-text.js';

describe.each([false, true])('curl command boundaries (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(curlDynamicOptionCases)('protects a login after a dynamically emitted option: %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      expect(safe).toContain('https://example.com/');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(['--data ordinary', '--data ""', "--data ''", '$(printf %s --data) ordinary',
    '$(printf %s --data) ""', "$(printf %s --data) ''"])(
    'keeps a literal terminator after a complete argument %s', prefix => {
      const text = `curl ${prefix} -- -u alice:fixtureletters https://example.com/`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
    });
  it('keeps a second literal terminator after a dynamic argument', () => {
    const text = 'curl $(printf %s --data) -- -- -u alice:fixtureletters';
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
  });
  it('bounds repeated dynamic options without a following login', () => {
    const text = 'curl $(printf %s --data) -- '.repeat(4096);
    const started = performance.now();
    expect(redact(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it.each(curlLineContinuationCases)('protects logins after a shell line continuation: %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      expect(safe).toContain('https://example.com/');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
      if (text.endsWith('After.')) expect(safe).toContain('After.');
    }
  });
  it.each(['--data ""', "--data ''", '--data='])('keeps a quoted or attached empty argument for %s', prefix => {
    const text = `curl ${prefix} -- -u alice:fixtureletters https://example.com/`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
  });
  it.each(['\n', '\r\n'])('retains continuations inside an option word %j', newline => {
    const text = 'curl --da' + '\\' + newline + 'ta -- -u alice:fixtureletters https://example.com/';
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).not.toContain('fixtureletters');
  });
  it.each(['curl > curl; ', 'curl > "curl"; ', "curl > 'curl'; ", 'curl >curl; ', 'curl 2>curl && ', 'curl > curl\n'])(
    'scans the real command after redirection targets: %s', prefix => {
      for (const later of ['curl -u alice:fixtureletters', 'curl $(echo --user alice:fixtureletters)', 'curl -Ualice:fixtureletters']) {
        const text = prefix + later + ' https://example.com/';
        for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
          const safe = redact(input);
          expect(safe).not.toContain('fixtureletters');
          if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
        }
      }
    });
  it.each([...curlSeparatorContinuationCases, ...curlClobberBoundaryCases])('protects logins after clobber redirects or attached punctuation: %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      expect(safe).toContain('https://example.com/');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
      if (text.endsWith('After the command.')) expect(safe).toContain('After the command.');
    }
  });
  it.each([...curlUnmaskedArgumentCases, ...curlRedirectLoginCases])('protects credentials past unmasked words or redirects: %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(curlReviewBoundaryCases)('protects logins after shell argument syntax: %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(['& ', ' && ', ' ; ', ' | '])('retains same-line login protection after %s', separator => {
    const text = `curl -I https://example.com/ ${separator}echo -u alice:fixtureletters`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).not.toContain('fixtureletters');
  });
  it.each(['&', '&&', ';'])('bounds protection after attached %s by the line', separator => {
    for (const tail of [' echo -u alice:fixtureletters', '\n-u alice:fixtureletters', '\tprintf --user alice:fixtureletters']) {
      const text = `curl -I https://example.com/${separator}${tail}`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
        if (tail.startsWith('\n')) expect(redact(input)).toBe(input);
        else expect(redact(input)).not.toContain('fixtureletters');
      }
    }
  });
  it.each(['', 'https://example.com/ '])('scans long punctuation before %s without repeated lookahead', argument => {
    const text = `curl x${'&'.repeat(65536)}${' '.repeat(65536)}${argument}-u alice:fixtureletters https://example.com/`;
    const started = performance.now();
    expect(redact(text)).not.toContain('fixtureletters');
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it.each(['echo', 'printf', 'custom-command', './bin/tool', '/usr/bin/tool'])(
    'conservatively protects same-line login arguments after %s', command => {
      for (const separator of ['&', ';&', ')&&', ' & ', ';', '||']) {
        const text = `curl -I https://example.com/${separator} ${command} -u alice:fixtureletters`;
        for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).not.toContain('fixtureletters');
      }
    });
  it.each(['--expand-data=ordinary', '--expand-header=ordinary', '--expand-output='])('keeps end-of-options after %s', option => {
    const text = `curl ${option} -- -u alice:fixtureletters https://example.com/`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
  });
  it.each(['--expand-user ', '--expand-user=', '--expand-proxy-user='])('masks the complete %s login argument', option => {
    const text = `curl ${option}'alice:fixture curl trailingletters' https://example.com/`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('trailingletters');
      expect(safe).toContain('https://example.com/');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it('bounds lookahead for repeated curl login options', () => {
    const input = 'curl -u '.repeat(2048);
    const started = performance.now();
    expect(redact(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(500);
  });
  it.each([false, true])('keeps large repeated login lookahead linear (JSON %s)', json => {
    const text = 'curl -u '.repeat(32768);
    const input = json ? JSON.stringify({ body: text, next: 'ordinary' }) : text;
    const started = performance.now();
    expect(redact(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it.each(quotedCurlArgumentCases)('keeps quoted argument boundaries before later logins: %s', text => {
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(earlierCurlMentions.flatMap(mention => [' then ', ' and ', '; ', '\n', '\n\n', '\r\n\r\n']
    .flatMap(join => laterCurlLoginForms.map(later => `${mention}${join}${later} https://example.com/`))))(
    'protects later login arguments after earlier text: %s', text => {
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
        const safe = redact(input);
        expect(safe).not.toContain('fixtureletters');
        if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
      }
    });
  it.each(['-HUpgrade-Insecure-Requests:1', '-HUser-Agent:fixture', '-dUser:value', '-XUser:value', '-oUser:value', '-AUser:value'])(
    'keeps the argument owned by %s', option => {
      const text = `curl ${option} https://example.com/`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
    });
  it.each([';', '&&', '||', '|', ')', '\n'])(
    'stops credential options at a newline rather than punctuation %j', separator => {
      const text = `curl -I https://example.com/${separator} echo -u alice:fixtureletters`;
      if (separator === '\n') expect(redact(text)).toBe(text);
      else expect(redact(text)).not.toContain('fixtureletters');
    });
  it.each(['--verbose', '--silent', '--insecure', '--compressed', '--data=ordinary', '--data=', '2> output.txt'])(
    'keeps a real end-of-options marker after %s', option => {
      const text = `curl ${option} -- -u alice:fixtureletters https://example.com/`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
    });
  it.each([';', '&&', '||', '|', '\n'])(
    'protects later login options on the same line as a substitution %j', separator => {
      const text = `curl $(printf x) https://example.com/${separator} echo -u alice:fixtureletters`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
        if (separator === '\n') expect(redact(input)).toBe(input);
        else expect(redact(input)).not.toContain('fixtureletters');
      }
    });
  it('keeps prose outside a Markdown command', () => {
    const text = '`curl -I https://example.com/` then `echo -u alice:fixtureletters`';
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
  });
  it.each(['sudo ', '/usr/bin/', 'env A=1 ', 'time '])('keeps unrelated spans after %s', prefix => {
    const text = `Run \`${prefix}curl -- x\` then \`echo -u alice:fixtureletters\` to check.`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
  });
  it.each(['$(printf -u alice:fixtureletters)', '`echo --user alice:fixtureletters`', '<(echo -Ualice:fixtureletters)'])(
    'leaves non-curl substitutions independent: %s', substitution => {
      for (const text of [`printf -u alice:fixtureletters`, `echo ${substitution}`, `curl -- x\necho ${substitution}`]) {
        for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).toBe(input);
      }
    });
  it.each(['$(printf -u alice:fixtureletters)', '`echo --user alice:fixtureletters`', '<(echo -Ualice:fixtureletters)'])(
    'protects an emitted login after same-line punctuation: %s', substitution => {
      const text = `curl -- x; echo ${substitution}`;
      for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) expect(redact(input)).not.toContain('fixtureletters');
    });
  it.each(['"', "'"])('protects nested credentials after end-of-options with quoted parentheses %s', quote => {
    for (const option of ['--user alice:fixtureletters', '-b sid=fixtureletters']) {
      for (const text of [
        `curl -- $(curl -o ${quote})${quote}) curl ${option} https://example.com/`,
        `curl -- $(curl -o ${quote})${quote}; curl ${option} https://example.com/)`,
      ]) for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
        const safe = redact(input);
        expect(safe).not.toContain('fixtureletters');
        if (input.startsWith('{')) expect(JSON.parse(safe).next).toBe('ordinary');
      }
    }
  });
  it('retains complete quoted login values containing shell separators', () => {
    const text = `curl -u 'alice:fixture;with|parts' https://example.com/`;
    expect(redact(text)).not.toContain('fixture;with|parts');
    expect(redact(text)).toContain(' https://example.com/');
  });
});


it.each(['redirections', 'substitutions', 'backticks', 'process substitutions', 'nested substitutions', 'nested process substitutions'])(
  'scans large curl %s without repeated suffix work', family => {
    const text = family.startsWith('nested ')
      ? (family === 'nested substitutions' ? 'curl $(' : 'curl <(').repeat(4096) + 'curl -u alice:fixtureletters https://example.com/' + ')'.repeat(4096)
      : (family === 'redirections'
        ? 'curl 2>&1 --data -- -u alice:fixtureletters https://example.com/; '
        : family === 'backticks' ? 'curl `printf x` -u alice:fixtureletters https://example.com/; '
        : family === 'process substitutions' ? 'curl <(printf x) -u alice:fixtureletters https://example.com/; '
        : 'curl $(printf x) -u alice:fixtureletters https://example.com/; ').repeat(1200);
    const started = performance.now();
    const safe = redactProtocolSecrets(text, () => 'fixture');
    expect(performance.now() - started).toBeLessThan(1500);
    expect(safe).not.toContain('fixtureletters');
  });

it('scans many independent Markdown commands without rescanning their suffixes', () => {
  const text = 'Run `sudo curl -- x` then `curl -u alice:fixtureletters https://example.com/` to check. '.repeat(1500);
  const started = performance.now();
  const safe = redactProtocolSecrets(text, () => 'fixture');
  expect(performance.now() - started).toBeLessThan(1500);
  expect(safe).not.toContain('fixtureletters');
});

it('scans nested non-curl substitutions on curl commands without repeated suffix work', () => {
  const text = 'curl -- ' + '$(printf '.repeat(4096) + '-u alice:fixtureletters' + ')'.repeat(4096);
  const started = performance.now();
  const safe = redactProtocolSecrets(text, () => 'fixture');
  expect(performance.now() - started).toBeLessThan(1500);
  expect(safe).not.toContain('fixtureletters');
});

it('scans a large nested curl argument once across non-curl ancestors', () => {
  const text = 'curl -- ' + '$(printf '.repeat(1024) + 'curl --user alice:' + 'x'.repeat(65536) + ')'.repeat(1024);
  const started = performance.now();
  const safe = redactProtocolSecrets(text, () => 'fixture');
  expect(performance.now() - started).toBeLessThan(1500);
  expect(safe).not.toContain('x'.repeat(64));
});

it.each(['curl -u alice:fixtureletters', 'curl $(echo -u alice:fixtureletters)'])(
  'protects later commands without repeatedly scanning quoted mentions: %s', later => {
    const text = "'curl x' then ".repeat(4096) + later;
    const started = performance.now();
    const safe = redactProtocolSecrets(text, () => 'fixture');
    expect(performance.now() - started).toBeLessThan(1500);
    expect(safe).not.toContain('fixtureletters');
  });

it.each(['"', "'"])('scans curl words inside large quoted arguments linearly: %s', quote => {
  for (const text of [
    `curl -d ${quote}a curl b${quote} -u alice:fixtureletters; `.repeat(2400),
    `curl -d ${quote}${'curl x '.repeat(12000)}${quote} -u alice:fixtureletters`,
  ]) {
    const started = performance.now();
    const safe = redactProtocolSecrets(text, () => 'fixture');
    expect(performance.now() - started).toBeLessThan(1500);
    expect(safe).not.toContain('fixtureletters');
  }
});

it('does not rescan suffixes after repeated curl redirection targets', () => {
  const text = 'curl > '.repeat(4096);
  const started = performance.now();
  expect(redactProtocolSecrets(text, () => 'fixture')).toBe(text);
  expect(performance.now() - started).toBeLessThan(1000);
});
