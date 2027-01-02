export const attachedRedirectCases = ['--data', '-d', '-H', '--header', '--output'].flatMap(option =>
  ['>', '>>', '<', '>|', '&>'].flatMap(redirect =>
    ['-u ', '--user ', '-U', '--proxy-user='].flatMap(login =>
      ['', 'sudo ', '/usr/bin/'].map(prefix => ({
        text: `${prefix}curl ${option}${redirect}/dev/null -- ${login}alice:fixtureletters https://example.com/`,
        secret: 'fixtureletters',
      })))));

export const prefixedFormattingCases = ['password:', 'DB_PASSWORD=', 'api_key:'].flatMap(label =>
  ['> ', '>> ', '| ', '1. ', '- ', '- [x] ', '• ', '(1) ', 'a) '].flatMap(prefix =>
    ['# note', '// note', '-- note', '<!-- note -->', '<!-- note --!>', '```text', '~~~text', 'Value:']
      .map(row => ({
        text: `${label}\n${prefix}${row}${prefix === '| ' ? ' |' : ''}\nfixtureletters\nThe following line stays visible.`,
        secret: 'fixtureletters',
      }))));

export const strictAmbiguousCases = ['auth', 'session', 'cookie'].flatMap(key =>
  [':', '='].flatMap(separator => ['\n', ' \n', '\r\n'].flatMap(gap =>
    ['fixtureletters', 'swordfish', 'hunter2'].map(secret => ({
      text: `${key}${separator}${gap}${secret}\nThe following line stays visible.`, secret,
    })))));

export const shellContinuationCases = ['PASSWORD', 'password', 'api_key'].flatMap(key =>
  [':', '='].flatMap(separator => ['', 'export '].flatMap(prefix =>
    ['\n', '\r\n'].flatMap(newline => [1, 3].flatMap(slashes => [1, 3].map(lines => ({
      text: `${prefix}${key}${separator}first${'\\'.repeat(slashes)}${newline}`
        + `middle${'\\'.repeat(slashes)}${newline}`.repeat(lines - 1)
        + 'suffixletters\nThe following line stays visible.',
      secret: 'suffixletters',
    })))))));

export const declaredJoinedValueCases = ['password', 'api_key', 'DB_PASSWORD'].flatMap(key =>
  [':', '='].flatMap(separator => ['\n', '\r\n'].flatMap(newline =>
    ['', '# note' + newline].flatMap(formatting => [1, 3].flatMap(slashes => [2, 3, 4].map(lines => ({
      text: `${key}${separator}${newline}${formatting}firstpart${'\\'.repeat(slashes)}${newline}`
        + `middlepart${'\\'.repeat(slashes)}${newline}`.repeat(lines - 2)
        + `lastpart${newline}The following line stays visible.`,
      secret: 'lastpart',
    })))))));

export const mixedDeclaredCases = ['auth', 'session', 'cookie'].flatMap(key =>
  [':', '='].flatMap(separator => ['\n', '\r\n'].flatMap(newline =>
    ['', '# note' + newline, '> # note' + newline, '---' + newline].flatMap(formatting =>
      ['hunter2', 'short9', 'Fixtureletters29'].flatMap(secret =>
        ['', newline + 'The following line stays visible.'].map(tail => ({
          text: `${key}${separator}${newline}${formatting}${secret}${tail}`, secret,
        })))))));

export const laterEncodedKeyCases = ['token', 'secret', 'passwd', 'TOKEN', 'password', 'api_key'].flatMap(key =>
  [':', '='].flatMap(separator => ['\n', '\r\n', '\r', '\t'].flatMap(gap =>
    ['', 'ordinary first line' + gap, 'password: FixtureSecret99' + gap].flatMap(prefix =>
      ['', ' '].map(space => ({
        text: `${prefix}${gap}${key}${separator}${space}fixtureletters`,
        secret: 'fixtureletters',
      }))))));

export const backslashKeyCases = ['token', 'refresh_token', 'nonce_secret', 'TOKEN'].flatMap(key =>
  [1, 2, 3, 4].flatMap(slashes => ['', 'ordinary lead ', 'C:\\fixtures', 'ordinary lead C:\\fixtures'].flatMap(prefix =>
    [': ', '='].flatMap(separator => ['', '"', "'"].map(quote => ({
      text: `${prefix}${'\\'.repeat(slashes)}${key}${separator}${quote}fixtureletters${quote}`,
      secret: 'fixtureletters',
    }))))));

export const escapedWhitespaceKeyCases = ['token', 'secret', 'passwd'].flatMap(key =>
  ['n', 'r', 't'].flatMap(escape => [1, 2, 4].flatMap(slashes =>
    ['', 'ordinary lead '].flatMap(prefix => [': ', '='].map(separator => ({
      text: `${prefix}${'\\'.repeat(slashes)}${escape}${key}${separator}fixtureletters`,
      secret: 'fixtureletters',
    }))))));

export const occupiedRoomLabelCases = ['auth', 'session', 'cookie'].flatMap(key =>
  [': ', '='].flatMap(separator => ['ordinary progress notes:', 'the next step is:', 'a summary follows:'].flatMap(prose =>
    ['\n', '\r\n'].flatMap(newline => ['hunter2', 'short9'].map(word => ({
      text: `${key}${separator}${prose}${newline}${word}${newline}The following line stays visible.`,
    }))))));

export const laterQuotedLabelCases = ['token', 'refresh_token', 'rsa_key'].flatMap(key =>
  ['password: Earlierfixture81', 'api_key=Earlierfixture81'].flatMap(first =>
    ['\n', '\r\n'].flatMap(newline => ['"', "'"].flatMap(quote =>
      ['', 'C:\\fixtures\\', '!'].flatMap(prefix => ['', '# note' + newline].flatMap(formatting =>
        [': ', '='].map(separator => ({
          text: `${first}${newline}${formatting}${prefix}${quote}${key}${quote}${separator}fixtureletters`,
          secret: 'fixtureletters',
        }))))))));

export const trailingQuotedLabelCases = ['rsa_key', 'token'].flatMap(key =>
  ['password: Earlierfixture81', 'api_key=Earlierfixture81', 'password:abc', 'api_key=abc'].flatMap(first =>
    ['\n', '\r\n'].flatMap(newline => ['"', "'"].flatMap(quote => [':', '='].map(separator => ({
      text: `${first}${quote}${key}${quote}${separator}${newline}fixtureletters`,
      secret: 'fixtureletters',
    }))))));
