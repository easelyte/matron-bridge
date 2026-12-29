import { screenBlock, screenFingerprint } from './terminal-screen.js';

// Three commands for an interactive session's terminal, for the times the
// bridge cannot show what Claude is asking:
//
//   !screen         what the terminal shows now, as text
//   !keys <keys…>   press keys, one after another
//   !type <text>    type text into the terminal, without Enter
//
// They only run for a message the user typed into the session's own chat, and
// keys are only pressed on a screen the user has just been shown: if it changed
// since, the new screen is shown instead and nothing is pressed. Nothing typed
// is repeated back: the replies name keys such as Enter, and count characters.

// Key names as typed -> the name lib/pty-input.js knows.
const KEY_ALIASES = {
  enter: 'enter', return: 'enter',
  esc: 'esc', escape: 'esc',
  up: 'up', down: 'down', left: 'left', right: 'right',
  tab: 'tab', 'shift-tab': 'shift-tab', 'shift+tab': 'shift-tab',
  space: 'space', backspace: 'backspace',
};
const KEY_LABELS = {
  enter: 'Enter', esc: 'Esc', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  tab: 'Tab', 'shift-tab': 'Shift+Tab', space: 'Space', backspace: 'Backspace',
};
export const MAX_KEYS = 30;
export const MAX_TYPED_CHARS = 4000;

export const KEYS_USAGE = 'Usage: !keys followed by keys to press, with spaces between them: enter, esc, up, down, left, right, tab, shift-tab, space, backspace, or one character such as 1 or y. For example: !keys down down enter';
export const TYPE_USAGE = 'Usage: !type followed by the text to type into the terminal. It is typed without Enter; send !keys enter to submit it.';
export const SCREEN_HINT = 'To act on it: !keys presses keys (for example !keys down enter), !type types text without pressing Enter.';
export const NOT_OWNER_NOTICE = '!screen, !keys and !type only work when you type them in this chat yourself.';
export const NO_TERMINAL_NOTICE = 'This chat has no interactive terminal to show. Only Claude sessions in interactive mode have one.';
export const SCREEN_UNAVAILABLE_NOTICE = 'The terminal cannot be read on this bridge: its terminal emulator is not installed. Run npm install in the bridge checkout and restart it.';
export const SCREEN_CHANGED_NOTICE = 'Nothing was pressed: the terminal is not as you last saw it. This is what it shows now. Send the command again if it still applies.';

// text -> { kind: 'screen' } | { kind: 'keys', keys } | { kind: 'type', text }
// | { kind: 'usage', message } | null when it is none of the three.
export function classifyScreenCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const word = trimmed.split(/\s+/)[0].toLowerCase();
  if (word === '!screen') return { kind: 'screen' };
  if (word === '!keys') {
    const names = trimmed.split(/\s+/).slice(1);
    if (!names.length || names.length > MAX_KEYS) return { kind: 'usage', message: KEYS_USAGE };
    const keys = [];
    for (const name of names) {
      const known = KEY_ALIASES[name.toLowerCase()];
      // One printable character is a key too, typed as it is.
      if (known) keys.push(known);
      else if (/^[\x21-\x7e]$/.test(name)) keys.push(name);
      else return { kind: 'usage', message: KEYS_USAGE };
    }
    return { kind: 'keys', keys };
  }
  if (word === '!type') {
    // The text as typed, inner spacing included.
    const typed = trimmed.slice(word.length).replace(/^\s/, '');
    if (!typed.trim() || typed.length > MAX_TYPED_CHARS) return { kind: 'usage', message: TYPE_USAGE };
    return { kind: 'type', text: typed };
  }
  return null;
}

// What was pressed, for the reply. A character is counted, never shown: it
// may be part of something private.
export function describeKeys(keys) {
  return keys.map((k) => KEY_LABELS[k] || 'a character').join(', ');
}

