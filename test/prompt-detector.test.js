import { describe, it, test, expect } from 'vitest';
import fs from 'node:fs';
import { formatTuiCueMessage } from '../lib/tui-cue-message.js';
import { promptButtons, promptResponseForButton } from '../lib/prompt-buttons.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { classifyScreen, stripAnsi, stripInputBox, isIdleReadyScreen, PromptDetector, looksLikeUnclassifiedMenu, extractPreamble, preambleMatchesText, stripQueuedWidget, loginSuccessNearAutoEnterCue, extractUrls, unwrapScreenUrls, newUrlsAgainst, dropCutUrls, isCutOf, screenUrlList, extractLinks, preferLinkTargets } from '../lib/prompt-detector.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));

describe('stripAnsi', () => {
  it('removes color codes', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
  });
  it('removes cursor movements and modes', () => {
    expect(stripAnsi('\x1b[2J\x1b[H\x1b[?25lhello\x1b[?25h')).toBe('hello');
  });
  it('starts a new line where a full repaint places the cursor on another row', () => {
    const repaint = '\x1b[2J\x1b[H  29\x1b[2H  30\x1b[4H' + '─'.repeat(8)
      + '\r\x1b[B  Ask · Size\x1b[7H  Which size?\r\x1b[B  ❯ 1. Small\x1b[9;8HA small one\r\x1b[B    2. Type something\x1b[12H  esc to cancel';
    expect(stripAnsi(repaint)).toBe([
      '  29', '  30', '', '─'.repeat(8), '  Ask · Size', '', '  Which size?', '  ❯ 1. Small', '       A small one',
      '    2. Type something', '', '  esc to cancel',
    ].join('\n'));
  });
  it('keeps text on its row when the cursor is placed on the same row', () => {
    expect(stripAnsi('\x1b[3;1Hone\x1b[3;8Htwo')).toBe('one    two');
    expect(stripAnsi('\x1b[3;1Hone\n\x1b[4;3Htwo')).toBe('one\n  two');
    expect(stripAnsi('\x1b[3;1Hone\x1b[2B\x1b[1A\x1b[4;3Htwo')).toBe('one\n\n  two');
  });
  it('starts a new line when the cursor is placed on a row above', () => {
    expect(stripAnsi('\x1b[9;1Hstatus\x1b[2;1Hmenu')).toBe('status\nmenu');
  });
  it('removes CSI sequences with intermediates or non-letter finals', () => {
    expect(stripAnsi('\x1b[4 q1. Yes')).toBe('1. Yes');
    expect(stripAnsi('\x1b[1~1. Yes')).toBe('1. Yes');
  });
  it('removes bare CR that has no LF after it (TUI overwrites)', () => {
    expect(stripAnsi('foo\rbar\r\nbaz')).toBe('foobar\nbaz');
  });

  it('replaces CSI cursor-forward with the corresponding number of spaces', () => {
    // claude renders gaps between words as \x1b[1C rather than literal spaces.
    expect(stripAnsi('Yes,\x1b[1Cmanually\x1b[1Capprove\x1b[1Cedits'))
      .toBe('Yes, manually approve edits');
    expect(stripAnsi('\x1b[3CIndented'))
      .toBe('   Indented');
    // \x1b[C with no digits = 1
    expect(stripAnsi('a\x1b[Cb')).toBe('a b');
  });

  it('replaces CSI cursor-down (\\x1b[<n>B / \\x1b[<n>E) with newlines', () => {
    // claude renders the /login menu with `\r\x1b[1B<text>` between options
    // — without converting cursor-down to newlines the whole menu collapses
    // onto a single line and NUMBERED_LINE_RE never matches.
    expect(stripAnsi('Login:\r\x1b[1B1. Pro\r\x1b[1B2. Console\r\x1b[1B3. Bedrock'))
      .toBe('Login:\n1. Pro\n2. Console\n3. Bedrock');
    // CSI E (next line) is equivalent.
    expect(stripAnsi('a\x1b[1Eb\x1b[1Ec')).toBe('a\nb\nc');
    // No digits = 1 line.
    expect(stripAnsi('a\x1b[Bb')).toBe('a\nb');
  });
});

describe('stripAnsi — CHA (Cursor Horizontal Absolute) word-boundary fixtures', () => {
  // These fixtures reproduce the bytes Claude's TUI emits when positioning text
  // within a visual row using CSI CHA (\x1b[<n>G) instead of literal spaces.
  // The old regex-chain stripAnsi deleted \x1b[nG with no replacement, collapsing
  // all inter-word gaps to nothing. The new column-aware pass converts CHA to
  // the correct number of padding spaces so classifyScreen sees readable text.

  test('spec exact bytes: CHA-positioned option label reconstructs word-separated text', () => {
    // From the spec/plan — the literal byte sequence for resume option 2.
    // ^[[5G^[[38;5;246m2.^[[8G^[[39mResume^[[15Gfull^[[20Gsession^[[28Gas-is
    // Without CHA→spaces this collapses to "2.Resumefullsessionas-is".
    const specBytes =
      '\x1b[5G\x1b[38;5;246m2.\x1b[8G\x1b[39mResume\x1b[15Gfull\x1b[20Gsession\x1b[28Gas-is';
    const result = stripAnsi(specBytes);
    expect(result).toContain('Resume full session as-is');
  });

  test('CHA forward-only: pads to target column when target > current col', () => {
    // col starts at 1; CHA 5 → 4 spaces; 'Hello' → col 10; CHA 11 → 1 space; 'world'
    expect(stripAnsi('\x1b[5GHello\x1b[11Gworld')).toBe('    Hello world');
  });

  test('CHA no-rewrite (A1): back-positioning does not erase previously emitted text', () => {
    // col=1; 'Hello' → col 6; CHA 3 ≤ col 6 → only repositions, emits nothing.
    // Output keeps 'Hello' intact, 'World' follows without gap.
    const result = stripAnsi('Hello\x1b[3GWorld');
    expect(result).toBe('HelloWorld');
  });

  test('CHA col cap: target clamped to COL_CAP (120), not beyond terminal width', () => {
    // CHA 200 must clamp to 120; starting at col 1 → 119 spaces before 'End'.
    const result = stripAnsi('\x1b[200GEnd');
    expect(result).toBe(' '.repeat(119) + 'End');
  });

  test('CHA 0 clamps to 1: degenerate param treated as column 1', () => {
    // n=0 should clamp to 1; starting at col=1 → target=col → no pad.
    expect(stripAnsi('\x1b[0GHello')).toBe('Hello');
  });

  test('cursor-forward cap is MAX_FWD_SPACES (80), distinct from CHA cap (120)', () => {
    // Cursor-forward 81 → capped at 80; CHA 121 → capped at 120 (not 80).
    // The two caps are intentionally different constants.
    expect(stripAnsi('\x1b[81Cy')).toBe(' '.repeat(80) + 'y');
    // CHA 121 from col=1 → clamp to 120 → 119 spaces
    expect(stripAnsi('\x1b[121GEnd')).toBe(' '.repeat(119) + 'End');
  });

  test('resume menu fixture: CHA-positioned option labels reconstruct with spaces', () => {
    // Mirrors real PTY bytes for Claude's session-resume menu.
    // The ❯ marker causes the numbered detector to accept the run.
    const raw = [
      'This\x1b[6Gsession\x1b[14Gis\x1b[17G14h\x1b[21G16m\x1b[25Gold.',
      'What\x1b[6Gwould\x1b[12Gyou\x1b[16Glike\x1b[21Gto\x1b[24Gdo?',
      '❯ 1.\x1b[5GResume\x1b[12Gfrom\x1b[17Gsummary',
      '  2.\x1b[5GResume\x1b[12Gfull\x1b[17Gsession\x1b[25Gas-is',
      '  3.\x1b[5GStart\x1b[11Gnew\x1b[15Gsession',
    ].join('\n');
    const stripped = stripAnsi(raw);
    // Every word gap must be present (not collapsed).
    expect(stripped).toContain('This session');
    expect(stripped).toContain('14h 16m old');
    expect(stripped).toContain('Resume full session as-is');
    expect(stripped).toContain('Start new session');
  });

  test('resume menu fixture: classifyScreen returns correct kind/question/options', () => {
    const raw = [
      'This\x1b[6Gsession\x1b[14Gis\x1b[17G14h\x1b[21G16m\x1b[25Gold.',
      'What\x1b[6Gwould\x1b[12Gyou\x1b[16Glike\x1b[21Gto\x1b[24Gdo?',
      '❯ 1.\x1b[5GResume\x1b[12Gfrom\x1b[17Gsummary',
      '  2.\x1b[5GResume\x1b[12Gfull\x1b[17Gsession\x1b[25Gas-is',
      '  3.\x1b[5GStart\x1b[11Gnew\x1b[15Gsession',
    ].join('\n');
    const r = classifyScreen(stripAnsi(raw));
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.question).toContain('session is 14h 16m old');
    expect(r.options).toHaveLength(3);
    expect(r.options[1].label).toContain('Resume full session as-is');
    expect(r.options[2].label).toContain('Start new session');
  });

  test('plan-mode confirmation fixture: CHA-positioned text reconstructs with spaces', () => {
    // Mirrors the plan-mode confirm menu where the session-age question
    // and option labels are positioned via CHA.
    const raw = [
      'This\x1b[6Gsession\x1b[14Gis\x1b[17G14h\x1b[21G16m\x1b[25Gold.',
      'Claude\x1b[8Ghas\x1b[12Gwritten\x1b[20Gup\x1b[23Ga\x1b[25Gplan.',
      'Would\x1b[7Gyou\x1b[11Glike\x1b[16Gto\x1b[19Gproceed?',
      '❯ 1.\x1b[6GYes,\x1b[11Gand\x1b[15Gbypass\x1b[22Gpermissions',
      '  2.\x1b[6GYes,\x1b[11Gmanually\x1b[20Gapprove\x1b[28Gedits',
      '  3.\x1b[6GNo,\x1b[10Grefine\x1b[17Gwith\x1b[22GUltraplan',
      '  4.\x1b[6GTell\x1b[11GClaude\x1b[18Gwhat\x1b[23Gto\x1b[26Gchange',
    ].join('\n');
    const stripped = stripAnsi(raw);
    expect(stripped).toContain('This session is 14h 16m old');
    expect(stripped).toContain('Claude has written up a plan');
    expect(stripped).toContain('Would you like to proceed');
    expect(stripped).toContain('Yes, and bypass permissions');
    expect(stripped).toContain('Tell Claude what to change');
  });

  test('plan-mode confirmation fixture: classifyScreen returns kind/question/options/freeTextIdx', () => {
    const raw = [
      'This\x1b[6Gsession\x1b[14Gis\x1b[17G14h\x1b[21G16m\x1b[25Gold.',
      'Claude\x1b[8Ghas\x1b[12Gwritten\x1b[20Gup\x1b[23Ga\x1b[25Gplan.',
      'Would\x1b[7Gyou\x1b[11Glike\x1b[16Gto\x1b[19Gproceed?',
      '❯ 1.\x1b[6GYes,\x1b[11Gand\x1b[15Gbypass\x1b[22Gpermissions',
      '  2.\x1b[6GYes,\x1b[11Gmanually\x1b[20Gapprove\x1b[28Gedits',
      '  3.\x1b[6GNo,\x1b[10Grefine\x1b[17Gwith\x1b[22GUltraplan',
      '  4.\x1b[6GTell\x1b[11GClaude\x1b[18Gwhat\x1b[23Gto\x1b[26Gchange',
    ].join('\n');
    const r = classifyScreen(stripAnsi(raw));
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.question).toContain('This session is 14h 16m old');
    expect(r.options).toHaveLength(4);
    expect(r.options[0].label).toContain('Yes, and bypass permissions');
    expect(r.options[1].label).toContain('Yes, manually approve edits');
    expect(r.freeTextIdx).toBe(3);
  });

  test('effort-change confirmation fixture: classifyScreen surfaces it as a prompt', () => {
    // Changing effort mid-conversation invalidates the prompt cache, so the
    // TUI shows this confirmation before applying. The bridge relies on the
    // detector catching it (same shape as the bypass-permissions menu) to
    // surface it to Matrix — see lib/effort-command.js. Guard that here.
    const raw = [
      'Change\x1b[8Geffort\x1b[15Glevel?',
      'This\x1b[6Gconversation\x1b[19Gis\x1b[22Gcached.\x1b[31GSwitching\x1b[41Gto\x1b[44Gultracode\x1b[54Gre-reads\x1b[63Ghistory.',
      '❯ 1.\x1b[6GYes,\x1b[11Gswitch\x1b[18Gto\x1b[21Gultracode',
      '  2.\x1b[6GNo,\x1b[10Ggo\x1b[13Gback',
    ].join('\n');
    const r = classifyScreen(stripAnsi(raw));
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.question).toContain('Change effort level?');
    expect(r.options).toHaveLength(2);
    expect(r.options[0].label).toContain('Yes, switch to ultracode');
    expect(r.options[1].label).toContain('No, go back');
  });

  test('AskUserQuestion menu fixture: CHA-positioned labels reconstruct with spaces', () => {
    // Mirrors an AskUserQuestion-style numbered menu where each option label
    // is built with CHA moves between individual words.
    const raw = [
      'Which\x1b[7Gapproach\x1b[16Gdo\x1b[19Gyou\x1b[23Gprefer?',
      '❯ 1.\x1b[6GBake\x1b[11Gshould\x1b[18Gmatch\x1b[24Geditor',
      '  2.\x1b[6GEditor\x1b[13Gshould\x1b[20Gmatch\x1b[26Gbake',
      '  3.\x1b[6GNot\x1b[10Gsure',
      '  4.\x1b[6GTell\x1b[11GClaude\x1b[18Gwhat\x1b[23Gto\x1b[26Gchange',
    ].join('\n');
    const stripped = stripAnsi(raw);
    expect(stripped).toContain('Which approach do you prefer');
    expect(stripped).toContain('Bake should match editor');
    expect(stripped).toContain('Editor should match bake');
  });

  test('AskUserQuestion menu fixture: classifyScreen returns correct kind/question/options', () => {
    const raw = [
      'Which\x1b[7Gapproach\x1b[16Gdo\x1b[19Gyou\x1b[23Gprefer?',
      '❯ 1.\x1b[6GBake\x1b[11Gshould\x1b[18Gmatch\x1b[24Geditor',
      '  2.\x1b[6GEditor\x1b[13Gshould\x1b[20Gmatch\x1b[26Gbake',
      '  3.\x1b[6GNot\x1b[10Gsure',
      '  4.\x1b[6GTell\x1b[11GClaude\x1b[18Gwhat\x1b[23Gto\x1b[26Gchange',
    ].join('\n');
    const r = classifyScreen(stripAnsi(raw));
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.question).toContain('Which approach do you prefer');
    expect(r.options).toHaveLength(4);
    expect(r.options[0].label).toContain('Bake should match editor');
    expect(r.options[1].label).toContain('Editor should match bake');
    expect(r.options[3].label).toContain('Tell Claude what to change');
  });
});

