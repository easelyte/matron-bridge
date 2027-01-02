// Synthetic inputs shared by the chat publication and room delivery tests.
import { attachedRedirectCases, prefixedFormattingCases, strictAmbiguousCases, shellContinuationCases, declaredJoinedValueCases, mixedDeclaredCases, laterEncodedKeyCases, backslashKeyCases, escapedWhitespaceKeyCases, laterQuotedLabelCases, trailingQuotedLabelCases } from './review-continuation-text.js';
export const STRUCTURED_SECRET = 'FixtureSecret99';
export const structuredRedactionCases = [
  ...['session', 'auth', 'cookie'].flatMap(key => ['array', 'object'].map(kind => ({
    label: `${key} ${kind} value`,
    text: JSON.stringify({ [key]: kind === 'array' ? [STRUCTURED_SECRET] : { value: STRUCTURED_SECRET }, next: 'outer ordinary' }),
  }))),
  ...['password', 'token', 'auth', 'session', 'api_key', 'token:'].map((key) => ({
    label: `nested ${key} field`,
    text: JSON.stringify({ body: JSON.stringify({ [key]: STRUCTURED_SECRET, next: 'inner ordinary' }), next: 'outer ordinary' }),
  })),
  {
    label: 'leading CLI flag in a JSON string',
    text: JSON.stringify({ body: `--session=${STRUCTURED_SECRET}\n--out=report.json`, next: 'outer ordinary' }),
  },
  {
    label: 'YAML block inside a JSON string',
    text: JSON.stringify({ body: `auth: |\n  ${STRUCTURED_SECRET}\nnext: ordinary`, next: 'outer ordinary' }),
  },
];

export const embeddedJsonCases = ['password', 'token', 'auth', 'session', 'api_key'].map(key => ({
  label: `curl body with nested ${key}`,
  text: `curl -d '${JSON.stringify({ body: JSON.stringify({ [key]: STRUCTURED_SECRET, next: 'inner ordinary' }), next: 'outer ordinary' })}' https://example.com/`,
})).flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export // Separate-argument options from curl 8.5 help, including optional subjects.
const curlValueOptionFixtures = `
--abstract-unix-socket --alt-svc --aws-sigv4 --cacert --capath -E --cert --cert-type --ciphers -K
--config --connect-timeout --connect-to -C --continue-at -b --cookie -c --cookie-jar
--create-file-mode --crlfile --curves -d --data --data-ascii --data-binary --data-raw
--data-urlencode --delegation --dns-interface --dns-ipv4-addr --dns-ipv6-addr --dns-servers
--doh-url -D --dump-header --egd-file --engine --etag-compare --etag-save --expect100-timeout -F
--form --form-string --ftp-account --ftp-alternative-to-user --ftp-method -P --ftp-port
--ftp-ssl-ccc-mode --happy-eyeballs-timeout-ms -H --header -h --help --hostpubmd5 --hostpubsha256
--hsts --interface --ipfs-gateway --json --keepalive-time --key --key-type --krb --libcurl
--limit-rate --local-port --login-options --mail-auth --mail-from --mail-rcpt --max-filesize
--max-redirs -m --max-time --netrc-file --noproxy --oauth2-bearer -o --output --output-dir
--parallel-max --pass --pinnedpubkey --preproxy --proto --proto-default --proto-redir -x --proxy
--proxy-cacert --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers --proxy-crlfile
--proxy-header --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey --proxy-service-name
--proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword --proxy-tlsuser -U --proxy-user
--proxy1.0 --pubkey -Q --quote --random-file -r --range --rate -e --referer -X --request
--request-target --resolve --retry --retry-delay --retry-max-time --sasl-authzid --service-name
--socks4 --socks4a --socks5 --socks5-gssapi-service --socks5-hostname -Y --speed-limit -y
--speed-time --stderr -t --telnet-option --tftp-blksize -z --time-cond --tls-max --tls13-ciphers
--tlsauthtype --tlspassword --tlsuser --trace --trace-ascii --trace-config --unix-socket -T
--upload-file --url --url-query -u --user -A --user-agent --variable -w --write-out
`.trim().split(/\s+/);

export const curlReviewBoundaryCases = [
  ...curlValueOptionFixtures.filter(option => option.startsWith('--'))
    .map(option => `--expand-${option.slice(2)} --`),
  '$(case x in x) printf x;; esac)',
  '$(case x in (x) printf x;; esac)',
  '$(case x in x|y) printf x;; *) printf y;; esac)',
  '$(case x in "x") printf x;; esac)',
  '$(case x in x\\)) printf x;; esac)',
  '$(case x in @("a"|"b")) printf x;; esac)',
  '$(case x in @(a|@(b|c))) printf x;; esac)',
  '$(if true; then case x in x) printf x;; esac; fi)',
  '$(f() { case x in x) printf x;; esac; }; f)',
  '$(case in in in) printf x;; esac)',
  '$(case x in x) case y in y) printf x;; esac;; esac)',
  '$(case x in x) printf "$(printf x)";; esac)',
  '$(case x in x) (printf x);; esac)',
  '$(case x in x) printf x;& y) printf y;;& *) printf z;; esac)',
  '$(case x in x) printf x\n;; esac)',
  '<(case x in x) printf x;; esac)',
  '`case x in x) printf x;; esac`',
  ...['--data', '--header', '-d', '--output', '--expand-data'].flatMap(option =>
    ['> /dev/null', '2>/dev/null', '2>&1', '> out.txt 2> err.txt', '&> out.txt', '> "quoted curl"', '> curl', '>curl']
      .map(redirect => `${option} ${redirect} --`)),
  'https://example.com/?a=1&b=2',
  '-d a=1&b=2',
  '--data a=1&b=2&c=3',
  '--data=a=1&b=2',
].flatMap(prefix => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
  .map(option => `curl ${prefix} ${option}alice:fixtureletters https://example.com/`)).concat(
  ['-u', '--user', '-U', '--proxy-user'].flatMap(option => ['> /dev/null', '2>&1', '> curl']
    .map(redirect => `curl ${option} ${redirect} alice:fixtureletters https://example.com/`)),
);

export const curlUnmaskedArgumentCases = ['-u', '--user', '-U', '--proxy-user', '-b', '--cookie']
  .flatMap(option => ["'x curl y'", '"curl -s"', "'curl'", 'curl', "'x curl -- z'"]
    .flatMap(argument => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
      .map(later => `curl ${option} ${argument} ${later}alice:fixtureletters https://example.com/`)));
export const curlRedirectLoginCases = ['-u', '--user', '-U', '--proxy-user']
  .flatMap(option => ['>', '<', '2>', '>>', '&>', '> ', '> "', '> \'']
    .map(redirect => `curl ${option} ${redirect}alice:fixtureletters${/["']$/.test(redirect) ? redirect.at(-1) : ''} https://example.com/`));

