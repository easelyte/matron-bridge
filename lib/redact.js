import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shouldRedactRoomKey, redactRoomSecretValues } from './room-text-redaction.js';
import { isExtraRoomKey } from './room-extra-rules.js';
import { redactJsonText, redactJsonFragments } from './json-text-redaction.js';
import { redactProtocolSecrets } from './protocol-secret-redaction.js';
import { redactKnownSecrets } from './known-secret-redaction.js';
import { redactPrivateKeys } from './pem-redaction.js';

// Random per-process key for redaction markers. A marker embeds a short digest
// so identical secrets correlate WITHIN a run (the useful property — you can see
// the same credential recurring). A bare sha256 prefix of the plaintext also has
// that property, but it is a 32-bit fingerprint of the secret itself: for the
// low-entropy secrets people actually type — a PIN, a short password, a
// passphrase from a small space — an attacker who reads the journal can
// enumerate candidates, hash each, and confirm a guess offline with certainty,
// making the redactor do the opposite of its job for exactly the weakest
// secrets. HMAC-ing under a key minted at process start keeps the within-run
// correlation while making the marker meaningless to anyone without the key.
const MARKER_KEY = randomBytes(32);

// Operator-supplied extra patterns run over every published string on the
// bridge's event loop. A pattern with catastrophic backtracking is easy to write
// by accident (`(\s+)+$`-style) and would stall the whole bridge — every Claude
// session, not just the Codex view — on a large input. The policy file is
// operator-supplied so this is a footgun rather than an attack surface, but the
// failure mode is bad enough to bound: run the extra patterns only below this
// size. The vetted built-in baseline (key-name / PEM / env-dump) always runs.
const DEFAULT_MAX_OPERATOR_PATTERN_BYTES = 256 * 1024;

// What to do with a payload that exceeds the operator-pattern size bound. The
// previous behavior was 'skip' — publish the whole payload with only the baseline
// applied — which turns the liveness guard above into a CONFIDENTIALITY hole:
// operator patterns exist precisely because the baseline is insufficient for that
// host, and a >256 KiB payload (a `cat` of a config dump, a verbose deploy log) is
// exactly the shape most likely to carry the thing those rules guard. On a publish
// path the safe failure direction is not-publish, so the default is now fail-closed:
//   - 'truncate' (default): redact the bounded head (cut on a line boundary so a
//       secret isn't split), drop the rest, and annotate the drop. Bounds regex
//       work to the head while never publishing un-redacted tail bytes.
//   - 'drop': withhold the payload entirely, publishing only an annotation.
//   - 'skip': legacy fail-open — full payload, operator patterns skipped. Opt-in.
const OVERSIZE_POLICIES = new Set(['truncate', 'drop', 'skip']);
const DEFAULT_OVERSIZE_POLICY = 'truncate';

function resolveOversizePolicy(explicit, env) {
  if (typeof explicit === 'string' && OVERSIZE_POLICIES.has(explicit)) return explicit;
  const fromEnv = typeof env?.MATRON_REDACT_OVERSIZE_POLICY === 'string'
    ? env.MATRON_REDACT_OVERSIZE_POLICY.trim()
    : '';
  if (OVERSIZE_POLICIES.has(fromEnv)) return fromEnv;
  return DEFAULT_OVERSIZE_POLICY;
}

// Relative location of an OPTIONAL extra-pattern policy under an explicitly
// supplied workspaceRoot. There is no built-in absolute default path — when no
// policy is configured the redactor falls back to the built-in secret-key /
// PEM / env-dump baseline (see createPublishRedactor).
const REDACTOR_CONFIG_PARTS = ['config', 'redactor.yaml'];

function secretMarker(value) {
  return createHmac('sha256', MARKER_KEY).update(value, 'utf8').digest('hex').slice(0, 8);
}

