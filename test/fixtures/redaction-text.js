// Synthetic inputs shared by the chat publication and room delivery tests.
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

export const protocolRedactionCases = [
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

export const boundaryRegressionCases = [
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
  ...['token', 'password', 'secret'].flatMap(key => ['', '"'].map(quote => ({
    label: `chat quoted ${key} label and ${quote ? 'quoted' : 'bare'} passphrase`, text: `"${key}:" ${quote}ordinary fixture phrase${quote}`, secrets: ['ordinary fixture phrase'],
  }))),
  ...['Authorization', 'password', 'token', 'secret', 'session', 'auth', 'cookie'].flatMap(key => ["'", '"'].flatMap(labelQuote => ['', ' '].flatMap(gap => ["'", '"'].flatMap(valueQuote => ['', 'Bearer'].map(prefix => ({
    label: `chat quoted label before a same-line tail ${JSON.stringify([key, labelQuote, gap, valueQuote, prefix])}`,
    text: `${labelQuote}${key}:${labelQuote}${gap}${valueQuote}${prefix}${valueQuote} ${STRUCTURED_SECRET}`,
  })))))),
].flatMap(fixture => [fixture, { ...fixture, label: `JSON ${fixture.label}`, text: JSON.stringify({ body: fixture.text, next: 'outer ordinary' }) }]);

export const publicationRedactionCases = [...boundaryRegressionCases, ...structuredRedactionCases, ...embeddedJsonCases, ...protocolRedactionCases, ...knownTokenCases, ...filenameTokenCases, ...yamlContinuationCases, ...labelContinuationCases, ...quotedClassificationCases];

export const ordinaryEscapedJsonCases = [1, 200].map(lines => ({
  label: `${lines} escaped JSON log lines`,
  text: Array(lines).fill(String.raw`{\"level\":\"info\",\"msg\":\"request done\",\"path\":\"/api/items/42\",\"ms\":12,\"user\":\"u1\"}`).join('\n'),
}));