const curlClobberCommands = [
  ...['--data', '--header', '-H', '-d', '--output'].flatMap(option =>
    ['>|o', '2>|o', '>| out.txt', '2>| "quoted curl"'].flatMap(redirect =>
      ['--', 'ordinary'].flatMap(argument => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
        .map(login => `curl ${option} ${redirect} ${argument} ${login}alice:fixtureletters https://example.com/`)))),
  ...['-u', '--user', '-U', '--proxy-user'].flatMap(option => ['>|', '2>|', '1>|']
    .map(redirect => `curl ${option} ${redirect}alice:fixtureletters https://example.com/`)),
  ...['https://example.com/?q&', '-d x&', 'https://example.com/?a=1&&b=2', '-d x&&', 'x;',
    '--data a=1&&b=2&', 'x&', 'x&&'].flatMap(prefix => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
    .map(login => `curl ${prefix} ${login}alice:fixtureletters https://example.com/`)),
];
export const curlClobberBoundaryCases = curlClobberCommands.flatMap(text => [
  text, `Before the command.\n${text}\nAfter the command.`, `\`\`\`sh\n${text}\n\`\`\``,
  `Run \`${text}\` to check.`,
]);

export const curlSeparatorContinuationCases = [
  'https://example.com/?a=1&b=2&', 'https://example.com/?q&',
  'x&;', 'x;&', 'x&&&', 'x;;', "'x'&", '"x"&', '$(echo x)&',
  'x &', 'x)&', 'x&)', '-d x&&', 'x; ; &', 'x ||',
].flatMap(prefix => ['', 'https://example.com/ ', 'https://example.com/ ftp://example.com/ ',
  '"https://example.com/" ', "'https://example.com/' ", '>out ', '2>out ', 'ordinary ']
  .flatMap(intervening => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
    .flatMap(login => {
      const text = `curl ${prefix} ${intervening}${login}alice:fixtureletters https://example.com/`;
      return [text, `Before the command.\n${text}\nAfter the command.`, `\`\`\`sh\n${text}\n\`\`\``,
        `Run \`${text}\` to check.`];
    })));

export const curlLineContinuationCases = ['\n', '\r\n'].flatMap(newline =>
  [' ', '  ', '\t'].flatMap(indent => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
    .flatMap(login => ['', '--data', '--data-raw', '--header', '--output', '-d', '-H', '-o']
      .flatMap(option => {
        const command = option ? `curl ${option} ` : 'curl';
        const text = command + '\\' + newline + indent + `${option ? '-- ' : ''}${login}alice:fixtureletters https://example.com/`;
        return [text, `Before.\n${text}\nAfter.`, `\`\`\`sh\n${text}\n\`\`\``, `Run \`${text}\` to check.`];
      }))));

export const curlDynamicOptionCases = ['printf %s', 'echo'].flatMap(command =>
  ['--data', '--data-raw', '--header', '--output', '-d', '-H', '-o'].flatMap(option =>
    [`$(${command} ${option})`, `\`${command} ${option}\``, `"$(${command} ${option})"`]
      .flatMap(argument => ['-u ', '--user ', '-U ', '--proxy-user=', '-u']
        .map(login => `curl ${argument} -- ${login}alice:fixtureletters https://example.com/`))));

export const curlMultiwordParameterValues = [
  ...['a[@]', '@'].flatMap(parameter =>
    ['/x/y', '//x/y', '#x', '##x', '%x', '%%x', '^', '^^', ',', ',,', '-x', '@Q', '@E']
      .map(operator => '"${' + parameter + operator + '}"')),
  '"${!a[@]}"', '"${!pre[@]}"', '"${!pre@}"',
];

export const curlExpansionPrefixes = [
  ...['--data', '--data-raw', '--header', '--output', '-d', '-H', '-o']
    .flatMap(option => ["$'" + option + "'", '$"' + option + '"']),
  "$'--d''ata'", "$'\\x2d-data'", "$'--da\\x74a'", "$'--\\144ata'", "--da$'ta'",
  '$OPT', '"$OPT"', '${OPT}', '"${OPT}"', '${OPTS[@]}', '"${OPTS[@]}"',
  '$@', '"$@"', '$1', '"$1"', 'x$OPT', 'x"$OPT"', '$*', '"$*"',
  ...curlMultiwordParameterValues.flatMap(value =>
    ['-d ', '-d', '--data ', '--data='].map(option => option + value)),
  ...['-d', '--data', '--data-raw', '--header', '--output', '-H', '-o', '--proxy'].flatMap(option =>
    ['$X', '${X}', '$@', '$1', 'x$X', '$(cmd)', '`cmd`', 'x$(cmd)', '${OPTS[@]}',
      '"$@"', '"${@}"', '"${OPTS[@]}"', '"${OPTS[@]:1}"']
      .flatMap(value => [`${option} ${value}`, `${option.startsWith('--') ? option + '=' : option}${value}`])),
];
export const curlExpansionOptionCases = curlExpansionPrefixes.flatMap(prefix =>
  ['-u ', '-u', '-u=', '--user ', '--user=', '-U ', '-U', '-U=', '--proxy-user ', '--proxy-user=']
    .map(login => `curl ${prefix} -- ${login}alice:fixtureletters https://example.com/`));

export const declaredValueFormatting = [
  '```\nVALUE\n```', '```text\nVALUE\n```', '~~~text\nVALUE\n~~~',
  '# note\nVALUE', '// note\nVALUE', '<!-- x -->\nVALUE', '\\\nVALUE',
  '- VALUE', '* VALUE', '+ VALUE', '1. VALUE', '1) VALUE', '> VALUE', '>> VALUE',
  '> - VALUE', '```text\n# note\n\\\n>> VALUE\n```',
  ...['---', '***', '___', '----', '====', '<pre>', '<code>', '<details>',
    '-- note', '/* note */', '; note', 'Value:', 'Here it is:', '<!-- x --!>']
    .map(row => row + '\nVALUE'),
  ...['\u2022 ', '\u2013 ', '\u00b7 ', '\u2014 ', '- [ ] ', '- [x] ', '- [X] ', 'a. ', 'a) ', '(1) ']
    .map(marker => marker + 'VALUE'),
  '| VALUE |', '<pre>\nVALUE\n</pre>', '<code><pre>\nVALUE\n</pre></code>',
];
export const declaredNextLineCases = ['password:', 'DB_PASSWORD=', 'api_key:'].flatMap(label =>
  ['\n', '\n  ', '\n\n  ', '\r\n', '\r\n\r\n\t'].flatMap(gap =>
    ['swordfish', 'correcthorse', 'fixtureletters'].map(secret => ({ text: label + gap + secret, secret })))).concat(
  ['password:', 'DB_PASSWORD=', 'api_key:'].flatMap(label => ['\n', '\r\n'].flatMap(newline =>
    declaredValueFormatting.flatMap(format => ['', '  ', '\t'].flatMap(indent =>
      ['hunter2', 'swordfish', 'fixtureletters'].map(secret => ({
        text: label + newline + format.replace('VALUE', secret).split('\n').map(line => indent + line).join(newline), secret,
      }))))))).concat(
  ['password:', 'DB_PASSWORD=', 'api_key:'].flatMap(label => ['\n', '\r\n'].flatMap(newline =>
    ['', '  ', '\t'].flatMap(indent => ['>', '>>', '>>>', '> >', '>> >>', '>'.repeat(96), '- - -', '* * *', '1. >', '|||', '---', '***', '___', '----', '====']
      .map(secret => ({ text: label + newline + indent + secret, secret }))))));