// Whether the user themselves typed this message into the session's chat:
// nothing the bridge composed (a reminder, a room message, a carried-on
// note), and every cause of it one of their own messages.
export function typedByOwner({ bridgeOrigin = false, causes = null } = {}) {
  return !bridgeOrigin && Array.isArray(causes) && causes.length > 0
    && causes.every((c) => c?.kind === 'user_message');
}

export const STILL_RUNNING_NOTICE = 'Nothing was done: your last !keys or !type was still going in. Look at its reply first, then send this again.';
export const SESSION_ENDED_NOTICE = 'The interactive session has ended, so there is no terminal to show.';
export const ENDED_NOTICE = 'the interactive session is no longer running.';

// Run one classified command. `terminal` is the session's interactive
// terminal, or null when it has none:
//   capture()            -> rows of the screen, or null when it cannot be read
//   alive()              -> false once the session has ended
//   refusal(keysOrNull)  -> why nothing may be typed now, or '' (null = text)
//   pressKeys(keys)      -> resolves true once pressed and the screen has
//                           settled, false when nothing went in
//   typeText(text)       -> the same for typed text
// `seen` is the session's record of the screen the user saw last
// ({ value, busy }).
//
// `send(reply)` sends the reply to the chat. The screen a reply shows (or,
// after !type, leaves the user with) counts as seen only once its reply has
// been sent, and the next command waits for that: keys are never pressed on a
// screen the chat does not have yet. Returns the reply.
export async function runScreenCommand(command, { terminal, seen, owner, send }) {
  const answer = async (reply) => { await send(reply); return reply; };
  if (!owner) return answer(NOT_OWNER_NOTICE);
  if (command.kind === 'usage') return answer(command.message);
  if (!terminal) return answer(NO_TERMINAL_NOTICE);
  // One at a time. A second command sent before the first one's reply would
  // act on a screen the user has not seen.
  if (seen.busy) return answer(STILL_RUNNING_NOTICE);
  seen.busy = true;
  try {
    const { reply, shown } = await runOne(command, { terminal, seen });
    await send(reply);
    if (shown) seen.value = shown;
    return reply;
  } finally {
    seen.busy = false;
  }
}

async function runOne(command, { terminal, seen }) {
  // No rows: the session ended meanwhile, or the bridge has no emulator.
  const unreadable = () => (terminal.alive?.() === false ? SESSION_ENDED_NOTICE : SCREEN_UNAVAILABLE_NOTICE);
  const show = async (lead, hint = SCREEN_HINT, pressed = '') => {
    const rows = await terminal.capture();
    if (!rows) return { reply: [pressed, unreadable()].filter(Boolean).join(' ') };
    return { reply: [lead, screenBlock(rows), hint].filter(Boolean).join('\n\n'), shown: screenFingerprint(rows) };
  };
  if (command.kind === 'screen') return show('The terminal shows:');

  const keys = command.kind === 'keys' ? command.keys : null;
  const refusal = terminal.refusal(keys);
  if (refusal) return { reply: refusal };
  const before = await terminal.capture();
  if (!before) return { reply: unreadable() };
  if (screenFingerprint(before) !== seen.value) return show(SCREEN_CHANGED_NOTICE, '');

  const went = keys ? await terminal.pressKeys(keys) : await terminal.typeText(command.text);
  if (went !== true) {
    // Something came up while the screen was read: say what, not "ended".
    const why = terminal.refusal(keys);
    return { reply: why || `Nothing was ${keys ? 'pressed' : 'typed'}: ${ENDED_NOTICE}` };
  }
  if (keys) {
    const pressed = `Pressed ${describeKeys(keys)}.`;
    return show(`${pressed} The terminal now shows:`, SCREEN_HINT, pressed);
  }
  // The screen now holds the text, which is not repeated here. It counts as
  // seen, so that Enter can follow.
  const after = await terminal.capture();
  const count = [...command.text].length;
  return {
    reply: `Typed ${count} character${count === 1 ? '' : 's'} into the terminal, without Enter. They are not repeated here. Send !keys enter to submit, or !screen to look first.`,
    shown: after ? screenFingerprint(after) : undefined,
  };
}