describe('classifyScreen — yes/no', () => {
  it('detects [y/N]', () => {
    const r = classifyScreen('Continue with this plan? [y/N]');
    expect(r.kind).toBe('yes-no');
    expect(r.options).toEqual([
      { key: 'y', label: 'Yes' },
      { key: 'n', label: 'No' },
    ]);
  });

  it('detects (y/N) with parens', () => {
    const r = classifyScreen('Apply this change? (y/N)');
    expect(r.kind).toBe('yes-no');
  });

  it('detects [Y/n] with capital Y default', () => {
    const r = classifyScreen('Save and exit? [Y/n]');
    expect(r.kind).toBe('yes-no');
  });
});

describe('classifyScreen — numbered', () => {
  it('detects a multi-line numbered list with a trailing prompt', () => {
    const screen = [
      'Choose a model:',
      '  1) Sonnet',
      '  2) Opus',
      '  3) Haiku',
      '> ',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r.kind).toBe('numbered');
    expect(r.options).toHaveLength(3);
    expect(r.options[0]).toEqual({ key: '1', label: 'Sonnet' });
    expect(r.options[2]).toEqual({ key: '3', label: 'Haiku' });
    expect(r.question).toContain('Choose a model');
  });

  it('detects 1. 2. dot-style numbering', () => {
    const screen = [
      'Pick one:',
      '1. Foo',
      '2. Bar',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.label)).toEqual(['Foo', 'Bar']);
  });

  it('detects menu options after cursor-shape or key-style CSI sequences', () => {
    for (const csi of ['\x1b[4 q', '\x1b[1~']) {
      const screen = stripAnsi([
        'Pick one:',
        `${csi}1. Yes`,
        '2. No',
      ].join('\n'));
      const r = classifyScreen(screen);
      expect(r).not.toBeNull();
      expect(r.kind).toBe('numbered');
      expect(r.options.map(o => o.label)).toEqual(['Yes', 'No']);
    }
  });

  it('returns null for a single numbered line (not enough to be a menu)', () => {
    const screen = 'Found 1) thing in the codebase';
    expect(classifyScreen(screen)).toBeNull();
  });
});

describe('classifyScreen — lettered', () => {
  it('detects (a) (b) (c) options', () => {
    const screen = [
      'Action:',
      '(a) Approve',
      '(b) Deny',
      '(c) Defer',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r.kind).toBe('lettered');
    expect(r.options.map(o => o.key)).toEqual(['a', 'b', 'c']);
  });
});