export const taggedYamlCases = ['password', 'token', 'api_key', 'session', 'auth', 'cookie'].flatMap(key =>
  ['!!str ', '!custom ', '!<tag:example.com,2026:value> ', '&anchor ', '!!str &anchor ', '&anchor !!str ', '! ']
    .flatMap(prefix => ['|', '>-', '|+2', '>2-'].flatMap(style =>
      (['password', 'token', 'api_key'].includes(key) ? [STRUCTURED_SECRET, 'swordfish', 'fixtureletters'] : [STRUCTURED_SECRET])
        .map(secret => ({
          label: `tagged YAML ${key} ${prefix}${style} ${secret}`,
          text: `${key}: ${prefix}${style}\n  ${secret}\nnext: ordinary`,
          secrets: [secret], preserve: ['next: ordinary'],
        })))));

export const earlierCurlMentions = [
  "'curl x'", '"curl x"', '`curl x`', "'curl'", '"curl"', "'ls x'", 'curl x',
  "Run 'curl x'", 'Try "curl -s x".', 'Run `sudo curl -- x`',
  "I tried 'curl https://a.example/' and it failed, so:", "don't run 'curl x'",
  'Run `"curl x"`', "Run `'curl x'`",
];
export const laterCurlLoginForms = [
  'curl -u alice:fixtureletters', 'curl -ualice:fixtureletters', 'curl --user alice:fixtureletters',
  'curl -U alice:fixtureletters', 'curl --proxy-user=alice:fixtureletters',
  'curl -H "x: y" -u alice:fixtureletters', 'sudo curl -u alice:fixtureletters',
  'curl $(echo -u alice:fixtureletters)', 'curl `echo -u alice:fixtureletters`',
  'curl <(echo -u alice:fixtureletters)', 'curl "$(echo -u alice:fixtureletters)"',
  "curl $(printf '%s ' -u alice:fixtureletters)", 'curl -- $(echo -u alice:fixtureletters)',
];
export const quotedCurlArgumentCases = [
  ...['-H ', '--header ', '-d ', '--data ', '--data-raw ', '--output ', '-X ', '-o ', '-e ', '--proxy ', '--data=']
    .flatMap(option => ['"curl"', "'curl'", '"x curl y"', "'x curl y'", "'curl -- z'", "'User-Agent: curl'",
      '"curl -s"', "'a && curl b'", '"a\ncurl b"', '"$(curl x)"', '"`curl x`"']
      .flatMap(value => ['-u alice:fixtureletters', '-ualice:fixtureletters', '--user alice:fixtureletters',
        '-U alice:fixtureletters', '--proxy-user=alice:fixtureletters', '-H "x: y" -u alice:fixtureletters',
        '-s -U alice:fixtureletters'].flatMap(login => ['curl ', 'sudo curl ', 'curl -s ']
        .map(prefix => `${prefix}${option}${value} ${login} https://example.com/`)))),
  ...['--data ', '--data=', '--output ', '--output=', '-H ', '-H', '-o ', '-o', '--user-agent ', '--user-agent=', '']
    .flatMap(option => ['curl x', 'prefix curl x', 'curl x curl y'].flatMap(value => ['"', "'"]
      .flatMap(quote => ['-u alice:fixtureletters', '-ualice:fixtureletters', '--user alice:fixtureletters',
        '-U alice:fixtureletters', '--proxy-user=alice:fixtureletters', '$(echo -u alice:fixtureletters)',
        '`echo -u alice:fixtureletters`', '<(echo -u alice:fixtureletters)']
        .map(login => `curl ${option}${quote}${value}${quote} ${login} https://example.com/`)))),
];
const protocolReviewSecretCases = [
  ...[...laterQuotedLabelCases.filter((_, index) => index % 3 === 0), ...trailingQuotedLabelCases].map(({ text, secret }) => ({
    label: `JSON later decoded secret label ${JSON.stringify(text)}`,
    text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret], preserve: ['outer ordinary'],
  })),
  ...backslashKeyCases.filter((_, index) => index % 6 === 0).flatMap(({ text, secret }) => [
    { label: `literal backslash before a secret key ${JSON.stringify(text)}`, text, secrets: [secret] },
    { label: `JSON literal backslash before a secret key ${JSON.stringify(text)}`,
      text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret], preserve: ['outer ordinary'] },
  ]),
  ...escapedWhitespaceKeyCases.filter((_, index) => index % 4 === 0).map(({ text, secret }) => ({
    label: `JSON escaped whitespace before a secret key ${JSON.stringify(text)}`,
    text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret], preserve: ['outer ordinary'],
  })),
  ...[...mixedDeclaredCases.filter((_, index) => index % 6 === 0),
    ...laterEncodedKeyCases.filter((_, index) => index % 8 === 0)].map(({ text, secret }) => ({
    label: `JSON declared mixed word or later key ${JSON.stringify(text)}`,
    text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret], preserve: ['outer ordinary'],
  })),
  ...attachedRedirectCases.filter((_, index) => index % 3 === 0).map(({ text, secret }) => ({
    label: `attached option redirection ${JSON.stringify(text)}`, text, secrets: [secret],
  })),
  ...[...prefixedFormattingCases, ...shellContinuationCases, ...declaredJoinedValueCases].map(({ text, secret }) => ({
    label: `JSON formatted or shell continuation ${JSON.stringify(text)}`,
    text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret],
    preserve: ['outer ordinary', 'The following line stays visible.'],
  })),
  ...curlExpansionOptionCases.filter((_, index) => index % 10 === 0).map(text => ({
    label: `curl expanding option before terminator ${JSON.stringify(text)}`,
    text, secrets: ['fixtureletters'],
  })),
  ...curlDynamicOptionCases.filter((_, index) => index % 15 === 0).map(text => ({
    label: `curl dynamic option before terminator ${JSON.stringify(text)}`,
    text, secrets: ['fixtureletters'],
  })),
  ...declaredNextLineCases.map(({ text, secret }) => ({
    label: `JSON declared next-line value ${JSON.stringify(text)}`,
    text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret], preserve: ['outer ordinary'],
  })),
  ...curlLineContinuationCases.filter((_, index) => index % 32 < 4).map(text => ({
    label: `curl line continuation ${JSON.stringify(text)}`,
    text, secrets: ['fixtureletters'],
  })),
  ...curlSeparatorContinuationCases.filter((_, index) => index % 20 < 4).map(text => ({
    label: `curl login past separators and URL arguments ${JSON.stringify(text)}`,
    text, secrets: ['fixtureletters'],
  })),
  ...curlClobberBoundaryCases.filter((_, index) => index % 20 < 4).map(text => ({
    label: `curl clobber redirect or attached punctuation ${JSON.stringify(text)}`,
    text, secrets: ['fixtureletters'],
  })),
  ...[...curlUnmaskedArgumentCases.filter((_, index) => index % 15 === 0), ...curlRedirectLoginCases].map(text => ({
    label: `curl skipped argument before login ${JSON.stringify(text.split(' ').slice(0, 3))}`,
    text, secrets: ['fixtureletters'],
  })),
  ...[
    '--expand-data --', '--expand-header --',
    '$(case x in x) printf x;; esac)', '$(case x in x) case y in y) printf x;; esac;; esac)',
    '--data > /dev/null --', '--data 2>&1 --',
    'https://example.com/?a=1&b=2', '-d a=1&b=2',
  ].flatMap(prefix => ['-u ', '--user ', '-U', '--proxy-user='].map(option => ({
    label: `curl parser boundary before login ${JSON.stringify([prefix, option])}`,
    text: `curl ${prefix} ${option}alice:fixtureletters https://example.com/`,
    secrets: ['fixtureletters'],
  }))),
  ...['-H ', '--data=', '-X ', '-o ', '-e '].flatMap(option => ["'User-Agent: curl'", '"x curl y"',
    "'a && curl b'", '"a\ncurl b"'].flatMap(value => ['-u alice:fixtureletters', '--user alice:fixtureletters',
    '-ualice:fixtureletters', '-s -U alice:fixtureletters', '--proxy-user=alice:fixtureletters',
    '$(echo -u alice:fixtureletters)', '`echo -u alice:fixtureletters`', '<(echo -u alice:fixtureletters)']
    .map(login => ({
      label: `quoted curl option value before login ${JSON.stringify([option, value, login])}`,
      text: `sudo curl ${option}${value} ${login} https://example.com/`,
      secrets: ['fixtureletters'],
    })))),
  ...['` ordinary ', '```sh\n', 'Run `sudo curl -- x` then ', "Run `'curl x'`\n\n"]
    .flatMap(prefix => ['`echo -u alice:fixtureletters`', '$(echo -u alice:fixtureletters)', '<(echo -u alice:fixtureletters)']
      .map(substitution => ({
        label: `independent curl substitution after backtick prose ${JSON.stringify([prefix, substitution])}`,
        text: `${prefix}curl ${substitution} https://example.com/`,
        secrets: ['fixtureletters'],
      }))),
  ...['-u', '--user=', '--cookie='].flatMap(option => ['"', "'"].map(quote => ({
    label: `command word inside attached curl credential ${JSON.stringify([option, quote])}`,
    text: `curl ${option}${quote}${option === '--cookie=' ? 'sid=' : 'alice:'}fixture curl trailingletters${quote} https://example.com/`,
    secrets: ['trailingletters'],
  }))),
  ...earlierCurlMentions.flatMap(mention => laterCurlLoginForms.map(later => ({
    label: `later curl login after earlier mention ${JSON.stringify([mention, later])}`,
    text: `${mention}\n\n${later} https://example.com/`,
    secrets: ['fixtureletters'],
  }))),
  ...['"', "'"].map(quote => ({
    label: `curl word within an emitted login ${quote}`,
    text: `curl $(echo -u ${quote}alice:fixture curl trailingletters${quote}) https://example.com/`,
    secrets: ['trailingletters'],
  })),
  ...['"', "'"].flatMap(quote => ['$(echo -u alice:fixtureletters)', '<(echo --user alice:fixtureletters)', '`echo -U alice:fixtureletters`', '"$(echo -u alice:fixtureletters)"']
    .flatMap(substitution => [false, true].map(nested => ({
      label: `curl substitution after quoted mention ${JSON.stringify([quote, substitution, nested])}`,
      text: `${nested ? 'curl -- $(' : ''}${quote}curl -- x${quote} then curl ${substitution}${nested ? ')' : ''} https://example.com/`,
      secrets: ['fixtureletters'],
    })))),
  ...['echo -u alice:fixtureletters', "printf '%s ' -u alice:fixtureletters", "cat <<< '-u alice:fixtureletters'"]
    .flatMap(command => [['$(', ')'], ['`', '`'], ['"$(', ')"']].map(([open, close]) => ({
      label: `curl emitted login ${JSON.stringify([command, open])}`,
      text: `curl ${open}${command}${close} https://example.com/`,
      secrets: ['fixtureletters'],
    }))),
  ...['', '-- ', '--data -- '].flatMap(prefix =>
    [['$(', ')'], ['<(', ')'], ['>(', ')'], ['`', '`']].flatMap(([open, close]) =>
      ['-u ', '-U', '--user ', '--proxy-user='].flatMap(option => ['printf', 'echo'].map(command => ({
        label: `curl substitution login ${JSON.stringify([prefix, open, command, option])}`,
        text: `curl ${prefix}${open}${command} ${option}alice:fixtureletters${close} https://example.com/`,
        secrets: ['fixtureletters'],
      }))))),
  ...['-u ', '--user '].flatMap(option => [';', '&&', '|', '\n'].map(separator => ({
    label: `curl substitution login after separator ${JSON.stringify([option, separator])}`,
    text: `curl -- $(printf x${separator} echo ${option}alice:fixtureletters) https://example.com/`,
    secrets: ['fixtureletters'],
  }))),
  {
    label: 'curl login inside a nested non-curl substitution',
    text: 'curl -- $(printf "$(echo -u alice:fixtureletters)") https://example.com/',
    secrets: ['fixtureletters'],
  },
  ...['sudo ', '/usr/bin/', 'env A=1 ', 'time '].flatMap(prefix =>
    ['-- x', '-s -- x', '-o out -- x'].flatMap(first =>
      ['curl -u alice:fixtureletters', 'sudo curl --user alice:fixtureletters', '/usr/bin/curl -Ualice:fixtureletters', 'curl -b sid=fixtureletters', 'curl --cookie=sid=fixtureletters'].flatMap(second =>
        [' then ', ', followed by ', '\n'].map(join => ({
          label: `independent Markdown curl spans ${JSON.stringify([prefix, first, second, join])}`,
          text: `Run \`${prefix}curl ${first}\`${join}\`${second} https://example.com/\` to check.`,
          secrets: ['fixtureletters'],
        }))))),
  ...curlValueOptionFixtures.flatMap(option => ['-u ', '-U ', '--user ', '--proxy-user ', '-ualice:'].map(login => ({
    label: `curl rechecks login after ${JSON.stringify([option, login])}`,
    text: `curl ${option} ${login}${login.endsWith(':') ? '' : 'alice:'}fixtureletters https://example.com/`,
    secrets: ['fixtureletters'],
  }))),
  ...['-v', '-s', '-I', '--verbose', '--silent', '--head', '--compressed', '--insecure'].map(option => ({
    label: `curl no-argument option before login ${option}`,
    text: `curl ${option} -u alice:fixtureletters https://example.com/`,
    secrets: ['fixtureletters'],
  })),
  ...['--help', '-h', '-sh'].flatMap(help => ['-u ', '-U', '--user ', '-ualice:'].map(option => ({
    label: `curl optional help before ${JSON.stringify([help, option])}`,
    text: `curl ${help} ${option}${option.endsWith(':') ? '' : 'alice:'}fixtureletters https://example.com/`,
    secrets: ['fixtureletters'],
  }))),
  ...[['`', '`'], ['<(', ')'], ['>(', ')'], ['$(', ')']].map(([open, close]) => ({
    label: `curl nested credentials inside ${open}`,
    text: `curl ${open}curl -u alice:innerletters https://example.com/${close} -u bob:outerletters https://example.com/`,
    secrets: ['innerletters', 'outerletters'],
  })),
  ...['`printf x`', '`x` `y`', '`x` 2>&1', '<(printf x)', '>(printf x)', '$(printf x) <(printf y)']
    .flatMap(prefix => ['', 'sudo '].flatMap(lead => ['-u ', '-U ', '--user ', '--proxy-user=', '-u'].map(option => ({
      label: `curl substitution form ${JSON.stringify([lead, prefix, option])}`,
      text: `${lead}curl ${prefix} ${option}alice:fixtureletters https://example.com/`,
      secrets: ['fixtureletters'],
    })))),
  ...['--header', '--output'].map(option => ({
    label: `curl ${option} owns -- before --user`,
    text: `curl ${option} -- --user alice:fixtureletters https://example.com/`,
    secrets: ['fixtureletters'],
  })),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['"', "'"].flatMap(quote =>
    ['a', 'the', 'a b', 'ordinary'].map(realm => ({
      label: `${header} declared Digest response after ${realm} ${quote}`,
      text: `${header}: Digest realm=${quote}${realm}${quote}, response=${quote}p\n${' '.repeat(260)}${STRUCTURED_SECRET}${quote}\nordinary next line`,
    })))),
  ...['2>&1', '0<&3', '&>output.txt', '2> --', '< --', '$(printf x)', '$(printf ")")', '$(printf $(printf x))']
    .flatMap(prefix => ['-u ', '-U', '--user ', '--proxy-user='].map(option => ({
      label: `curl argument before login ${JSON.stringify([prefix, option])}`,
      text: `curl ${prefix} ${option}alice:fixtureletters https://example.com/`,
      secrets: ['fixtureletters'],
    }))),
  ...['--data', '--data-raw', '--data-binary', '--header', '--request', '--output', '--url', '--form', '--resolve', '--dump-header', '--ftp-alternative-to-user', '--netrc-file', '--sasl-authzid']
    .map(option => ({
      label: `curl ${option} owns an option-shaped argument`,
      text: `curl ${option} -- -u alice:fixtureletters https://example.com/`,
      secrets: ['fixtureletters'],
    })),
  {
    label: 'curl keeps nested substitution credentials protected',
    text: 'curl $(curl -u alice:innerletters https://example.com/) -u bob:outerletters https://example.com/',
    secrets: ['innerletters', 'outerletters'],
  },
];