function compilePythonPattern(source) {
  let flags = 'g';
  let caseInsensitive = false;
  const javascriptSource = source.replaceAll('(?i)', () => {
    caseInsensitive = true;
    return '';
  });
  if (caseInsensitive) flags += 'i';

  // A policy's \s, \b, \d, \w and lookaheads translate directly.
  // Both engines intentionally use ASCII-oriented token
  // syntax; Unicode case-folding/class behavior remains an edge if future
  // patterns add non-ASCII text. Reject only Python constructs that JavaScript
  // would otherwise miscompile instead of rejecting supported syntax.
  if (/\\[AZ]|\(\?P[<=]|\(\?#|\(\?\(/.test(javascriptSource) ||
      /\(\?[aiLmsux-]+:/.test(javascriptSource)) {
    throw new Error('redactor regex uses unsupported Python semantics');
  }
  try {
    return new RegExp(javascriptSource, flags);
  } catch (error) {
    throw new Error('redactor regex cannot be translated to JavaScript', { cause: error });
  }
}

const SECRET_KEY_SEGMENT = /^(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY|CREDENTIAL|BEARER)$/i;
// AUTHORIZATION: the HTTP header as curl -v / raw request dumps print it —
// `Authorization: Bearer <token>` — carries the whole credential as its value.
const SECRET_KEY_EXACT = /^(?:AUTH|(?:PROXY-)?AUTHORIZATION|SESSION|(?:SET-)?COOKIE)$/i;
// Prose distinguishes quoted labels from values, but a label used
// as an assignment key ("password:": "value") must still mask that value.
const ROOM_QUOTED_KEY_VALUE = /(^|[^A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)(?::(?=["']))?\2([^\S\r\n]*[:=][^\S\r\n]*)(?:"((?:\\[^\r\n]|[^"\\\0\r\n])*)"|'((?:\\[^\r\n]|[^'\\\0\r\n])*)')/gm;
// Actual assignments can carry multiline quoted credentials, including
// inline assignments. The room scanner checks quoted-label boundaries first.
const ROOM_STRUCTURED_QUOTED_KEY_VALUE = /(^|[^A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)(?::(?=["']))?\2(\s*[:=]\s*)(?:"((?:\\[\s\S]|[^"\\\0])*)"|'((?:\\[\s\S]|[^'\\\0])*)')/gm;
const YAML_BLOCK_HEADER = /^([ \t]*)(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\2([^\S\r\n]*:[^\S\r\n]*)((?:[!&][^\s]*[^\S\r\n]+)*[|>](?:[1-9][+-]?|[+-][1-9]?)?[^\r\n]*)(\r\n?|\n|$)/gm;
// A secret-named CLI flag whose value is separated by whitespace or `=`, e.g.
// `curl --password hunter2` or `--api-key=abc`. The leading dashes keep these
// out of ordinary assignment rules (whose key must be preceded
// by start-of-string or a non-[alnum._-] char that a `-` is not), so a raw
// credential would otherwise reach the journal untouched. The value is the next
// quoted string or whitespace-delimited token, never spanning a newline. A flag
// preceded by a path separator (`/--x`) is intentionally excluded via the
// horizontal-whitespace-or-start boundary.
const SECRET_CLI_FLAG =
  /(^|[^\S\r\n])(-{1,2}[A-Za-z][A-Za-z0-9-]*)(=|[^\S\r\n]+)("(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[^\s]+)/g;

function isSecretKey(key) {
  key = key.replace(/^_+(?=(?:auth|session|cookie)$)/i, '');
  const segments = key.split(/[_.-]+/).filter(Boolean);
  const hasKeySuffix = segments.length > 1 && /^KEY$/i.test(segments.at(-1));
  return SECRET_KEY_EXACT.test(key) || hasKeySuffix ||
    segments.some(keySegment => SECRET_KEY_SEGMENT.test(keySegment));
}

function indentationWidth(line) {
  return /^[ \t]*/.exec(line)?.[0].length ?? 0;
}

function redactYamlBlockSecretValues(value, roomText) {
  const headers = new Map();
  YAML_BLOCK_HEADER.lastIndex = 0;
  for (const header of value.matchAll(YAML_BLOCK_HEADER)) {
    if (isSecretKey(header[3]) && header[6]) headers.set(header.index, header);
  }
  if (!headers.size) return value;
  const stack = [];
  const ranges = [];
  const finish = end => {
    const frame = stack.pop();
    if (!frame.content || !frame.redact) return;
    const [match, indent, quote, key, separator, , newline] = frame.header;
    const contentStart = frame.header.index + match.length;
    const marker = `[REDACTED:secret-key:${secretMarker(value.slice(contentStart, end))}]`;
    ranges.push({ start: frame.header.index, end, replacement: `${indent}${quote}${key}${quote}${separator}${marker}${newline}` });
  };
  const checkLine = (frame, line) => {
    if (frame.redact) return;
    const key = frame.header[3];
    const content = line.trimStart();
    if (shouldRedactRoomKey(key, content, isSecretKey, /^["']/.test(content))) { frame.redact = true; return; }
    if (frame.preview === null) {
      frame.quote = content[0] === '"' || content[0] === "'" ? content[0] : '';
      frame.preview = '';
      frame.previewDone = !frame.quote && !/[,;]$/.test(content);
      frame.first = true;
    }
    if (frame.previewDone) return;
    // Indentation and blank rows do not consume the bounded content preview.
    // A closing quote ends the value, so later prose cannot change its class.
    let index = frame.first && frame.quote ? 1 : 0;
    frame.first = false;
    for (; index < content.length && frame.preview.length < 256; index++) {
      const ch = content[index];
      if (frame.quote && ch === frame.quote) {
        if (ch === "'" && content[index + 1] === "'") { frame.preview += "'"; index++; continue; }
        frame.previewDone = true; break;
      }
      frame.preview += ch;
      if (frame.quote !== "'" && ch === '\\' && index + 1 < content.length && frame.preview.length < 256) frame.preview += content[++index];
    }
    if (shouldRedactRoomKey(key, frame.preview, isSecretKey, true)) frame.redact = true;
    if (frame.preview.length >= 256) frame.previewDone = true;
    else if (!frame.previewDone) frame.preview += '\n';
  };
  // Only the innermost block owns a content line. Nested blocks check their
  // own contents; a parent never repeatedly scans the same suffix.
  for (const row of value.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    if (!row[0]) continue;
    const line = row[0].replace(/(?:\r\n?|\n)$/, '');
    const nonblank = line.trim() !== '';
    const width = indentationWidth(line);
    if (nonblank) {
      while (stack.length) {
        const frame = stack.at(-1);
        if (width > frame.indent && (frame.contentIndent === null || width >= frame.contentIndent)) break;
        finish(row.index);
      }
    }
    const frame = stack.at(-1);
    if (frame) {
      frame.content = true;
      if (nonblank) {
        frame.contentIndent ??= width;
        checkLine(frame, line);
      }
    }
    const header = headers.get(row.index);
    if (header) stack.push({ header, indent: width, contentIndent: null, content: false,
      redact: !roomText || shouldRedactRoomKey(header[3], '', isSecretKey), preview: null, previewDone: false });
  }
  while (stack.length) finish(value.length);
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const parts = [];
  let through = 0;
  for (const range of ranges) {
    if (range.start < through) continue;
    parts.push(value.slice(through, range.start), range.replacement);
    through = range.end;
  }
  return parts.join('') + value.slice(through);
}

function redactSecretKeyValues(value, roomText = false, generatedMarkers = new Set()) {
  const protectedHeader = (key, content) => {
    if (!/^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i.test(key)) return false;
    const marker = /^(?:\\*["'])?(\[REDACTED:secret-key:[a-f0-9]{8}\])/.exec(content)?.[1];
    return marker !== undefined && generatedMarkers.has(marker);
  };
  let output = redactPrivateKeys(value, secretMarker);
  output = redactYamlBlockSecretValues(output, roomText);
  return redactRoomSecretValues(output, {
    isSecretKey, secretMarker, quotedKeyValue: ROOM_QUOTED_KEY_VALUE,
    structuredQuotedKeyValue: ROOM_STRUCTURED_QUOTED_KEY_VALUE, secretCliFlag: SECRET_CLI_FLAG,
    protectedHeader, strictAssignments: !roomText,
  });
}

function redactStructuredSecrets(value, roomText) {
  const generatedMarkers = new Set();
  const budget = { remaining: value.length * 8 };
  const redactLeaf = text => {
    const blocks = redactYamlBlockSecretValues(redactProtocolSecrets(text, secretMarker, generatedMarkers, { structured: true }), roomText);
    // Keep encoded control characters within their source value while the
    // room scanner checks it. A leading space makes an initial CLI flag
    // visible without allowing it to consume a neighbouring JSON field.
    const checked = redactSecretKeyValues(JSON.stringify(` ${blocks}`), roomText, generatedMarkers);
    const decoded = JSON.parse(checked).slice(1);
    return redactKnownSecrets(decoded, secretMarker);
  };
  const callbacks = {
    redactKey: name => redactKnownSecrets(name, secretMarker),
    redactText: text => redactJsonFragments(text, callbacks, redactLeaf, budget),
    redactProperty: (name, token, source) => {
      const key = name.replace(/:$/, '');
      const secretKey = name => isSecretKey(name) || (roomText && isExtraRoomKey(name));
      if (!secretKey(key)) return null;
      const content = token.startsWith('"') ? JSON.parse(token) : token;
      if (roomText && content === '') return null;
      const cookieHeader = /^(?:set-)?cookie$/i.test(key) && /^[\w.!#$%&*+^|~-]+\s*=/.test(content);
      const container = token === '{' || token === '[';
      if (roomText && !container && !cookieHeader && !shouldRedactRoomKey(key, content, secretKey, true)) return null;
      const secret = token.startsWith('"') ? content : source();
      return JSON.stringify(`[REDACTED:secret-key:${secretMarker(secret)}]`);
    },
  };
  return redactJsonText(value, callbacks, budget) ?? redactJsonFragments(value, callbacks,
    text => redactSecretKeyValues(redactProtocolSecrets(text, secretMarker, generatedMarkers), roomText, generatedMarkers), budget);
}

function parseScalar(source) {
  const value = source.trim();
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    return JSON.parse(value);
  }
  if (/^[A-Za-z0-9_-]+$/.test(value)) return value;
  throw new Error('redactor config contains an unsupported scalar');
}

// A strict structural parser for the deliberately small canonical schema.
// Rejecting every unknown/malformed node is safer than accepting a partial
// policy when a full YAML dependency is not available in this bridge.
export function parseRedactorConfig(source) {
  if (typeof source !== 'string') throw new TypeError('redactor config must be text');
  const lines = source.split(/\r?\n/)
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => text.trim() && !/^\s*#/.test(text));
  if (lines[0]?.text.trim() === '---') lines.shift();
  if (lines.at(-1)?.text.trim() === '...') lines.pop();
  if (lines.shift()?.text !== 'patterns:') throw new Error('redactor config must contain patterns');

  const entries = [];
  let current = null;
  for (const { text, line } of lines) {
    const item = /^ {2}- (name|regex):\s*(.+)$/.exec(text);
    const property = /^ {4}(name|regex):\s*(.+)$/.exec(text);
    if (item) {
      if (current) entries.push(current);
      current = {};
      current[item[1]] = parseScalar(item[2]);
    } else if (property && current) {
      if (Object.hasOwn(current, property[1])) {
        throw new Error(`duplicate redactor property at line ${line}`);
      }
      current[property[1]] = parseScalar(property[2]);
    } else {
      throw new Error(`unsupported redactor YAML at line ${line}`);
    }
  }
  if (current) entries.push(current);
  if (entries.length === 0) throw new Error('redactor config has no patterns');
  return entries.map((entry, index) => {
    if (typeof entry.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.name) ||
        typeof entry.regex !== 'string' || entry.regex.length === 0 ||
        Object.keys(entry).length !== 2) {
      throw new Error(`invalid redactor pattern at index ${index}`);
    }
    return { name: entry.name, compiled: compilePythonPattern(entry.regex) };
  });
}

function expandHome(value, homedir = os.homedir()) {
  if (value === '~') return homedir;
  if (value.startsWith(`~${path.sep}`)) return path.join(homedir, value.slice(2));
  return value;
}

// Resolve the OPTIONAL extra-pattern policy file. Precedence: explicit
// configPath, then the MATRON_REDACTOR_CONFIG env var, then a conventional
// location under an explicitly supplied workspaceRoot. When none is given this
// returns null and the redactor uses its built-in baseline only.
export function resolveRedactorConfigPath({
  workspaceRoot,
  configPath,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const selected = configPath ?? env.MATRON_REDACTOR_CONFIG ?? (
    typeof workspaceRoot === 'string'
      ? path.join(workspaceRoot, ...REDACTOR_CONFIG_PARTS)
      : null
  );
  if (typeof selected !== 'string' || selected.length === 0) return null;
  return path.resolve(expandHome(selected, homedir));
}

export class PublishRedactionLimitError extends Error {
  constructor() {
    super('record exceeds the configured secret-pattern processing limit');
    this.name = 'PublishRedactionLimitError';
  }
}

/**
 * Build the shared publish-side secret redactor. The built-in secret-key /
 * private-key-PEM / env-dump patterns are always applied as the baseline. An
 * optional YAML policy (resolved via configPath / MATRON_REDACTOR_CONFIG /
 * workspaceRoot) adds extra value-format rules on top; it is loaded once,
 * lazily. When no policy is configured the baseline is used on its own. If a
 * policy IS configured but fails to load/compile, the adapter latches closed
 * so callers drop the event or omit the optional field rather than publishing
 * under a partial policy. Outbound routes opt into roomText to distinguish
 * prose after session/auth/cookie labels and cover URI userinfo and whole-line
 * passwords. Session chat publication keeps the default rules.
 */
export function createPublishRedactor({
  workspaceRoot,
  configPath,
  env = process.env,
  homedir = os.homedir(),
  readFileSyncFn = readFileSync,
  log = console,
  maxOperatorPatternBytes = DEFAULT_MAX_OPERATOR_PATTERN_BYTES,
  oversizePolicy,
  throwOnOversize = false,
  roomText = false,
} = {}) {
  const resolvedOversizePolicy = resolveOversizePolicy(oversizePolicy, env);
  const resolvedConfigPath = resolveRedactorConfigPath({
    workspaceRoot, configPath, env, homedir,
  });
  let patterns;
  let loadFailed = false;
  let oversizeWarned = false;
  return value => {
    if (typeof value !== 'string') throw new TypeError('publish redactor requires a string');
    if (loadFailed) throw new Error('publish redactor is unavailable');
    if (!patterns) {
      if (typeof resolvedConfigPath !== 'string' || resolvedConfigPath.length === 0) {
        // No policy file configured: use the built-in baseline only. The
        // secret-key / PEM / env-dump belt below still runs unconditionally.
        patterns = [];
      } else {
        try {
          patterns = parseRedactorConfig(readFileSyncFn(resolvedConfigPath, 'utf8'));
        } catch (error) {
          loadFailed = true;
          try {
            const kind = error instanceof Error ? error.name : typeof error;
            log?.error?.(`[publish-redactor] config load failed (${kind}); publication disabled`);
          } catch { /* logging cannot weaken fail-closed behavior */ }
          throw new Error('publish redactor config failed', { cause: error });
        }
      }
    }
    // Key-name redaction covers every free-text publication route, including
    // environment output produced by commands the supplemental dump detector
    // cannot decide is an env dump. An unremarkable key whose value matches no
    // configured value pattern remains fundamentally undecidable and may pass.
    const output = redactKnownSecrets(redactStructuredSecrets(value, roomText), secretMarker);
    const applyOperatorPatterns = text => {
      let redacted = text;
      for (const pattern of patterns) {
        redacted = redacted.replace(pattern.compiled, match => (
          `[REDACTED:${pattern.name}:${secretMarker(match)}]`
        ));
      }
      return redacted;
    };
    // Operator patterns run on the bridge's event loop, so a catastrophic-
    // backtracking rule on a huge input would stall every session — bound the work
    // by size. The bound is in UTF-8 BYTES, so measure bytes (not `.length`, which
    // is UTF-16 code units and undercounts multibyte text). Under the bound (or
    // with no operator patterns) apply them normally.
    const outputBytes = Buffer.byteLength(output, 'utf8');
    if (!patterns.length || outputBytes <= maxOperatorPatternBytes) {
      return applyOperatorPatterns(output);
    }
    if (throwOnOversize) throw new PublishRedactionLimitError();
    // Over the bound the baseline above already ran; the oversize policy decides
    // what happens to the un-vetted remainder (default fail-closed). Warn once so
    // the decision is visible in the logs.
    if (!oversizeWarned) {
      oversizeWarned = true;
      try {
        log?.warn?.(
          `[publish-redactor] input ${outputBytes}B exceeds ` +
          `${maxOperatorPatternBytes}B; applying oversize policy '${resolvedOversizePolicy}' ` +
          `to ${patterns.length} operator pattern(s) for this and larger inputs`,
        );
      } catch { /* logging must not weaken redaction */ }
    }
    if (resolvedOversizePolicy === 'skip') {
      // Legacy fail-open: full baseline-redacted payload, operator patterns skipped.
      return output;
    }
    if (resolvedOversizePolicy === 'drop') {
      return `[REDACTED-OVERSIZE: ${outputBytes}B payload withheld ` +
        `(exceeds ${maxOperatorPatternBytes}B operator-pattern limit)]`;
    }
    // 'truncate' (default): fully redact a bounded head, drop the un-vetted tail so
    // no operator-pattern-eligible bytes publish unredacted. Work on the UTF-8 byte
    // buffer and cut at the LAST newline whose byte index is within the bound: `\n`
    // is a single-byte char, so the cut never splits a multibyte character, and a
    // secret straddling the boundary lands entirely in the dropped tail (never a
    // publishable prefix). If no newline fits in the bound, drop the whole payload
    // (empty head) rather than hard-slicing a partial line — fully fail-closed.
    const buf = Buffer.from(output, 'utf8');
    const scanEnd = Math.min(maxOperatorPatternBytes, buf.length);
    let cut = -1;
    for (let i = scanEnd - 1; i >= 0; i--) {
      if (buf[i] === 0x0A) { cut = i; break; }
    }
    const head = cut >= 0 ? buf.toString('utf8', 0, cut) : '';
    const droppedBytes = outputBytes - (cut >= 0 ? cut : 0);
    const annotation = `[REDACTED-OVERSIZE: ${droppedBytes}B dropped beyond the ` +
      `${maxOperatorPatternBytes}B operator-pattern limit; head fully redacted]`;
    return head ? `${applyOperatorPatterns(head)}\n${annotation}` : annotation;
  };
}