describe('classifyScreen — arrow-menu', () => {
  it('detects ❯ selection marker', () => {
    const screen = [
      'Pick one:',
      '❯ Option A',
      '  Option B',
      '  Option C',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r.kind).toBe('arrow-menu');
    expect(r.options).toHaveLength(3);
    expect(r.options[0].selected).toBe(true);
    expect(r.options[1].selected).toBe(false);
    expect(r.options.map(o => o.label)).toEqual(['Option A', 'Option B', 'Option C']);
  });

  it('does NOT treat ASCII > as an arrow-menu marker (transcript user-message prefix)', () => {
    // Claude's TUI renders past USER messages as `> hi` — a resume's
    // full-screen repaint is full of these, and treating `>` as a selection
    // marker turned chat history into phantom menus (the "hi / 1 agent type
    // available" card in the /login flow). Real menus always use ❯/▶/►.
    const screen = [
      'Pick:',
      '> First',
      '  Second',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('does NOT misread a resumed transcript (`> hi` + status line) as an arrow-menu', () => {
    // Regression: the exact shape that surfaced a garbage prompt card during
    // the /login flow — the tail of an assistant message, the user's own
    // `> hi`, and claude's "1 agent type available" startup status line.
    const screen = [
      'run through it (or if anything misbehaves) and I\'ll',
      'verify each step in the bridge logs.',
      '',
      '> hi',
      '  1 agent type available',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('does NOT misread a folded-paste input box as an arrow-menu', () => {
    // Claude Code folds a large pasted message into a placeholder widget.
    // The ❯ marker + "[Pasted text #N +M lines]" must not be read as a menu,
    // else any multi-line paste surfaces a phantom prompt + clears busy.
    const screen = [
      'Look at this in MC:',
      '❯ [Pasted text #1 +9 lines]',
      '  paste again to expand',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('still detects a real menu whose first option mentions "paste" elsewhere', () => {
    // Guard must be specific to the fold widget, not the word "paste".
    const screen = [
      'How should I proceed?',
      '❯ Paste the snippet into the file',
      '  Skip it',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r.kind).toBe('arrow-menu');
    expect(r.options).toHaveLength(2);
  });

  it('still detects a real menu when a folded paste precedes it in the buffer', () => {
    // The fold-widget marker must not block detection of a later real menu —
    // the search skips paste-fold markers rather than rejecting at the first ❯.
    const screen = [
      '❯ [Pasted text #1 +9 lines]',
      '  paste again to expand',
      '',
      'How should I proceed?',
      '❯ Apply the change',
      '  Cancel',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r.kind).toBe('arrow-menu');
    expect(r.options.map(o => o.label)).toEqual(['Apply the change', 'Cancel']);
    // The fold widget + hint must not leak into the surfaced question.
    expect(r.question).toBe('How should I proceed?');
    expect(r.question).not.toMatch(/Pasted text|paste again/i);
  });

  it('treats the widget + hint on a single line as a folded paste', () => {
    const screen = [
      'Look at this:',
      '❯ [Pasted text #2 +14 lines] paste again to expand',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });
});

describe('classifyScreen — numbered list inside prose', () => {
  it('returns null on a numbered list with a non-question header (no menu context)', () => {
    // Real bug: claude's plan content contained a "Verification" section
    // with numbered steps. The detector misread those steps as menu options.
    const screen = [
      'Verification',
      '',
      '1. cd ~/matron-bridge && git pull',
      '2. sudo systemctl restart matron-bridge.service',
      '3. In Matrix, send !version',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('still detects numbered when header ends with a colon (instructive)', () => {
    const screen = [
      'Choose a model:',
      '1. Sonnet',
      '2. Opus',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
  });

  it('still detects numbered when first item has a selection marker', () => {
    const screen = [
      'Verification',
      '',
      '❯ 1. Run tests',
      '  2. Skip tests',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
  });
});

describe('classifyScreen — /login menu rendered with cursor-down', () => {
  // Real reproduction from claude's /login screen: every option is printed
  // as `\r\x1b[1B<text>` rather than a literal newline, so without the
  // cursor-down → newline conversion in stripAnsi the whole menu collapses
  // to one line and the bridge never surfaces it over Matrix.
  it('detects the 3-option login menu after stripAnsi inserts newlines', () => {
    // Real byte sequence: claude moves between rendered rows with CR + CSI
    // cursor-down (`\r\x1b[1B`) instead of literal `\n`. The screen below
    // mimics that exactly for the question + options portion of the menu.
    const screen =
      'Login' +
      '\r\x1b[1B  Claude Code can be used with your Claude subscription or billed based on API usage.' +
      '\r\x1b[1B  Select login method:' +
      '\r\x1b[1B❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise' +
      '\r\x1b[1B  2. Anthropic Console account · API usage billing' +
      '\r\x1b[1B  3. 3rd-party platform · Amazon Bedrock, Microsoft Foundry, or Vertex AI';
    const r = classifyScreen(stripAnsi(screen));
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options).toHaveLength(3);
    expect(r.options[0].label).toMatch(/Claude account with subscription/);
    expect(r.options[1].label).toMatch(/Anthropic Console/);
    expect(r.options[2].label).toMatch(/3rd-party/);
    expect(r.question).toMatch(/Select login method/);
  });
});

describe('classifyScreen — /login select under an effort-badge border', () => {
  // Newer Claude Code draws the effort badge INTO the input box's top border
  // ("▔▔▔▔ ● high · /effort ▔"), with the slash-command picker that launched
  // /login still painted above it. The border wasn't recognised as a
  // separator, so the question walk absorbed it, the `· /` chrome check
  // rejected the whole menu, and the bridge fell back to a raw screen dump.
  const screen = fs.readFileSync(path.join(__dir, 'fixtures', 'login-select-effort-border.txt'), 'utf-8');

  it('classifies the login-method select as a numbered prompt', () => {
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.key)).toEqual(['1', '2', '3']);
    expect(r.options[0].label).toMatch(/^Claude account with subscription/);
    expect(r.options[1].label).toMatch(/^Anthropic Console account/);
    expect(r.options[2].label).toMatch(/^3rd-party platform/);
  });

  it('collapses cursor-forward gaps in labels so buttons read cleanly', () => {
    const r = classifyScreen(screen.replace('Anthropic Console', 'Anthropic     Console'));
    expect(r.options[1].label).toBe('Anthropic Console account');
  });

  it('stops the question at the badge border, leaving the slash picker out', () => {
    const r = classifyScreen(screen);
    expect(r.question).toMatch(/^Login Claude Code can be used/);
    expect(r.question).toMatch(/Select login method:$/);
    expect(r.question).not.toMatch(/design-login|\/effort|Sign in with your Anthropic account/);
  });

  it('still treats a plain labelled rule (no status chrome) as question text', () => {
    const r = classifyScreen([
      '──── Pick one ────',
      'Which mode?',
      '❯ 1. Fast',
      '  2. Careful',
    ].join('\n'));
    expect(r.question).toBe('──── Pick one ──── Which mode?');
  });

  it('PromptDetector emits a structured prompt, not the unclassified fallback', async () => {
    const det = new PromptDetector({ idleMs: 30 });
    const prompts = [];
    const fallbacks = [];
    det.on('prompt', p => prompts.push(p));
    det.on('unclassified-prompt', p => fallbacks.push(p));
    det.feed(screen);
    await new Promise(r => setTimeout(r, 120));
    expect(fallbacks).toHaveLength(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].options).toHaveLength(3);
  });

  it('then relays the OAuth sign-in step (wrapped URL + paste-code cue) as a screen update', async () => {
    const det = new PromptDetector({ idleMs: 30 });
    const updates = [];
    const fallbacks = [];
    det.on('screen-update', u => updates.push(u));
    det.on('unclassified-prompt', p => fallbacks.push(p));
    det.feed(screen);
    await new Promise(r => setTimeout(r, 120));
    det.reset();
    // Shape of the screen after picking option 1, with a made-up URL that
    // the TUI hard-wraps at the terminal width.
    det.feed([
      '▔▔▔▔ ● high · /effort ▔',
      '  Browser didn\'t open? Use the url below to sign in (c to copy)',
      'https://auth.example.com/oauth/authorize?code=true&client_id=00000000-0000-0000-0000-000000000000&response_type=code&redir',
      'ect_uri=https%3A%2F%2Fauth.example.com%2Fcallback&state=placeholder',
      '  Paste code here if prompted >',
      '  Esc to cancel',
    ].join('\n'));
    await new Promise(r => setTimeout(r, 120));
    expect(fallbacks).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].hasInputCue).toBe(true);
    expect(updates[0].urls[0]).toMatch(/^https:\/\/auth\.example\.com\/oauth\/authorize\?/);
  });
});

describe('classifyScreen — full question text for multi-line modals', () => {
  // Real reproduction from the bypass-permissions warning modal that the
  // bridge surfaces over Matrix. Old detector took only 2 lines above the
  // menu, so the question shown in Matrix was just the URL line, leaving
  // the user with no idea what they were agreeing to.
  it('includes the WARNING + explanation paragraphs from the bypass-permissions modal', () => {
    const screen = [
      '────────────────────────────────────────',
      'WARNING: Claude Code running in Bypass Permissions mode',
      '',
      'In Bypass Permissions mode, Claude Code will not ask for your approval',
      'before running potentially dangerous commands.',
      'This mode should only be used in a sandboxed container/VM that has',
      'restricted internet access and can easily be restored if damaged.',
      '',
      'By proceeding, you accept all responsibility for actions taken while',
      'running in Bypass Permissions mode.',
      '',
      'https://code.claude.com/docs/en/security',
      '',
      '❯ 1. No, exit',
      '  2. Yes, I accept',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.label)).toEqual(['No, exit', 'Yes, I accept']);
    // The WARNING line and at least one explanation line must be in the
    // question — that's the whole point of this regression test.
    expect(r.question).toMatch(/WARNING.*Bypass Permissions mode/);
    expect(r.question).toMatch(/sandbox|responsibility|approval/);
    expect(r.question).toMatch(/https:\/\/code\.claude\.com/);
  });

  it('stops walking up at a separator line so prior screens do not leak in', () => {
    // The screen above the modal (status bar, previous prompt) is
    // separated from the modal by a row of ─ chars. We must not absorb
    // it into the question.
    const screen = [
      'Some unrelated previous text that should NOT appear',
      '────────────────────────────────────────',
      'Pick one:',
      '1. Foo',
      '2. Bar',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.question).toMatch(/Pick one/);
    expect(r.question).not.toMatch(/unrelated previous text/);
  });
});

describe('classifyScreen — first option glued onto heading line', () => {
  // Real reproduction from claude's theme picker on a fresh box: claude's TUI
  // renders option 1 ("Auto (match terminal)") on the same visual line as
  // the heading "To change this later, run /theme", with options 2..N on
  // their own lines. Naive detection sees a numbered run starting at 2
  // and absorbs "1. Auto" into the question text. The user then picks "1"
  // expecting Auto but the bridge sends keystroke "2" (Dark mode).
  it('recovers the first numbered option when it is glued onto the heading', () => {
    const screen = [
      'To change this later, run /theme  1. Auto (match terminal)',
      '2. Dark mode ✔ (current)',
      '3. Light mode',
      '4. Dark mode (colorblind-friendly)',
      '5. Light mode (colorblind-friendly)',
      '6. Dark mode (ANSI colors only)',
      '7. Light mode (ANSI colors only)',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.key)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(r.options[0].label).toMatch(/^Auto \(match terminal\)/);
    expect(r.options[1].label).toMatch(/^Dark mode/);
    // Question should NOT contain the absorbed first option.
    expect(r.question).not.toMatch(/Auto \(match terminal\)/);
    expect(r.question).toMatch(/\/theme/);
  });

  it('anchors on the LAST "1." in the heading line when it has stray earlier numerals', () => {
    // If the heading text legitimately contains "1." or "1)" before the
    // glued first option, a non-greedy match would absorb the heading tail
    // into the option label. Greedy match anchors on the last "1.".
    const screen = [
      'Step 1. Pick a theme  1. Auto (match terminal)',
      '2. Dark mode ✔ (current)',
      '3. Light mode',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.key)).toEqual(['1', '2', '3']);
    expect(r.options[0].label).toBe('Auto (match terminal)');
    expect(r.question).toMatch(/Step 1\. Pick a theme$/);
  });

  it('does not invent a phantom first option when nothing precedes the run', () => {
    // Guard: a clean numbered run starting at 2 with no glued heading
    // shouldn't suddenly grow a fake option 1 from unrelated text above.
    const screen = [
      'Some unrelated paragraph with no numbered tail.',
      '2. Foo',
      '3. Bar',
    ].join('\n');
    // A run that starts at 2 is not a numbered prompt at all; in particular
    // no "1." is synthesised from the paragraph above it.
    expect(classifyScreen(screen)).toBeNull();
  });
});

describe('classifyScreen — selection marker on a non-first item', () => {
  // Real capture from running the `/theme` slash command in claude's TUI:
  // option 1 is on its own line (no glued heading), the heading
  // ("Choose the text style…") has no trailing `?` or `:`, and the `❯`
  // cursor sits on the CURRENT selection (option 2) — not option 1.
  // The earlier `firstItemMarked` check only looked at the run's first
  // line, so all three gate conditions failed and the picker was missed,
  // which left iv-mode sessions hung with no surfaced menu.
  it('classifies the /theme runtime picker (cursor on option 2)', () => {
    // Indentation matches an actual PTY capture: option 1 sits flush left,
    // the cursor line `❯ 2.` is indented by two columns, options 3..N
    // return to flush-left. The mismatched indent makes the arrow-menu
    // detector reject the run (siblings out-dent the marker), so the
    // numbered detector is the only thing that can catch this picker.
    const screen = [
      'Theme',
      '',
      'Choose the text style that looks best with your terminal',
      '',
      '1. Auto (match terminal)',
      '  ❯ 2. Dark mode ✔',
      '3. Light mode',
      '4. Dark mode (colorblind-friendly)',
      '5. Light mode (colorblind-friendly)',
      '6. Dark mode (ANSI colors only)',
      '7. Light mode (ANSI colors only)',
      '8. New custom theme…',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.key)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(r.options[0].label).toMatch(/^Auto \(match terminal\)/);
    expect(r.options[1].label).toMatch(/^Dark mode/);
    expect(r.question).toMatch(/Choose the text style/);
  });

  it('classifies a lettered run when the cursor sits on a later option', () => {
    // Same shape as the numbered case: the cursor line is indented but the
    // surrounding option lines are flush left, so arrow-menu detection
    // bails on the indent mismatch and the lettered detector must accept
    // the run on the strength of the `❯` marker alone.
    const screen = [
      'Pick a flavour',
      'a) Vanilla',
      '  ❯ b) Chocolate',
      'c) Strawberry',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('lettered');
    expect(r.options.map(o => o.key)).toEqual(['a', 'b', 'c']);
  });
});

describe('classifyScreen — numbered menu with description sub-lines between options', () => {
  // Real reproduction from a Claude AskUserQuestion-style prompt. Each
  // numbered option has one or more indented description lines underneath
  // (and sometimes blank lines between options). Previously each numbered
  // line was a length-1 run so the numbered detector skipped them all,
  // and the arrow-menu fallback slurped the descriptions as siblings —
  // surfacing 9 "options" instead of 4.
  it('detects 4 numbered options even when description lines interleave', () => {
    const screen = [
      "match the editor's Arial+canvas layout exactly, or should the editor switch to Liberation+opentype to match the bake? Which direction do you want?",
      '❯ 1. Bake should match editor (Arial layout)',
      '  Change buildEntryPathData and the CLI to use Arial canvas measurements (or simulate them with opentype using the',
      '  right metrics) so bakes match what users saw in preview.',
      '',
      '  2. Editor should match bake (Liberation paths)',
      '  Change useNumberDesignJsx/computeMaxFontSize/packer to size names using opentype Liberation Sans metrics so the',
      '  editor preview matches the bake output.',
      '',
      '  3. Not sure — let me investigate first',
      "  I'll dig into the editor/bake code paths and report back with a recommendation before making changes.",
      '',
      '  4. Type something.',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options).toHaveLength(4);
    expect(r.options.map(o => o.key)).toEqual(['1', '2', '3', '4']);
    expect(r.options[0].label).toMatch(/^Bake should match editor/);
    expect(r.options[1].label).toMatch(/^Editor should match bake/);
    expect(r.options[2].label).toMatch(/^Not sure/);
    expect(r.options[3].label).toMatch(/^Type something/);
    // Descriptions must NOT become options.
    expect(r.options.map(o => o.label).join('|')).not.toMatch(/buildEntryPathData|useNumberDesignJsx|dig into the editor/);
  });
});

describe('classifyScreen — multiple numbered runs', () => {
  it('picks the run that passes the menu guard, not the longest run', () => {
    // Real screen from iv-mode testing: a "Verification" numbered list
    // inside plan prose (5 items, no question header) followed by the
    // bypass-permissions confirmation menu (4 items, question above,
    // ❯ marker on first item). Old code took the longest run (verification),
    // failed its guard, and fell through to a bad arrow-menu match.
    const screen = [
      'Verification',
      '1. cd ~/matron-bridge && git pull',
      '2. sudo systemctl restart',
      '3. send !version',
      '4. try /version',
      '5. confirm !help',
      '',
      '────────────────────────',
      'Claude has written up a plan and is ready to execute. Would you like to proceed?',
      '❯ 1. Yes, and bypass permissions',
      '  2. Yes, manually approve edits',
      '  3. No, refine with Ultraplan',
      '  4. Tell Claude what to change',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options).toHaveLength(4);
    expect(r.options[0].label).toMatch(/Yes, and bypass permissions/);
  });
});

describe('classifyScreen — free-text slot detection', () => {
  it('detects "Tell Claude what to change" as the free-text option in a numbered menu', () => {
    const screen = [
      'Claude has written up a plan and is ready to execute. Would you like to proceed?',
      '❯ 1. Yes, and bypass permissions',
      '  2. Yes, manually approve edits',
      '  3. No, refine with Ultraplan',
      '  4. Tell Claude what to change',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.freeTextIdx).toBe(3);
  });

  it('returns freeTextIdx null when the last option is not a free-text slot', () => {
    const screen = [
      'Choose a model:',
      '  1) Sonnet',
      '  2) Opus',
      '  3) Haiku',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.freeTextIdx).toBeNull();
  });

  it('yes/no prompts always have freeTextIdx null', () => {
    const r = classifyScreen('Continue? [y/N]');
    expect(r.freeTextIdx).toBeNull();
  });

  it('detects free-text in arrow-menu prompts', () => {
    const screen = [
      'Pick a follow-up:',
      '❯ Run tests',
      '  Skip tests',
      '  Edit the plan',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('arrow-menu');
    expect(r.freeTextIdx).toBe(2);
  });
});

describe('classifyScreen — keyboard hint filtering', () => {
  it('does not include keyboard hint lines as menu options', () => {
    const screen = [
      'Would you like to proceed?',
      '❯ Yes',
      '  No',
      '  shift+tab to approve with this feedback',
      '  ctrl-g to edit in VS Code',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.options.map(o => o.label)).toEqual(['Yes', 'No']);
  });
});

describe('classifyScreen — null cases', () => {
  it('returns null on plain assistant output', () => {
    expect(classifyScreen('Working on it…\nDone.\n> ')).toBeNull();
  });

  it('returns null on an empty screen', () => {
    expect(classifyScreen('')).toBeNull();
  });

  it('returns null when only the input box is visible', () => {
    expect(classifyScreen('\n\n> ')).toBeNull();
  });

  it('returns null on claude TUI welcome screen (the false-positive that broke iv-mode cutover)', () => {
    // Real reproduction: ❯ marks the input placeholder, followed by a
    // box-drawing separator and a status line with ⏵⏵ / ◉ chrome.
    const screen = [
      '────────────────────────────────────────',
      '❯ Try "edit <filepath> to..."',
      '────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)     ◉ xhigh · /effort',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('returns null on tool-call status lines with ⎿ tree chrome (arrow-menu false positive)', () => {
    // Reproduces a misdetection observed in iv-mode: claude's TUI shows a
    // slash-command picker (❯ /compact) followed by tool-call status
    // lines (`⎿ Read foo.md`, `⎿ Referenced file ...`). The arrow-menu
    // detector read every ⎿ line as a sibling menu item, surfacing a
    // 10-option "question" to Matrix.
    const screen = [
      'Should this be a separate ticket?',
      '❯ /compact                              (current)',
      '  ⎿ Compacted (ctrl+o to see full summary)',
      '  PreCompact [/home/x/hooks/compact-notify.sh] completed successfully',
      '  ⎿ Referenced file src/YM/HoodieBundle/Service/HoodieDesignService.php',
      '  ⎿ Referenced file src/YM/AdminBundle/Command/RebakeHoodieBackDesignsCommand.php',
      '  ⎿ Read ../.claude/plugins/cache/.../code-quality-reviewer-prompt.md (26 lines)',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('returns null on a numbered run whose items contain ⎿ tree chrome', () => {
    // Defensive: the numbered/lettered detectors now also validate every
    // option via looksLikeRealMenuItem so a tool-call status list under a
    // question line can't be mistaken for a menu.
    const screen = [
      'Pick one:',
      '1. ⎿ Read foo.md',
      '2. ⎿ Read bar.md',
      '3. ⎿ Read baz.md',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('returns null when question text contains TUI chrome glyphs (response text false positive)', () => {
    // Claude's response text can contain numbered lists preceded by garbled
    // status chrome — the ✢ and ● glyphs are TUI decorations, not part of
    // a real interactive prompt. Regression test for a live false positive.
    const screen = [
      '4though for 4s) ✢ · ✢ ●Two issues to fix:',
      '1. Replace the hand-rolled modal with SimpleModal',
      '2. Change em dash to regular hyphen in HoodieSlotNameValues::inputLabel()',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('returns null when question text contains ● (geometric shape chrome)', () => {
    const screen = [
      'Status: ● running — tasks to do:',
      '1. Fix the tests',
      '2. Update the docs',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('returns null on a wrapped prose line read as a 2-item arrow menu (input-box false positive)', () => {
    // Live false positive: the user's long message wraps in claude's input
    // box to `❯ <110+ chars>` + a short continuation, which the arrow-menu
    // detector read as a menu. Wrapped prose exceeds the menu-option length
    // bound, so it must be rejected.
    const screen = [
      'whichever PR(s) you are actually merging?',
      '❯ also can we add a button in the hoodie editor to bake the design using both different bakers so we can quicikly',
      '  compare them?',
    ].join('\n');
    expect(classifyScreen(screen)).toBeNull();
  });

  it('handles cursor-positioning-stripped output where marker + number + label have no spaces', () => {
    // After ANSI/CSI strip of a TUI that positions characters via cursor
    // moves, the lines look like "❯1.Yes,andbypasspermissions" — no space
    // between the marker, the number, or the label. The classifier must
    // still recognise this as a numbered menu.
    const screen = [
      'Claude has written up a plan and is ready to execute. Would you like to proceed?',
      '❯1.Yes,andbypasspermissions',
      '2.Yes,manuallyapproveedits',
      '3.No,refinewithUltraplanonClaudeCodeontheweb',
      '4.TellClaudewhattochange',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options).toHaveLength(4);
    expect(r.options[0].key).toBe('1');
  });

  it('still returns arrow-menu when there IS a real question above the marker', () => {
    const screen = [
      'Which model would you like to use?',
      '❯ Sonnet',
      '  Opus',
      '  Haiku',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('arrow-menu');
  });
});

describe('stripInputBox', () => {
  it('removes the background-filled input field so it is not read as a menu', () => {
    // Claude renders its input box as full-line background-filled rows:
    // `\x1b[48;5;237m\x1b[38;5;239m❯ <text>`. A wrapped/multi-line user
    // message there would otherwise classify as an arrow menu.
    const raw =
      'Some response ending in a question?\r\r\n' +
      '\x1b[48;5;237m\x1b[38;5;239m❯ \x1b[38;5;231mHi there\x1b[39m   \x1b[49m\r\r\n' +
      '\x1b[48;5;237m  \x1b[38;5;231mcan you help me?\x1b[39m   \x1b[49m\r\r\n';
    // Without stripping, this is a false-positive arrow menu.
    expect(classifyScreen(stripAnsi(raw))).not.toBeNull();
    // With stripping, the input field is gone and nothing classifies.
    expect(classifyScreen(stripAnsi(stripInputBox(raw)))).toBeNull();
  });

  it('keeps a genuinely highlighted numbered menu option', () => {
    // The selected option in a real numbered menu can be background-filled
    // too — but it has a number after the marker, so it must survive.
    const raw =
      'Would you like to proceed?\r\r\n' +
      '\x1b[48;5;237m\x1b[38;5;231m❯ 1. Yes, and bypass permissions\x1b[49m\r\r\n' +
      '  2. No, refine\r\r\n';
    const r = classifyScreen(stripAnsi(stripInputBox(raw)));
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.label)).toEqual(['Yes, and bypass permissions', 'No, refine']);
  });
});

describe('PromptDetector', () => {
  it('emits prompt event after idle when a prompt is on screen', async () => {
    const det = new PromptDetector({ idleMs: 60 });
    const events = [];
    det.on('prompt', p => events.push(p));
    det.feed('Continue? [y/N]');
    await new Promise(r => setTimeout(r, 200));
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('yes-no');
  });

  it('does not emit the same prompt twice on subsequent ticks', async () => {
    const det = new PromptDetector({ idleMs: 40 });
    const events = [];
    det.on('prompt', p => events.push(p));
    det.feed('Continue? [y/N]');
    await new Promise(r => setTimeout(r, 100));
    // Same prompt content arrives again (e.g. TUI redraws on resize).
    det.feed('Continue? [y/N]');
    await new Promise(r => setTimeout(r, 100));
    expect(events).toHaveLength(1);
  });

  it('emits again after reset()', async () => {
    const det = new PromptDetector({ idleMs: 40 });
    const events = [];
    det.on('prompt', p => events.push(p));
    det.feed('Continue? [y/N]');
    await new Promise(r => setTimeout(r, 100));
    det.reset();
    det.feed('Continue? [y/N]');
    await new Promise(r => setTimeout(r, 100));
    expect(events).toHaveLength(2);
  });

  it('strips ANSI before classification', async () => {
    const det = new PromptDetector({ idleMs: 40 });
    const events = [];
    det.on('prompt', p => events.push(p));
    det.feed('\x1b[31mContinue?\x1b[0m \x1b[1m[y/N]\x1b[0m');
    await new Promise(r => setTimeout(r, 100));
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('yes-no');
  });

  it('emits unclassified-prompt (not prompt) for a menu it cannot classify', async () => {
    const LONG = 'this is an intentionally very long option label that exceeds the ninety character menu guard so the classifier rejects it as wrapped prose';
    const screen = [
      'What would you like to do?',
      `❯ 1. ${LONG}`,
      `  2. ${LONG} (second)`,
    ].join('\n');
    // Precondition: this is exactly the gap — the classifier rejects it.
    expect(classifyScreen(screen)).toBeNull();
    const det = new PromptDetector({ idleMs: 40 });
    const prompts = [], unclassified = [];
    det.on('prompt', p => prompts.push(p));
    det.on('unclassified-prompt', u => unclassified.push(u));
    det.feed(screen);
    await new Promise(r => setTimeout(r, 120));
    expect(prompts).toHaveLength(0);
    expect(unclassified).toHaveLength(1);
    expect(unclassified[0].screen).toContain('What would you like to do?');
  });

  it('does not emit unclassified-prompt for a normal classifiable menu', async () => {
    const det = new PromptDetector({ idleMs: 40 });
    const prompts = [], unclassified = [];
    det.on('prompt', p => prompts.push(p));
    det.on('unclassified-prompt', u => unclassified.push(u));
    det.feed('Continue? [y/N]');
    await new Promise(r => setTimeout(r, 120));
    expect(prompts).toHaveLength(1);
    expect(unclassified).toHaveLength(0);
  });

  it('emits screen-update for the letter-spaced post-login "Press Enter to continue" screen', async () => {
    // The TUI shimmer-animates this line with per-character escapes, which
    // stripAnsi renders letter-spaced — the old word-spaced cue regex never
    // matched it, so no screen-update fired and the user had to send !enter.
    const det = new PromptDetector({ idleMs: 40 });
    const updates = [];
    det.on('screen-update', u => updates.push(u));
    det.feed('Login successful.\n P r e s s   E n t e r   t o   c o n t i n u e …');
    await new Promise(r => setTimeout(r, 120));
    expect(updates).toHaveLength(1);
    expect(updates[0].hasInputCue).toBe(true);
  });

  it('distinguishes the paste-code cue from the press-enter cue across renders', async () => {
    const det = new PromptDetector({ idleMs: 40 });
    const updates = [];
    det.on('screen-update', u => updates.push(u));
    det.feed('Browser didn\'t open? Use the url below to sign in\nhttps://claude.ai/oauth?x=1\nPaste code here if prompted >');
    await new Promise(r => setTimeout(r, 120));
    det.feed('Login successful. Press Enter to continue…');
    await new Promise(r => setTimeout(r, 120));
    expect(updates).toHaveLength(2);
  });

  it('suppresses a re-render whose long URL was truncated mid-repaint', async () => {
    // After the user pastes their OAuth code the wizard repaints; a partial
    // capture can cut the URL's query tail, and a full-vs-truncated pair must
    // not read as two different sign-in screens (duplicate card in chat).
    const base = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code';
    const det = new PromptDetector({ idleMs: 40 });
    const updates = [];
    det.on('screen-update', u => updates.push(u));
    det.feed(`Claude needs you to sign in.\nOpen this URL: ${base}&state=abc123\nPaste code here >`);
    await new Promise(r => setTimeout(r, 120));
    det.feed(`Claude needs you to sign in.\nOpen this URL: ${base.slice(0, 100)}\nPaste code here >`);
    await new Promise(r => setTimeout(r, 120));
    expect(updates).toHaveLength(1);
  });

  describe('cut-off URL then full URL (detector + relay)', () => {
    const base = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code';
    const full = `${base}&state=abc123&code_challenge=xyz789`;
    const screenFor = url => `Claude needs you to sign in.\nOpen this URL: ${url}\nPaste code here >`;

    // The bridge relay (handleInteractiveScreenUpdate in index.js) judges
    // newness on the unwrapped URLs against the session's surfaced set and
    // sends one message per update that reaches it. Mirrors that step with
    // the same shared helpers.
    function makeRelay() {
      const surfaced = new Set();
      const sent = [];
      return {
        sent,
        onUpdate({ screen, links, hasInputCue }) {
          const unwrapped = unwrapScreenUrls(screen);
          const all = screenUrlList(screen, links);
          const fresh = newUrlsAgainst(surfaced, all);
          if (fresh.length === 0 && !hasInputCue) return;
          for (const u of fresh) {
            for (const v of [...surfaced]) if (isCutOf(v, u)) surfaced.delete(v);
            surfaced.add(u);
          }
          const message = formatTuiCueMessage(unwrapped, [...fresh, ...all.filter(u => !fresh.includes(u))], { hasNewUrls: fresh.length > 0, newUrls: fresh });
          for (const part of message?.parts || []) sent.push(part.plain);
        },
      };
    }
    const urlsSent = relay => relay.sent.filter(m => m.startsWith('http'));

    async function settle(det, text) {
      det.feed(text);
      await new Promise(r => setTimeout(r, 120));
    }

    it('sends the full URL after a cut-off one, and not a repaint of it', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      const updates = [];
      det.on('screen-update', u => { updates.push(u); relay.onUpdate(u); });
      // The cut keeps >80 chars, so the old 80-char prefix signature could
      // not tell it from the full URL.
      const cut = full.slice(0, 100);
      await settle(det, screenFor(cut));
      await settle(det, screenFor(full));
      expect(updates).toHaveLength(2);
      expect(urlsSent(relay)).toEqual([cut, full]);
      await settle(det, screenFor(full));
      expect(updates).toHaveLength(2);
      expect(urlsSent(relay)).toEqual([cut, full]);
    });

    it('delivers the full URL when a cut was repainted twice before it', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      const cut = full.slice(0, 100);
      await settle(det, screenFor(cut));
      await settle(det, screenFor(cut));
      await settle(det, screenFor(full));
      await settle(det, screenFor(full));
      expect(urlsSent(relay)).toEqual([cut, full]);
    });

    it('delivers a retry\'s fresh link, not the earlier one still in the buffer', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      const a = `${base}&state=aaa111&code_challenge=ccc111`;
      const b = `${base}&state=bbb222&code_challenge=ddd222`;
      await settle(det, screenFor(a));
      await settle(det, screenFor(a));
      await settle(det, screenFor(b));
      await settle(det, screenFor(b));
      expect(urlsSent(relay)).toEqual([a, b]);
    });

    it('still suppresses a cut of an already-sent full URL', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      await settle(det, screenFor(full));
      await settle(det, screenFor(full.slice(0, 100)));
      expect(urlsSent(relay)).toEqual([full]);
    });

    // Claude draws the sign-in URL as a terminal hyperlink: every row of it
    // is wrapped in an OSC 8 sequence whose target is the whole address.
    // These rebuild the bytes of its sign-in screen (colours, cursor moves).
    const osc8 = (target, text) => `\x1b]8;id=ab12cd;${target}\x07\x1b[38;5;246m${text}\x1b[39m\x1b]8;;\x07`;
    const signInScreen = (url, { width = 120, below = '' } = {}) => {
      const rows = url.match(new RegExp(`.{1,${width}}`, 'g'));
      return `Browser didn't open?\x1b[23GUse the URL\x1b[35Gbelow\x1b[41Gto\x1b[44Gsign\x1b[49Gin\x1b[52G\x1b[38;5;248m(c to copy)\x1b[39m\r\r\n\r\r\n`
        + rows.map(row => `${osc8(url, row)}\r\r\n`).join('')
        + below
        + `\r\r\n\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\x1b[18Gif\x1b[21Gprompted\r\r\n\x1b[2G\x1b[38;5;248m>\x1b[4G\x1b[39m\x1b[7m \x1b[27m\r\r\n`;
    };
    const shortLink = 'https://claude.ai/oauth/authorize?z-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
    const longLink = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code'
      + '&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference'
      + '+user%3Asessions%3Aclaude_code+user%3Amcp_servers+user%3Afile_upload+user%3Aplugins&code_challenge=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE'
      + '&code_challenge_method=S256&state=ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZyXwV';

    it('does not send a word from the row below the link as part of it', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      // A repaint elsewhere on the screen lands on the row under the link.
      // The row is one word of letters, so it reads as more of the URL.
      const raw = signInScreen(shortLink, { below: 'Hold\r\r\n' });
      expect(extractUrls(unwrapScreenUrls(stripAnsi(raw)))).toEqual([`${shortLink}Hold`]);
      await settle(det, raw);
      expect(urlsSent(relay)).toEqual([shortLink]);
    });

    it('sends a long link whole when it is wrapped over four rows with colour codes', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      await settle(det, signInScreen(longLink));
      expect(urlsSent(relay)).toEqual([longLink]);
    });

    it('sends a wrapped long link whole when a row of it is missing from the text', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      // Prose between the rows stops the rejoin at the first row.
      const rows = longLink.match(/.{1,120}/g);
      const raw = `Browser didn't open? Use the URL below to sign in\r\n${osc8(longLink, rows[0])}\r\n ✻ Working\r\n${osc8(longLink, rows[1])}\r\nPaste code here if prompted >\r\n`;
      await settle(det, raw);
      expect(urlsSent(relay)).toEqual([longLink]);
    });

    it('sends a long wrapped link whole when the terminal marks no links', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      const rows = longLink.match(/.{1,120}/g).map(r => `\x1b[38;5;246m${r}\x1b[39m`).join('\r\r\n');
      await settle(det, `Browser didn't open? Use the URL below to sign in (c to copy)\r\r\n\r\r\n${rows}\r\r\n\r\r\n\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\x1b[18Gif\x1b[21Gprompted\r\r\n`);
      expect(urlsSent(relay)).toEqual([longLink]);
    });

    it('reads links ended by BEL or by ST with their first row, and only web addresses', () => {
      const raw = '\x1b]8;;https://example.test/a\x07\x1b[2mhttps://exam\x1b[0m\x1b]8;;\x07\r\n\x1b]8;;https://example.test/a\x07ple.test/a\x1b]8;;\x07 '
        + '\x1b]8;id=x;https://example.test/b\x1b\\docs\x1b]8;;\x1b\\ \x1b]8;;file:///tmp/c\x07c\x1b]8;;\x07';
      expect(extractLinks(raw)).toEqual([
        { url: 'https://example.test/a', head: 'https://exam', glued: [] },
        { url: 'https://example.test/b', head: 'docs', glued: [] },
      ]);
    });

    it('keeps a longer address that starts with a link as its own link', () => {
      const links = [{ url: 'https://example.test/docs', head: 'https://example.test/docs' }];
      // On one row: a real, longer address.
      const oneRow = 'See https://example.test/docs and https://example.test/docsite/page';
      expect(preferLinkTargets(['https://example.test/docs', 'https://example.test/docsite/page'], links, oneRow))
        .toEqual(['https://example.test/docs', 'https://example.test/docsite/page']);
      // Joined from the row below the link: the link.
      expect(preferLinkTargets(['https://example.test/docsHold'], links, 'https://example.test/docs\nHold')).toEqual(['https://example.test/docs']);
      // Joined from the row below, but the link does not end the row above.
      expect(preferLinkTargets(['https://example.test/docsite/page'], links, 'https://example.test/docsite/\npage')).toEqual(['https://example.test/docsite/page']);
      // The link ends some other row: says nothing about this URL's rows.
      expect(preferLinkTargets(['https://example.test/docsite/page'], links, 'Read https://example.test/docs\nhttps://example.test/docsite/\npage'))
        .toEqual(['https://example.test/docsite/page']);
    });

    it('keeps a longer address shown whole on one row, even when it also wraps at a link\'s end', () => {
      const links = [{ url: 'https://example.test/docs', head: 'https://example.test/docs' }];
      const screen = 'https://example.test/docs\nite\nSee https://example.test/docsite for more';
      expect(preferLinkTargets(['https://example.test/docsite'], links, screen)).toEqual(['https://example.test/docsite']);
    });

    it('drops a word drawn straight after the link on its own row', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      // A repaint moves the cursor up and back (moves the stripped text does
      // not keep) and draws a word: it lands against the end of the link.
      const raw = signInScreen(shortLink).replace(`${osc8(shortLink, shortLink)}\r\r\n`, `${osc8(shortLink, shortLink)}\x1b[3A\x1b[40DHold\r\r\n`);
      expect(extractUrls(stripAnsi(raw))).toEqual([`${shortLink}Hold`]);
      await settle(det, raw);
      expect(urlsSent(relay)).toEqual([shortLink]);
    });

    it('drops a word placed by column number against the end of the link', () => {
      const col = shortLink.length + 1;
      const raw = `${osc8(shortLink, shortLink)}\x1b[${col}GHold\r\n`;
      expect(extractLinks(raw)[0].glued).toEqual(['Hold']);
      expect(screenUrlList(stripAnsi(raw), extractLinks(raw))).toEqual([shortLink]);
    });

    it('leaves text after a gap or on a plain longer address alone', () => {
      const raw = `${osc8('https://example.test/docs', 'https://example.test/docs')}\x1b[40Gsite\r\nSee https://example.test/docsite\r\n`;
      const links = extractLinks(raw);
      expect(links[0].glued).toEqual([]);
      expect(screenUrlList(stripAnsi(raw), links)).toEqual(['https://example.test/docs', 'https://example.test/docsite']);
    });

    it('drops the word below a wrapped link whose last row is a few characters', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      det.on('screen-update', u => relay.onUpdate(u));
      const width = longLink.length - 5;
      await settle(det, signInScreen(longLink, { width, below: 'Hold\r\r\n' }));
      expect(urlsSent(relay)).toEqual([longLink]);
    });

    it('completes a URL only when it holds the whole first row of the one link that continues it', () => {
      const head = 'https://example.test/cb?client=1&st';
      const a = { url: 'https://example.test/cb?client=1&state=aaa', head };
      const b = { url: 'https://example.test/cb?client=1&state=bbb', head };
      expect(preferLinkTargets([head], [a], head)).toEqual([a.url]);
      expect(preferLinkTargets([head], [a, b], head)).toEqual([head]);
      // A complete shorter address that only happens to start the link.
      expect(preferLinkTargets(['https://example.test/cb'], [a], 'https://example.test/cb')).toEqual(['https://example.test/cb']);
      // A link drawn under other words says nothing about the text.
      expect(preferLinkTargets(['https://example.test/cb'], [{ url: a.url, head: 'sign in' }], 'https://example.test/cb')).toEqual(['https://example.test/cb']);
    });

    it('treats a short URL that prefixes a sent one as a different link', () => {
      const a = 'https://example.test/path?x=1';
      expect(newUrlsAgainst([a], ['https://example.test/path'])).toEqual(['https://example.test/path']);
      expect(dropCutUrls([a, 'https://example.test/path'])).toEqual([a, 'https://example.test/path']);
    });

    it('joins a wrapped tail that contains : @ ! ( ) , ;', () => {
      const url = 'https://example.test/cb?next=a:b@c!d(e),f;g';
      const screen = ['Open:', url.slice(0, 30), url.slice(30), 'Paste code here >'].join('\n');
      expect(unwrapScreenUrls(screen)).toContain(url);
    });

    it('compares the unwrapped URL when the TUI wraps it at terminal width', async () => {
      const det = new PromptDetector({ idleMs: 40 });
      const relay = makeRelay();
      const updates = [];
      det.on('screen-update', u => { updates.push(u); relay.onUpdate(u); });
      const wrap = url => url.replace(/(.{60})/g, '$1\n');
      await settle(det, screenFor(wrap(full.slice(0, 100))));
      await settle(det, screenFor(wrap(full)));
      expect(updates).toHaveLength(2);
      expect(updates[1].urls).toEqual([full]);
      expect(urlsSent(relay).at(-1)).toBe(full);
    });
  });

  it('suppresses a wizard repaint whose cue phrase flapped within the oauth family', async () => {
    // After the user pastes their code the wizard repaints: "Paste code
    // here" can scroll away while "use the url below" remains. Both are the
    // SAME sign-in screen — per-phrase cue tokens made the dedup signature
    // flap and re-sent the card (live-test round 2).
    const det = new PromptDetector({ idleMs: 40 });
    const updates = [];
    det.on('screen-update', u => updates.push(u));
    det.feed('Browser didn\'t open? Use the url below to sign in\nhttps://claude.ai/oauth?x=1\nPaste code here if prompted >');
    await new Promise(r => setTimeout(r, 120));
    det.feed('Use the url below to sign in\nhttps://claude.ai/oauth?x=1');
    await new Promise(r => setTimeout(r, 120));
    expect(updates).toHaveLength(1);
  });

  it('still emits for a genuinely different URL under the same cue', async () => {
    const det = new PromptDetector({ idleMs: 40 });
    const updates = [];
    det.on('screen-update', u => updates.push(u));
    det.feed('Open this URL: https://claude.ai/first\nPaste code here >');
    await new Promise(r => setTimeout(r, 120));
    det.feed('Open this URL: https://claude.ai/second\nPaste code here >');
    await new Promise(r => setTimeout(r, 120));
    expect(updates).toHaveLength(2);
  });
});

describe('looksLikeUnclassifiedMenu', () => {
  const LONG = 'a'.repeat(120);

  it('flags a ❯ numbered menu the classifier rejected (overlong labels)', () => {
    const screen = `What would you like to do?\n❯ 1. ${LONG}\n  2. ${LONG}`;
    expect(classifyScreen(screen)).toBeNull();           // the gap
    expect(looksLikeUnclassifiedMenu(screen)).toBe(true);
  });

  it('ignores a prose numbered list with no selection cursor', () => {
    expect(looksLikeUnclassifiedMenu('Here are the steps:\n1. First do this\n2. Then do that')).toBe(false);
  });

  it('ignores a bare ❯ slash-command suggestion (no numbered/lettered option)', () => {
    expect(looksLikeUnclassifiedMenu('❯ /compact\n⎿ summary line')).toBe(false);
  });

  it('ignores a folded-paste placeholder under the cursor', () => {
    expect(looksLikeUnclassifiedMenu('❯ [Pasted text #1 +9 lines]')).toBe(false);
  });

  it('ignores plain output and empty input', () => {
    expect(looksLikeUnclassifiedMenu('All done. Nothing to pick here.')).toBe(false);
    expect(looksLikeUnclassifiedMenu('')).toBe(false);
    expect(looksLikeUnclassifiedMenu(null)).toBe(false);
  });
});

describe('queued-message widget (type-ahead) is not a prompt', () => {
  // Claude Code renders messages typed while it is busy ("type-ahead") in a
  // queued-message widget: one or more `❯ <text>` lines closed by a
  // `❯ Press up to edit queued messages` footer. A queued message that happens
  // to begin with "1." (here the user's reply "1. also to be clear …") is
  // structurally identical to a numbered menu item, so the detector surfaced a
  // phantom prompt while claude was mid-turn. The widget lines must be ignored.
  const queuedScreen = [
    '  ❯ 1. also to be clear the designs are not linked to a book',
    '',
    '❯ Press up to edit queued messages',
    '────────────────────────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ctrl+t to hide tasks            ◉ xhigh · /effort',
  ].join('\n');

  it('looksLikeUnclassifiedMenu ignores a queued type-ahead message', () => {
    expect(looksLikeUnclassifiedMenu(queuedScreen)).toBe(false);
  });

  it('classifyScreen does not surface multiple queued messages as a menu', () => {
    // Two queued messages that read like a 1./2. menu would otherwise pass the
    // numbered-run guard (selection marker present).
    const twoQueued = [
      '  ❯ 1. first thing the user typed ahead while claude was busy',
      '  ❯ 2. second thing the user typed ahead while claude was busy',
      '❯ Press up to edit queued messages',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt',
    ].join('\n');
    expect(classifyScreen(twoQueued)).toBeNull();
  });

  it('handles a queued widget whose footer renders as its own background-filled line', () => {
    // Regression for the stripInputBox/stripQueuedWidget ordering hazard: when
    // the widget footer arrives as a standalone background-filled row,
    // stripInputBox (which drops bg-filled non-menu lines) must not delete it
    // before stripQueuedWidget can anchor on it — otherwise the numbered queued
    // line (kept by the numbered exception) trips the phantom menu again.
    const bg = '\x1b[48;5;237m', fg = '\x1b[38;5;231m', rst = '\x1b[0m';
    const raw = [
      `${bg}${fg}❯ 1. also to be clear the designs are not linked to a book${rst}`,
      `${bg}${fg}❯ Press up to edit queued messages${rst}`,
    ].join('\n');
    // Mirror the live _check pipeline: stripInputBox -> stripAnsi -> stripQueuedWidget.
    const screen = stripQueuedWidget(stripAnsi(stripInputBox(raw)));
    expect(looksLikeUnclassifiedMenu(screen)).toBe(false);
  });

  it('stripQueuedWidget blanks the footer and marker lines, tolerating spacer blanks', () => {
    const screen = [
      'keep this prose line',
      '  ❯ a queued message',
      '',
      '❯ Press up to edit queued messages',
    ].join('\n');
    expect(stripQueuedWidget(screen).split('\n')).toEqual([
      'keep this prose line',
      '',
      '',
      '',
    ]);
  });

  it('stripQueuedWidget leaves screens without the widget untouched and is idempotent', () => {
    const plain = 'Which approach?\n❯ 1. Yes\n  2. No';
    expect(stripQueuedWidget(plain)).toBe(plain);
    const widget = '  ❯ typed ahead\n❯ Press up to edit queued messages';
    const once = stripQueuedWidget(widget);
    expect(stripQueuedWidget(once)).toBe(once);
  });

  it('still classifies a real menu that coexists with the queued widget', () => {
    // The widget sits above an actual AskUserQuestion menu; blanking the widget
    // must not eat the real menu below it.
    const both = [
      '  ❯ should we also bump the timeout?',
      '❯ Press up to edit queued messages',
      'Which approach should we take?',
      '❯ 1. Refactor the parser',
      '  2. Patch the regex',
    ].join('\n');
    const r = classifyScreen(both);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.label)).toEqual(['Refactor the parser', 'Patch the regex']);
  });
});

describe('classifyScreen — option descriptions (AskUserQuestion-style)', () => {
  const screen = [
    'What would you like me to do?',
    '1. Everything actionable',
    '   All of the above plus the export fix and nav redirect.',
    '2. Just the blockers',
    '   Only the CI fix and styles storage.',
    '3. Type something.',
  ].join('\n');

  it('captures each option header plus its indented description', () => {
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options).toHaveLength(3);
    expect(r.options[0].label).toBe('Everything actionable');
    expect(r.options[0].description).toContain('All of the above plus the export fix');
    expect(r.options[1].label).toBe('Just the blockers');
    expect(r.options[1].description).toContain('Only the CI fix and styles storage');
    // Last option has no description line.
    expect(r.options[2].label).toBe('Type something.');
    expect(r.options[2].description).toBeUndefined();
    // "Type something." is detected as the free-text slot.
    expect(r.freeTextIdx).toBe(2);
  });
});

describe('extractPreamble', () => {
  // An AskUserQuestion render in the shape a live PTY session produces
  // (stripped + blank-collapsed; invented content), saved as a fixture. The detector must recover the prose
  // claude wrote above the menu, without the question/options/chrome.
  const render = fs.readFileSync(path.join(__dir, 'fixtures', 'auq-preamble-render.txt'), 'utf-8');
  const question = "Once a job's lease has expired while the worker is still backing off between attempts, what should happen to the retry that is already scheduled for the job after the original attempt fails?";

  it('recovers the prose above the menu from a real render', () => {
    const { preamble, complete } = extractPreamble(render, { question });
    expect(complete).toBe(true);
    expect(preamble).toContain('controlled capture');
    expect(preamble).toContain('live-demonstrates the bug');
    // Must NOT include the question text or the option labels.
    expect(preamble).not.toContain('what should happen to the retry');
    expect(preamble).not.toContain('Suppress the duplicate');
    expect(preamble).not.toContain('Keep it');
  });

  it('returns incomplete for input with no menu/question widget', () => {
    expect(extractPreamble('just some plain output, nothing to pick', { question })).toEqual({ preamble: '', complete: false });
    expect(extractPreamble('', { question })).toEqual({ preamble: '', complete: false });
    expect(extractPreamble(render, null)).toEqual({ preamble: '', complete: false });
  });

  it('strips ANSI and collapses blank runs before extracting', () => {
    const raw = [
      '\x1b[2m●\x1b[0m Here is my reasoning about the choice.',
      '', '', '', '',  // blank run (spinner artifact)
      'What would you like?',
      '1. Alpha',
      '   does A',
      '2. Beta',
    ].join('\n');
    const { preamble, complete } = extractPreamble(raw, { question: 'What would you like?' });
    expect(complete).toBe(true);
    expect(preamble).toContain('Here is my reasoning about the choice');
    expect(preamble).not.toContain('Alpha');
  });
});

describe('extractPreamble — noisy real capture (todo widget + spinner + queued msg)', () => {
  // A raw-PTY AskUserQuestion render in the shape captured live (invented
  // content). Between claude's
  // prose and the menu the raw PTY buffer interleaves: a TodoWrite widget
  // (repainted ~4×, some frames garbled by redraw), a spinner status line, and
  // a *queued user message* echoed in scrollback. The greedy extractor swept
  // all of that into the surfaced preamble; the tightened one must not.
  const noisy = fs.readFileSync(path.join(__dir, 'fixtures', 'auq-preamble-noisy.txt'), 'utf-8');
  const prompt = {
    kind: 'numbered',
    question: 'How far should the @stylekit migration go in this work?',
    options: [
      { key: '1', label: 'New + components we replace' },
      { key: '2', label: 'New components only' },
      { key: '3', label: 'Migrate the whole client now' },
      { key: '4', label: 'Type something.' },
    ],
  };

  it('recovers the real prose', () => {
    const { preamble, complete } = extractPreamble(noisy, prompt);
    expect(complete).toBe(true);
    expect(preamble).toContain('Good news on feasibility');
    expect(preamble).toContain('The only real decision is how much to migrate now');
  });

  it('drops the TodoWrite widget chrome', () => {
    const { preamble } = extractPreamble(noisy, prompt);
    expect(preamble).not.toMatch(/\d+\s+tasks?\s+\(\d+\s+done/i); // "7 tasks (2 done, …)"
    expect(preamble).not.toContain('+2 completed');
    // garbled todo items leaked through the old looksLikeProse filter
    expect(preamble).not.toContain('opose 2-3 integrat');
  });

  it('drops the spinner status line', () => {
    const { preamble } = extractPreamble(noisy, prompt);
    expect(preamble).not.toContain('Asking clarifying questions');
    expect(preamble).not.toMatch(/[↑↓]\s*[\d.]+k?\s+tokens/i); // "↓ 39.6k tokens"
  });

  it('drops the queued user message echoed in scrollback', () => {
    const { preamble } = extractPreamble(noisy, prompt);
    expect(preamble).not.toContain('should we split the client out of vite');
  });
});

describe('preambleMatchesText', () => {
  it('matches the same prose despite minor glyph glitches', () => {
    const captured = 'I reviewed the batch and found eight issues across CI and the editor navigator';
    const transcript = 'I reviewed the batch and found eight issues across CI and the editor navigator pipeline.';
    expect(preambleMatchesText(captured, transcript)).toBe(true);
  });
  it('does not match unrelated text', () => {
    expect(preambleMatchesText('the quick brown fox jumps over lazy dogs today', 'completely different sentence about weather and rain')).toBe(false);
  });
  it('returns false for empty or tiny inputs', () => {
    expect(preambleMatchesText('', 'anything here at all')).toBe(false);
    expect(preambleMatchesText('two words', 'two words')).toBe(false);
  });
  it('does not match a short preamble merely contained in a much longer message', () => {
    const shortPreamble = 'fixing the editor navigator pipeline bug today now';
    const longUnrelated = 'fixing the editor navigator pipeline bug today now ' +
      'but also rewriting the entire authentication subsystem and migrating the database ' +
      'plus refactoring the deployment scripts and updating every dependency across services';
    expect(preambleMatchesText(shortPreamble, longUnrelated)).toBe(false);
  });
});

describe('isIdleReadyScreen', () => {
  it('returns false for an empty / pre-render screen', () => {
    expect(isIdleReadyScreen('')).toBe(false);
    expect(isIdleReadyScreen('\x1b[2J\x1b[H')).toBe(false);
  });

  it('returns true for an idle input screen (bypass-permissions status line)', () => {
    const screen = [
      '❯ ',
      '────────────────────────────────────────',
      '⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n');
    expect(isIdleReadyScreen(screen)).toBe(true);
  });

  it('returns true for the "? for shortcuts" idle hint', () => {
    expect(isIdleReadyScreen('❯ \n──────\n  ? for shortcuts')).toBe(true);
  });

  it('returns false while a turn is running (esc to interrupt present)', () => {
    // The working state shows BOTH the bypass status line AND "esc to
    // interrupt" — the interrupt hint must win so we keep waiting.
    const screen = [
      '✻ Baking… (12s)',
      '────────────────────────────────────────',
      '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt',
    ].join('\n');
    expect(isIdleReadyScreen(screen)).toBe(false);
  });

  it('returns false while compacting (spinner + esc to interrupt)', () => {
    const screen = [
      '✻ Compacting conversation…',
      '────────────────────────────────────────',
      '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt',
    ].join('\n');
    expect(isIdleReadyScreen(screen)).toBe(false);
  });

  it('is robust to cursor-forward gaps that collapse spaces', () => {
    // claude renders inter-word gaps with CSI cursor-forward (\x1b[1C), which
    // stripAnsi turns into spaces — but real captures sometimes arrive with
    // the words run together. Both the idle and working tokens must match
    // their whitespace-stripped forms.
    expect(isIdleReadyScreen('⏵⏵bypasspermissionson (shift+tabtocycle)')).toBe(true);
    expect(isIdleReadyScreen('⏵⏵bypasspermissionson·esctointerrupt')).toBe(false);
  });

  it('returns true for the logged-out screen (parked /login must not wait for the hardcap)', () => {
    // A `claude --resume` spawned while logged out never paints the normal
    // idle footer — without the logged-out token, a parked /login only ran at
    // the 120s hardcap while the user's retries bounced off "still resuming".
    expect(isIdleReadyScreen('❯ \n──────\nNot logged in · Please run /login')).toBe(true);
    expect(isIdleReadyScreen('❯ \n──────\nNot logged in · Run /login')).toBe(true);
    // A login past its maximum age shows its own footer.
    expect(isIdleReadyScreen('❯ \n──────\nLogin reached its time limit · Please run /login')).toBe(true);
    // Letter-spaced render of the same state must also match.
    expect(isIdleReadyScreen('N o t   l o g g e d   i n  ·  Run /login')).toBe(true);
  });

  it('is NOT ready for mere conversation text containing "not logged in"', () => {
    // A resumed session repaints its old transcript into the tail; prose
    // discussing login states must not release the resume hold. Only the
    // exact status-footer form (with the · separator and /login command)
    // counts.
    expect(isIdleReadyScreen('● The deploy failed because you are not logged in to npm.\n✻ Loading…')).toBe(false);
    expect(isIdleReadyScreen('● It said "Not logged in" and then continued.')).toBe(false);
  });

  it('is NOT ready when the logged-out footer sits above the bottom lines (stale scrollback)', () => {
    const screen = [
      'Not logged in · Please run /login',
      'line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6',
    ].join('\n');
    expect(isIdleReadyScreen(screen)).toBe(false);
  });

  it('is NOT ready while the resume-summary picker is showing', () => {
    // The picker shows "Enter to confirm · Esc to cancel" — NOT the idle
    // "bypass permissions" status line — so the resume hold must keep waiting
    // and never type the held message into the menu.
    const screen = [
      'This session is 2h 35m old and 200.2k tokens.',
      'We recommend resuming from a summary.',
      '❯ 1. Resume from summary (recommended)',
      '  2. Resume full session as-is',
      "  3. Don't ask me again",
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(isIdleReadyScreen(screen)).toBe(false);
  });
});

describe('classifyScreen — resume-from-summary picker', () => {
  // Real modal claude shows when resuming a previously-compacted session. The
  // bridge must surface this as a numbered question; if classifyScreen ever
  // stops catching it, auto-resume of a compacted iv session silently stalls
  // (the picker blocks input and is never answered).
  it('classifies the resume-summary picker as a numbered prompt', () => {
    const screen = [
      'This session is 2h 35m old and 200.2k tokens.',
      'Resuming the full session will consume a substantial portion of your usage',
      'limits. We recommend resuming from a summary.',
      '',
      '❯ 1. Resume from summary (recommended)',
      '  2. Resume full session as-is',
      "  3. Don't ask me again",
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    const r = classifyScreen(screen);
    expect(r).not.toBeNull();
    expect(r.kind).toBe('numbered');
    expect(r.options.map(o => o.label)).toEqual([
      'Resume from summary (recommended)',
      'Resume full session as-is',
      "Don't ask me again",
    ]);
    expect(r.question).toMatch(/recommend resuming from a summary/);
  });
});

describe('loginSuccessNearAutoEnterCue', () => {
  it('matches the real post-login success screen (success line just above the cue)', () => {
    const screen = [
      ' Login successful. Logged in as pat@example.com',
      '',
      ' Press Enter to continue…',
    ].join('\n');
    expect(loginSuccessNearAutoEnterCue(screen)).toBe(true);
  });

  it('matches when success and cue share a single line', () => {
    expect(loginSuccessNearAutoEnterCue('Login successful. Press Enter to continue…')).toBe(true);
  });

  it('matches the letter-spaced shimmer rendering of the success screen', () => {
    const screen = [
      'L o g i n   s u c c e s s f u l .',
      'P r e s s   E n t e r   t o   c o n t i n u e …',
    ].join('\n');
    expect(loginSuccessNearAutoEnterCue(screen)).toBe(true);
  });

  it('does NOT match stale success text in scrollback above an unrelated cue', () => {
    // A resumed session repaints its old transcript into the tail. A previous
    // login's success text sitting well above a later "Press Enter to
    // dismiss" notice must not read as a fresh login success — a
    // whole-screen match here is what triggered spurious auto-returns to
    // print mode (Bugbot, PR #162).
    const screen = [
      '> earlier chat about how the login successful message looked',
      'assistant: yes, it said "Logged in as pat@example.com"',
      'some more transcript',
      'and more transcript',
      'yet more transcript',
      'still more transcript',
      'A new version of claude is available.',
      'Press Enter to dismiss',
    ].join('\n');
    expect(loginSuccessNearAutoEnterCue(screen)).toBe(false);
  });

  it('does NOT match a success screen with no press-Enter cue', () => {
    expect(loginSuccessNearAutoEnterCue('Login successful. Logged in as pat@example.com')).toBe(false);
  });

  it('handles empty and cue-less input', () => {
    expect(loginSuccessNearAutoEnterCue('')).toBe(false);
    expect(loginSuccessNearAutoEnterCue('just some ordinary output')).toBe(false);
  });
});

describe('loginSuccessNearAutoEnterCue (wrapped cue)', () => {
  it('finds a press-Enter cue wrapped across two lines', () => {
    // Narrow terminals can wrap the cue; the auto-Enter decision matches the
    // whole compacted screen so it still fires — the success locator must
    // agree or the flow never returns to print mode.
    const screen = [
      ' Login successful. Logged in as pat@example.com',
      ' Press Enter',
      ' to continue…',
    ].join('\n');
    expect(loginSuccessNearAutoEnterCue(screen)).toBe(true);
  });

  it('still rejects stale success text far above a wrapped cue', () => {
    const screen = [
      'transcript: the login successful message from before',
      'more transcript',
      'more transcript',
      'more transcript',
      'more transcript',
      'A new version is available.',
      'Press Enter',
      'to dismiss',
    ].join('\n');
    expect(loginSuccessNearAutoEnterCue(screen)).toBe(false);
  });
});

describe('classifyScreen — /login method select is a complete, answerable prompt', () => {
  // The login select is a fixed Claude Code screen: a "Login" heading, one
  // sentence, "Select login method:" and three methods. Everything above it
  // (the slash-command picker that launched /login, the input-box border and
  // a resumed conversation) is a different screen region. Marking the select
  // incomplete because of that left /login from chat stuck behind "Claude is
  // waiting for a prompt that the bridge cannot show in full".
  const raw = fs.readFileSync(path.join(__dir, 'fixtures', 'login-select-raw.txt'), 'utf-8');
  const bordered = fs.readFileSync(path.join(__dir, 'fixtures', 'login-select-effort-border.txt'), 'utf-8');
  const history = Array.from({ length: 300 }, (_, i) => `● Earlier reply line ${i} from the resumed conversation`).join('\r\n') + '\r\n';

  it('marks the captured /login select complete and keeps only the login panel as its question', () => {
    for (const screen of [stripAnsi(raw), bordered]) {
      const r = classifyScreen(screen);
      expect(r.kind).toBe('numbered');
      expect(r.questionComplete).toBe(true);
      expect(r.question).toMatch(/^Login Claude Code can be used with your Claude subscription/);
      expect(r.question).toMatch(/Select login method:$/);
      expect(r.question).not.toMatch(/design-login|\/effort|Sign in with your Anthropic account/);
      expect(r.options.map(o => o.key)).toEqual(['1', '2', '3']);
    }
  });

  it('stays complete below a long resumed conversation and a truncated buffer', () => {
    const r = classifyScreen(stripAnsi(history + raw), { bufferTruncated: true });
    expect(r.questionComplete).toBe(true);
    expect(r.question).toMatch(/^Login .*Select login method:$/);
  });

  it('PromptDetector emits it as answerable after a long resume repaint', async () => {
    const det = new PromptDetector({ idleMs: 30, bufferLimit: 4000 });
    const prompts = [];
    det.on('prompt', p => prompts.push(p));
    det.feed(history);
    det.feed(raw);
    await new Promise(r => setTimeout(r, 120));
    expect(prompts).toHaveLength(1);
    expect(prompts[0].questionComplete).toBe(true);
    expect(prompts[0].options[0].label).toMatch(/^Claude account with subscription/);
    // Matron gets one button per sign-in method, and a tap on the first types "1".
    expect(promptButtons(prompts[0]).buttons).toHaveLength(3);
    expect(promptResponseForButton(prompts[0], 0)).toEqual({ kind: 'numbered', key: '1' });
  });

  it('keeps a look-alike with an unknown option blocked', () => {
    const r = classifyScreen(stripAnsi(raw).replace('3rd-party platform', 'Run the deploy script'));
    expect(r.questionComplete).toBe(false);
  });

  it('names each method exactly on its button, even when a redraw skipped letters', () => {
    // Claude Code repaints only the cells that changed, so a letter already on
    // screen at that spot never reaches the byte stream and reads as a space.
    const screen = stripAnsi(raw)
      .replace('Claude account with subscription · Individual, Team, or Enterprise', 'Claude acc unt with subscription · Individual, Team, or E terprise')
      .replace('Select login method:', 'Select l gin method:');
    const r = classifyScreen(screen);
    expect(r.questionComplete).toBe(true);
    expect(r.options.map(o => o.label)).toEqual(['Claude account with subscription', 'Anthropic Console account', '3rd-party platform']);
    expect(r.options.map(o => o.key)).toEqual(['1', '2', '3']);
  });

  it('keeps an option blocked when more than a couple of letters are missing', () => {
    const r = classifyScreen(stripAnsi(raw).replace('Anthropic Console account', 'An       ole account'));
    expect(r.questionComplete).toBe(false);
  });

  it('keeps the known options blocked under a different question', () => {
    const r = classifyScreen(stripAnsi(raw).replace('Select login method:', 'Approve this command:'));
    expect(r.questionComplete).toBe(false);
  });
});