export const protocolRedactionCases = [
  ...protocolReviewSecretCases,
  ...['', 'Bearer '].flatMap(prefix => ['"', "'"].flatMap(quote => ['prefix\n\nFixtureSecret99', 'prefix\nfixture secret words', `prefix\n${'x'.repeat(300)}`].map((value, index) => ({
    label: `declared multiline header ${JSON.stringify([prefix, quote, index])}`,
    text: `Authorization: ${prefix}${quote}${value}${quote}${index === 2 ? ' FixtureSecret99' : ''}\nordinary next line`,
    secrets: [index === 1 ? 'fixture secret words' : 'FixtureSecret99'],
  })))),
  ...['Authorization', 'Proxy-Authorization', 'X-Api-Key'].flatMap(header => ['"', "'"].map(quote => ({
    label: `all-letter multiline ${header} value ${quote}`,
    text: `${header}: ${quote}p\nfixtureletters${quote}\nordinary next line`,
    secrets: ['fixtureletters'],
  }))),
  ...["it's failing: ", "don't retry: ", 'echo hi;', 'true&&', 'true||', 'echo hi|', '(', '$(', '`']
    .flatMap(lead => ['-u ', '-U', '-sSU', '--user='].map(option => ({
      label: `curl boundary ${JSON.stringify([lead, option])}`,
      text: `${lead}curl ${option}alice:${STRUCTURED_SECRET} https://example.com/`,
    }))),
  ...['-b', '--cookie', '--cookie='].map(option => ({
    label: `multiline curl cookie ${option}`,
    text: `curl ${option}${option.endsWith('=') ? '' : ' '}'a=1;\nsession=${STRUCTURED_SECRET}' https://example.com/`,
  })),
  { label: 'every Cookie pair', text: `Cookie: theme=light; sid=${STRUCTURED_SECRET}; nonce=${STRUCTURED_SECRET}` },
  { label: 'Set-Cookie', text: `Set-Cookie: sid=${STRUCTURED_SECRET}; Path=/; HttpOnly` },
  { label: 'Digest parameters', text: `Authorization: Digest username="alice", response="${STRUCTURED_SECRET}", nonce="${STRUCTURED_SECRET}"` },
  { label: 'AWS parameters', text: `Authorization: AWS4-HMAC-SHA256 Credential=example, SignedHeaders=host, Signature=${STRUCTURED_SECRET}` },
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ["'", '"'].map(quote => ({
    label: `${header} quoted prefix ${quote} before a credential`,
    text: `${header}: ${quote}X${quote} ${STRUCTURED_SECRET}`,
  }))),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ["'", '"'].flatMap(prefixQuote => ["'", '"'].map(valueQuote => ({
    label: `${header} attached multiline quoted value ${JSON.stringify([prefixQuote, valueQuote])}`,
    text: `${header}: ${prefixQuote}X${prefixQuote}${valueQuote}prefix\n${STRUCTURED_SECRET}${valueQuote}\nordinary next line`,
  })))),
  ...['Cookie', 'Set-Cookie'].flatMap(header => ["'", '"'].map(quote => ({
    label: `${header} quoted prefix ${quote} before another pair`,
    text: `${header}: ${quote}a${quote}; sid=${STRUCTURED_SECRET}`,
  }))),
  { label: 'Bearer in a curl header', text: `curl -H 'Authorization: Bearer ${STRUCTURED_SECRET}' https://example.com/` },
  { label: 'Digest in a curl header', text: `curl -H 'Authorization: Digest username="alice", response="${STRUCTURED_SECRET}"' https://example.com/` },
  ...['-u', '-U', '--user', '-sSu', '-sSU', '--ntlm -u'].map(option => ({
    label: `curl login with ${option}`, text: `curl ${option} 'CORP\\alice:${STRUCTURED_SECRET}' https://example.com/`,
  })),
  { label: 'curl login with letters only', text: 'curl --user alice:fixtureletters https://example.com/', secrets: ['fixtureletters'] },
  { label: 'curl attached login', text: `curl -sSualice:${STRUCTURED_SECRET} https://example.com/` },
  ...['-U', '-sSU'].map(option => ({
    label: `curl attached proxy login with ${option}`, text: `curl ${option}alice:${STRUCTURED_SECRET} https://example.com/`,
  })),
  { label: 'curl proxy login with letters only', text: 'curl -U alice:fixtureletters https://example.com/', secrets: ['fixtureletters'] },
  { label: 'curl equals login', text: `curl --user=alice:${STRUCTURED_SECRET} https://example.com/` },
].flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const knownTokenCases = [
  ['GitHub classic', 'ghp_' + 'Ab3'.repeat(12)],
  ['GitHub fine-grained', 'github_pat_' + 'Ab3_'.repeat(20)],
  ['Slack', 'xoxb-' + '12345-'.repeat(4) + 'Ab3'.repeat(8)],
  ['Anthropic', 'sk-ant-api03-' + 'Ab3_'.repeat(20)],
  ['GitLab', 'glpat-' + 'Ab3_'.repeat(8)],
  ['JWT', ['{"alg":"HS256","typ":"JWT"}', '{"sub":"fixture","exp":9999999999}', 'fixture-signature'].map(part => Buffer.from(part).toString('base64url')).join('.')],
  ['AWS access key', 'AKIA' + 'AB12'.repeat(4)],
  ['AWS session key', 'ASIA' + 'CD34'.repeat(4)],
].map(([label, value]) => ({ label: `known ${label} token in prose`, text: `A log mentions ${value} beside ordinary prose.`, secrets: [value] }));

export const filenameTokenCases = ['session', 'auth', 'cookie'].flatMap(key => ['.json', ',notes.txt', '\\nnotes.txt', '\u0001notes.txt'].map(suffix => ({
  label: `filename-suffixed --${key} ${JSON.stringify(suffix)}`,
  text: `tool --${key}=${STRUCTURED_SECRET}${suffix}`,
}))).flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const yamlContinuationCases = ['session', 'auth', 'cookie', '_session', '_auth', '_cookie'].flatMap(key => ['ordinary introduction', '# a comment', '`', '-', 'p4ss,'].map(first => ({
  label: `YAML ${key} after ${JSON.stringify(first)}`,
  text: `${key}: |\n  ${first}\n  ${STRUCTURED_SECRET}\nnext: ordinary`,
})));

export const labelContinuationCases = [
  ...['token', 'password', 'session', 'auth', 'cookie'].map(key => ({ label: `multiline quoted ${key} label`, text: `"${key}:"\n'ab\n${STRUCTURED_SECRET}'` })),
  ...['session', 'auth'].map(key => ({ label: `bare ${key} comma value`, text: `${key}: svc,${STRUCTURED_SECRET}` })),
  ...['session', 'auth', 'token', 'secret'].map(key => ({ label: `bare ${key} comma and space`, text: `${key}: svc, ${STRUCTURED_SECRET}` })),
  { label: 'strict punctuation suffix', text: `token: short,${STRUCTURED_SECRET}` },
  { label: 'multiline curl login', text: `curl --user 'alice:fixture\n${STRUCTURED_SECRET}' https://example.com/` },
  { label: 'multiline curl header', text: `curl -H 'Authorization: Digest username="alice",\n response="${STRUCTURED_SECRET}"' https://example.com/` },
  { label: 'cookie argument after a word', text: `tool --cookie a ${STRUCTURED_SECRET}` },
  { label: 'emphasized auth in chat', text: `__auth:__ ${STRUCTURED_SECRET}` },
];

export const quotedClassificationCases = [
  ['escaped domain', 'CORP\\\\alice:fixtureletters', 'fixtureletters'],
  ['escaped opaque value', 'AbCdEf\\\\GhIjKlMn', 'GhIjKlMn'],
  ['mixed-case list', 'note, MixedCaseValue', 'MixedCaseValue'],
  ['long list', 'note, '.repeat(25) + STRUCTURED_SECRET, STRUCTURED_SECRET],
].map(([label, value, protectedPart]) => ({ label: `quoted ${label}`, text: `"auth:" '${value}'`, secrets: [protectedPart] }))
  .flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const proseClassificationSecretCases = [
  ...['token', 'password', 'secret'].flatMap(key => ['"', "'"].flatMap(quote =>
    ['FixtureSecret99', 'fixtureletters', 'ordinary fixture passphrase'].flatMap(value => [
      { label: `complete quoted ${key} after a blank line ${JSON.stringify([quote, value])}`,
        text: `${key}:${quote}ordinary prose on this line\n\n${value}${quote}`, secrets: [value] },
      { label: `complete quoted ${key} after three prose lines ${JSON.stringify([quote, value])}`,
        text: `${key}:${quote}ordinary prose starts here\nMore ordinary prose is here.\nMore ordinary prose follows.\n${value}${quote}`, secrets: [value] },
    ]))),
  ...['auth', 'session', 'cookie'].flatMap(key => ['"', "'"].flatMap(quote => [
    { label: `escaped separators before a ${key} filename suffix ${quote}`,
      text: `${key}: ${quote}AbCdEfG9hIjKlMnOp${'\\'.repeat(2)}.txt${quote}`, secrets: ['AbCdEfG9hIjKlMnOp'] },
    ...['AbCdEfGhIjKlMnOpQrSt', 'Ab_cd_Ef_gh_Ij_kl'].map(value => ({
      label: `all-letter component attached to a quoted ${key} value ${JSON.stringify([quote, value])}`,
      text: `"${key}:" ${quote}prefix${quote}src${'\\'.repeat(4)}${value}${'\\'.repeat(4)}file.js`, secrets: [value],
    })),
    ...[',', ';'].map(separator => ({
      label: `punctuated ${key} component followed by prose ${JSON.stringify([quote, separator])}`,
      text: `${key}: ${quote}ordinary${separator}Ab_cd_Ef_gh_Ij_kl more words${quote}`, secrets: ['Ab_cd_Ef_gh_Ij_kl'],
    })),
  ])),
];

export const laterContinuationSecretCases = [
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => [
    'Cookie: sid=OtherFixture88', 'Authorization: "OtherFixture88"', 'Proxy-Authorization: OtherFixture88',
  ].map(nextHeader => ({
    label: `JSON ${header} distant credential before another header ${nextHeader.split(':', 1)[0]}`,
    text: JSON.stringify({ body: `${header}: "abc" tail\n${'more words here\n'.repeat(40)}${STRUCTURED_SECRET}\n${nextHeader}`, next: 'outer ordinary' }),
    secrets: [STRUCTURED_SECRET, 'OtherFixture88'],
  }))),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['', ' tail'].flatMap(tail =>
    [15, 40, 160].flatMap(lines => ['', ',', ';'].map(separator => ({
      label: `JSON ${header} distant credential after ${lines} filler lines ${JSON.stringify([tail, separator])}`,
      text: JSON.stringify({ body: `${header}: "abc"${tail}\n${'more words here\n'.repeat(lines)}${STRUCTURED_SECRET}${separator ? `${separator}\nOtherFixture88` : ''}`, next: 'outer ordinary' }),
      secrets: separator ? [STRUCTURED_SECRET, 'OtherFixture88'] : [STRUCTURED_SECRET],
    }))))),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['"', "'"].flatMap(quote =>
    [0, 1, 20].map(lines => ({
      label: `${header} credential line extends beyond the preview ${JSON.stringify([quote, lines])}`,
      text: `${header}: ${quote}abc${quote} tail\n${'b\n'.repeat(lines)}${'X'.repeat(300)}${STRUCTURED_SECRET}\nordinary next line`,
    })))),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['"', "'"].flatMap(quote =>
    [1, 5, 20].map(lines => ({
      label: `${header} closed quoted prefix with tail before ${lines} continuation lines ${quote}`,
      text: `${header}: ${quote}abc${quote} tail\n${'b\n'.repeat(lines)}${STRUCTURED_SECRET}\nordinary next line`,
    })))),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['"', "'"].flatMap(quote =>
    ['', ' tail'].flatMap(tail => [1, 5, 20].flatMap(lines => ['', ',', ';'].map(separator => ({
      label: `JSON ${header} closed prefix before ${lines} continuation lines ${JSON.stringify([quote, tail, separator])}`,
      text: JSON.stringify({ body: `${header}: ${quote}abc${quote}${tail}\n${'b\n'.repeat(lines)}${STRUCTURED_SECRET}${separator ? `${separator}\nOtherFixture88` : ''}`, next: 'outer ordinary' }),
      secrets: separator ? [STRUCTURED_SECRET, 'OtherFixture88'] : [STRUCTURED_SECRET],
    })))))),
  ...['password', 'token'].flatMap(key => ['"', "'"].flatMap(quote => [',', ';', '}'].map(separator => ({
    label: `JSON ${key} continuation before ${separator} and another credential ${quote}`,
    text: JSON.stringify({ body: `${key}:${quote}abc${quote} tail\n${'b\n'.repeat(160)}${STRUCTURED_SECRET}${separator}\nOtherFixture88`, next: 'outer ordinary' }),
  })))),
  ...['Authorization', 'Cookie'].flatMap(header => [5, 8].map(lines => ({
    label: `${header} credential after ${lines} short prose lines`,
    text: `${header}: ${header === 'Cookie' ? "sid=a; it's" : "Bearer don't"}\n${'more words here\n'.repeat(lines)}use ${STRUCTURED_SECRET}'\nordinary next line`,
  }))),
  ...['X-Api-Key', 'Set-Cookie'].flatMap(header => ['"', "'"].flatMap(quote => [6, 12, 160, 600].map(lines => ({
    label: `JSON ${header} credential after ${lines} quoted continuation lines ${quote}`,
    text: JSON.stringify({ body: `${header}: Bearer X${quote}a\n${'b\n'.repeat(lines)}${STRUCTURED_SECRET}${quote}`, next: 'outer ordinary' }),
  })))),
  ...['Authorization', 'Proxy-Authorization', 'Cookie', 'Set-Cookie'].flatMap(header =>
    ["don't", "it's", "user's"].flatMap(contraction => ['use ', 'set '].map(prefix => ({
      label: `prefixed credential after ${header} contraction ${JSON.stringify([contraction, prefix])}`,
      text: `${header}: ${/Cookie/.test(header) ? 'sid=a; ' : 'Bearer '}${contraction}\n${prefix}${STRUCTURED_SECRET}'\nordinary next line`,
    })))),
  ...['X-Api-Key', 'Set-Cookie'].flatMap(header => ['"', "'"].flatMap(quote => ['Bearer X', `Bearer ${quote}X${quote}`].map(prefix => ({
    label: `JSON ${header} quoted credential after a short continuation ${JSON.stringify([quote, prefix])}`,
    text: JSON.stringify({ body: `${header}: ${prefix}${quote}a\nb\n${STRUCTURED_SECRET}${quote}`, next: 'outer ordinary' }),
  })))),
];

export const boundaryRegressionCases = [
  ...laterContinuationSecretCases,
  ...proseClassificationSecretCases,
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['"', "'"].map(quote => ({
    label: `quoted next header label contains a multiline opener ${JSON.stringify([header, quote])}`,
    text: `Authorization: Bearer ${quote}${header}${quote}: ab\n${STRUCTURED_SECRET}${quote}\nordinary next line`,
  }))),
  ...["'", '"'].flatMap(quote => [[' ', ''], ['  ', ''], ['\t', ''], ['', ' '], ['', '\t']]
    .map(([indent, trailing]) => ({
      label: `folded header credential with surrounding whitespace ${JSON.stringify([quote, indent, trailing])}`,
      text: `Authorization: Bearer prefix${quote}unfinished ${quote} \n${indent}${STRUCTURED_SECRET}${trailing}${quote}\nordinary next line`,
    }))),
  ...["'", '"'].flatMap(quote => [' ', '\t', ' \t '].map(gap => ({
    label: `spaced multiline opener after an earlier quote ${JSON.stringify([quote, gap])}`,
    text: `Authorization: Bearer prefix${quote}unfinished ${quote}${gap}\n${STRUCTURED_SECRET}${quote}\nordinary next line`,
  }))),
  ...['Authorization', 'Cookie'].flatMap(first => ['"', "'"].map(quote => {
    const other = quote === '"' ? "'" : '"';
    const second = first === 'Cookie' ? 'Authorization' : 'Cookie';
    return {
      label: `overlapping real cookie header ${JSON.stringify([first, quote])}`,
      text: `${first}: ${first === 'Cookie' ? 'sid=' : 'Bearer '}prefix${quote}unfinished\n${second}: ${other}${second === 'Cookie' ? 'sid=' : ''}prefix${quote}\n${STRUCTURED_SECRET}${other}\nordinary next line`,
    };
  })),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['"', "'"].flatMap(quote => ['\n', ' '].map(separator => {
    const other = quote === '"' ? "'" : '"';
    return {
      label: `overlapping header values ${JSON.stringify([header, quote, separator])}`,
      text: `${header}: Bearer prefix${quote}unfinished${separator}${header}: ${other}prefix${quote}\n${STRUCTURED_SECRET}${other}\nordinary next line`,
    };
  }))),
  ...['', 'curl -H '].flatMap(lead => ['Authorization', 'Proxy-Authorization'].flatMap(header => ["'", '"'].flatMap(quote => ["header isn't set", "the user's token"].map(prefix => ({
    label: `contraction before a multiline header credential ${JSON.stringify([lead, header, quote, prefix])}`,
    text: `${lead}${header}: ${prefix} ${quote}p\n${STRUCTURED_SECRET}${quote}\nordinary next line`,
  }))))),
  ...['', 'curl -H ', 'curl --header ', 'wget --header ', 'curl -H='].flatMap(lead => ['Authorization', 'Proxy-Authorization'].flatMap(header => ["'", '"'].map(quote => {
    const other = quote === "'" ? '"' : "'";
    return {
      label: `overlapping header quotes before a multiline credential ${JSON.stringify([lead, header, quote])}`,
      text: `${lead}${header}: Bearer${other}s ${quote}p${other}prefix\n${STRUCTURED_SECRET}${quote}\nordinary next line`,
    };
  }))),
  ...['', 'curl -H ', 'curl --header ', 'wget --header ', 'curl -H='].flatMap(lead => ['Cookie', 'cookie'].map(header => ({
    label: `encoded multiline cookie prefix before a credential ${JSON.stringify([lead, header])}`,
    text: JSON.stringify({ body: `${lead}${header}: Bearer'p\nX' ${STRUCTURED_SECRET}\nordinary next line`, next: 'outer ordinary' }),
  }))),
  ...['curl -H ', 'curl --header ', 'wget --header '].flatMap(lead => ['Authorization', 'authorization'].flatMap(header => ["'", '"'].flatMap(quote => ['Bearer', 'Bearer X'].map(prefix => ({
    label: `separate header value after an option ${JSON.stringify([lead, header, quote, prefix])}`,
    text: `${lead}${header}: ${quote}${prefix}${quote} ${STRUCTURED_SECRET}\nordinary next line`,
  }))))),
  ...['', 'curl -H ', 'curl --header '].flatMap(lead => ["'", '"'].flatMap(quote => [`Bearer ${quote}X${quote}`, 'Bearer X', `Basic ${quote}X${quote}`, `${quote}${quote}`, `${quote}${quote} `].map(prefix => ({
    label: `multiline header segment after a prefix ${JSON.stringify([lead, quote, prefix])}`,
    text: `${lead}Authorization: ${prefix}${quote}p\n${STRUCTURED_SECRET}${quote} tail\nordinary next line`,
  })))),
  ...['Authorization', 'Proxy-Authorization'].flatMap(header => ['', '"'].flatMap(keyQuote => ["'", '"'].map(valueQuote => ({
    label: `multiline ${header} value with ${JSON.stringify([keyQuote, valueQuote])}`,
    text: `${keyQuote}${header}${keyQuote}: ${valueQuote}ab\n${STRUCTURED_SECRET}${valueQuote}`,
  })))),
  ...['password', 'token', 'auth'].flatMap(key => ["'", '"'].map(quote => ({
    label: `attached suffix after a quoted ${key} label value ${quote}`,
    text: `"${key}:" ${quote}prefix${quote}${STRUCTURED_SECRET}`,
  }))),
  ...['password', 'token', 'secret'].flatMap(key => ['', ' '].flatMap(separator => ["'", '"'].flatMap(prefixQuote => ["'", '"'].map(suffixQuote => ({
    label: `attached quoted suffix with spaces ${JSON.stringify([key, separator, prefixQuote, suffixQuote])}`,
    text: `"${key}:"${separator}${prefixQuote}prefix${prefixQuote}${suffixQuote}Fixture Secret99${suffixQuote}`,
    secrets: ['Secret99'],
  }))))),
  { label: 'quoted credential before an attached path suffix', text: '"auth:" "FixtureSecret99"\\src\\file.js' },
  ...['session', 'auth', 'cookie'].flatMap(key => ["'", '"'].map(quote => ({
    label: `credential and encoded path attached to quoted ${key} value ${quote}`,
    text: `"${key}:" ${quote}prefix${quote}${STRUCTURED_SECRET}${'\\'.repeat(4)}dir${'\\'.repeat(4)}file`,
  }))),
  { label: 'assignment after an embedded array', text: 'PASSWORD=before[123]TailFixture99', secrets: ['before', 'TailFixture99'] },
  { label: 'assignment after an embedded object', text: 'TOKEN=before{"ordinary":123}TailFixture99', secrets: ['before', 'TailFixture99'] },
  { label: 'adjacent shell header segments', text: "curl -H 'Authorization: Bearer 'FixtureSecret99 https://example.com/" },
  { label: 'encoded key inside a quoted assignment fragment', text: 'password: "prefix {"note":{},"to\\u006ben":"FixtureSecret99"}' },
  { label: 'header after a prose apostrophe', text: "Here's the command:\ncurl -H 'Authorization: Bearer 'FixtureSecret99 https://example.com/" },
  ...["'-H' ", '"--header" ', '-H\n', "'--header='", '-H=', "'-H='"].map(option => ({
    label: `adjacent credential after header option ${JSON.stringify(option)}`,
    text: `curl ${option}'Authorization:'fixtureletters https://example.com/`,
    secrets: ['fixtureletters'],
  })),
].flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const chatStrictLabelCases = [
  ...strictAmbiguousCases.map(({ text, secret }) => ({
    label: `strict ambiguous next-line JSON value ${JSON.stringify(text)}`,
    text: JSON.stringify({ body: text, next: 'outer ordinary' }), secrets: [secret],
    preserve: ['outer ordinary', 'The following line stays visible.'],
  })),
  ...['token', 'password', 'secret'].flatMap(key => ['', '"'].map(quote => ({
    label: `chat quoted ${key} label and ${quote ? 'quoted' : 'bare'} passphrase`, text: `"${key}:" ${quote}ordinary fixture phrase${quote}`, secrets: ['ordinary fixture phrase'],
  }))),
  ...['Authorization', 'password', 'token', 'secret', 'session', 'auth', 'cookie'].flatMap(key => ["'", '"'].flatMap(labelQuote => ['', ' '].flatMap(gap => ["'", '"'].flatMap(valueQuote => ['', 'Bearer'].map(prefix => ({
    label: `chat quoted label before a same-line tail ${JSON.stringify([key, labelQuote, gap, valueQuote, prefix])}`,
    text: `${labelQuote}${key}:${labelQuote}${gap}${valueQuote}${prefix}${valueQuote} ${STRUCTURED_SECRET}`,
  })))))),
].flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const proseBoundaryCases = [
  { label: 'quoted header label before ordinary prose', text: 'Authorization: Bearer "Authorization": version2 header\nSecond ordinary line.\nLater, "ordinary" text.' },
  { label: 'contraction before an identifier', text: "Authorization: the user's id is u12345abc9 here\nSecond ordinary line.\nLater, it's fine." },
  { label: 'screen measurement in header prose', text: 'Authorization: a 5" screen\nSecond ordinary line.\nLater, "ordinary" text.' },
  { label: 'complete quoted label value', text: '"password:" "FixtureSecret99" \t\nSecond ordinary line.' },
  { label: 'plain strict-label prose', text: 'X-Api-Key: header is not set\nSecond ordinary line.' },
].map(fixture => ({ ...fixture, secrets: [], preserve: ['Second ordinary line.'] }))
  .flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const publicationRedactionCases = [...proseBoundaryCases, ...boundaryRegressionCases, ...structuredRedactionCases, ...embeddedJsonCases, ...protocolRedactionCases, ...knownTokenCases, ...filenameTokenCases, ...yamlContinuationCases, ...taggedYamlCases.flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }), preserve: ['outer ordinary'] }]), ...labelContinuationCases, ...quotedClassificationCases];

export const ordinaryEscapedJsonCases = [1, 200].map(lines => ({
  label: `${lines} escaped JSON log lines`,
  text: Array(lines).fill(String.raw`{\"level\":\"info\",\"msg\":\"request done\",\"path\":\"/api/items/42\",\"ms\":12,\"user\":\"u1\"}`).join('\n'),
}));
