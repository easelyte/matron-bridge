import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  looksLikePermissionDialog,
  permissionHookActive,
  permissionDialogMayBeOnScreen,
  routeInteractivePrompt,
  screenPermissionPrompt,
  screenShowsPermissionQuestion,
  PERMISSION_GUARD_GRACE_MS,
  PERMISSION_HOOK_FORGET_MS,
  PERMISSION_HOOK_GRACE_MS,
} from '../lib/permission-hook-cover.js';
import { PromptDetector } from '../lib/prompt-detector.js';
import { InteractiveSession } from '../lib/interactive-session.js';
import { createPermissionRegistry } from '../lib/permission-prompt.js';
import { PERMISSION_REQUEST_FETCH_TIMEOUT_MS, PERMISSION_REQUEST_POLL_MS } from '../lib/permission-request-hook.js';

const opts = (...labels) => labels.map((label, i) => ({ key: String(i + 1), label }));
// As read off a live Claude Code 2.1 screen in auto mode.
const bashDialog = {
  kind: 'numbered',
  questionComplete: false,
  question: '│ Hook PreToolUse:Bash requires confirmation for this command: │ live check [settings] settings.json to update hooks Do you want to proceed?',
  options: opts('Yes', 'No'),
};
const editDialog = {
  kind: 'numbered', questionComplete: true,
  question: 'Edit file src/a.js Do you want to make this edit to a.js?',
  options: opts('Yes', 'Yes, allow all edits during this session (shift+tab)', 'No, and tell Claude what to do differently (esc)'),
};
// As read off a live Claude Code 2.1 screen in an auto-mode session.
const planDialog = {
  kind: 'numbered', questionComplete: false,
  question: 'Would you like to proceed?',
  options: opts('Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change'),
};
const askQuestion = {
  kind: 'numbered', questionComplete: true,
  question: 'Which database should the tests use?',
  options: opts('SQLite', 'Postgres'),
};

describe('looksLikePermissionDialog', () => {
  it('matches Claude\'s permission dialogs', () => {
    expect(looksLikePermissionDialog(bashDialog)).toBe(true);
    expect(looksLikePermissionDialog(editDialog)).toBe(true);
  });

  it('judges by the options alone, so a repaint that lost the question still counts', () => {
    expect(looksLikePermissionDialog({ ...bashDialog, question: 'live check' })).toBe(true);
    expect(looksLikePermissionDialog({ ...editDialog, question: '' })).toBe(true);
  });

  it('leaves plan approval and questions alone', () => {
    expect(looksLikePermissionDialog(planDialog)).toBe(false);
    expect(looksLikePermissionDialog(askQuestion)).toBe(false);
    expect(looksLikePermissionDialog({ ...bashDialog, options: opts('Yes') })).toBe(false);
    expect(looksLikePermissionDialog({ ...bashDialog, options: opts('No', 'Yes') })).toBe(false);
    expect(looksLikePermissionDialog(null)).toBe(false);
  });
});

describe('screenShowsPermissionQuestion', () => {
  it('finds the permission question in an unparsed screen', () => {
    expect(screenShowsPermissionQuestion('Bash command\n  rm -rf x\n Do you want to proceed?\n ❯ 1. Ye')).toBe(true);
    expect(screenShowsPermissionQuestion('Select a theme\n ❯ 1. Dark')).toBe(false);
    expect(screenShowsPermissionQuestion(undefined)).toBe(false);
  });
});

describe('permissionDialogMayBeOnScreen', () => {
  const now = 100_000;
  it('blocks typing while a screen copy waits for the hook', () => {
    expect(permissionDialogMayBeOnScreen({ gated: true, held: true, pending: 0, lastHookAt: 0, now })).toBe(true);
  });
  it('blocks typing while the hook polls for an unanswered card', () => {
    expect(permissionDialogMayBeOnScreen({ gated: true, held: false, pending: 1, lastHookAt: now - 400, now })).toBe(true);
  });
  it('outlasts one poll that takes its whole timeout', () => {
    const sinceLastPoll = PERMISSION_REQUEST_FETCH_TIMEOUT_MS + PERMISSION_REQUEST_POLL_MS;
    expect(sinceLastPoll).toBeGreaterThan(PERMISSION_HOOK_GRACE_MS);
    expect(permissionDialogMayBeOnScreen({ gated: true, held: false, pending: 1, lastHookAt: now - sinceLastPoll, now })).toBe(true);
  });
  it('blocks typing until Claude has closed the dialog on a collected answer', () => {
    const after = (ms) => permissionDialogMayBeOnScreen({ gated: true, held: false, pending: 0, lastHookAt: now - ms, answeredAt: now - ms, now });
    expect(after(0)).toBe(true);
    expect(after(PERMISSION_HOOK_FORGET_MS - 1)).toBe(true);
    expect(after(PERMISSION_HOOK_FORGET_MS)).toBe(false);
  });
  it('lets typing through once the hook has its answer, the hook has stopped, or the session is bypassed', () => {
    expect(permissionDialogMayBeOnScreen({ gated: true, held: false, pending: 0, lastHookAt: now - 400, now })).toBe(false);
    expect(permissionDialogMayBeOnScreen({ gated: true, held: false, pending: 1, lastHookAt: now - PERMISSION_GUARD_GRACE_MS, now })).toBe(false);
    expect(permissionDialogMayBeOnScreen({ gated: false, held: true, pending: 1, lastHookAt: now, now })).toBe(false);
  });
});

describe('InteractiveSession input guard', () => {
  function makeSession() {
    const writes = [];
    const tail = new EventEmitter();
    tail.stop = () => Promise.resolve();
    const ptyHandle = { onData() {}, onExit() {}, write: (d) => writes.push(d) };
    const s = new InteractiveSession({ roomId: 'room', workdir: '/tmp', sessionId: 'session', ptyHandle, tail });
    s.alive = true;
    s.pty = ptyHandle;
    return { s, writes };
  }

  it('types nothing but Esc while the guard says a hidden dialog may be up', () => {
    const { s, writes } = makeSession();
    s.inputGuard = () => true;
    expect(s.sendText('hello')).toBe(false);
    expect(s.sendKeystroke('enter')).toBe(false);
    expect(writes).toEqual([]);
    expect(s.sendKeystroke('esc')).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it('types as before with no guard, or a guard that allows it', () => {
    const { s, writes } = makeSession();
    expect(s.sendKeystroke('enter')).toBe(true);
    s.inputGuard = () => false;
    expect(s.sendKeystroke('enter')).toBe(true);
    expect(writes).toHaveLength(2);
  });
});

describe('permissionHookActive', () => {
  it('is true only within the grace window after the hook\'s last call', () => {
    expect(permissionHookActive(undefined, 1000)).toBe(false);
    expect(permissionHookActive(0, 1000)).toBe(false);
    expect(permissionHookActive(1000, 1000)).toBe(true);
    expect(permissionHookActive(1000, 1000 + PERMISSION_HOOK_GRACE_MS - 1)).toBe(true);
    expect(permissionHookActive(1000, 1000 + PERMISSION_HOOK_GRACE_MS)).toBe(false);
    expect(permissionHookActive(2000, 1000)).toBe(false);
  });
});

describe('routeInteractivePrompt', () => {
  const now = 50_000;
  it('surfaces everything in a bypassed session, and anything that is not a permission dialog', () => {
    expect(routeInteractivePrompt({ prompt: bashDialog, gated: false, lastHookAt: now, now })).toBe('surface');
    expect(routeInteractivePrompt({ prompt: askQuestion, gated: true, lastHookAt: now, now })).toBe('surface');
    expect(routeInteractivePrompt({ prompt: planDialog, gated: true, lastHookAt: now, now })).toBe('surface');
  });

  it('hides a permission dialog the hook is handling', () => {
    expect(routeInteractivePrompt({ prompt: bashDialog, gated: true, lastHookAt: now - 500, now })).toBe('drop');
    expect(routeInteractivePrompt({ prompt: bashDialog, gated: true, lastHookAt: now - 500, now, held: true })).toBe('drop');
  });

  it('waits once for a hook that has not called yet, then surfaces', () => {
    expect(routeInteractivePrompt({ prompt: bashDialog, gated: true, lastHookAt: undefined, now })).toBe('hold');
    expect(routeInteractivePrompt({ prompt: bashDialog, gated: true, lastHookAt: undefined, now, held: true })).toBe('surface');
  });
});

describe('screenPermissionPrompt', () => {
  it('never lets the screen copy of a permission dialog approve in a gated session', () => {
    expect(screenPermissionPrompt({ ...editDialog }, true).questionComplete).toBe(false);
    expect(screenPermissionPrompt(editDialog, false)).toBe(editDialog);
    expect(screenPermissionPrompt(askQuestion, true)).toBe(askQuestion);
  });
});

describe('registry waitingFor', () => {
  it('counts only a room\'s cards whose answer the hook has not collected', () => {
    let n = 0;
    const reg = createPermissionRegistry({ setTimeout: () => 0, clearTimeout: () => {}, mintId: () => `id-${++n}` });
    const a = reg.create({ roomId: 'room-1', toolName: 'Bash' }).id;
    reg.create({ roomId: 'room-1', toolName: 'Edit' });
    reg.create({ roomId: 'room-2', toolName: 'Bash' });
    expect(reg.waitingFor('room-1')).toBe(2);
    reg.answer(a, 'deny', 'room-1');
    expect(reg.waitingFor('room-1')).toBe(2);
    expect(reg.pendingFor('room-1')).toBe(1);
    reg.read(a);
    expect(reg.waitingFor('room-1')).toBe(1);
    expect(reg.waitingFor('room-3')).toBe(0);
  });

  // Claude's dialog, with Yes highlighted, is still up between the tap on
  // Deny and the hook's next poll: an Enter then would approve the call.
  it('keeps the screen guarded after a Deny until Claude has closed the dialog', () => {
    const reg = createPermissionRegistry({ setTimeout: () => 0, clearTimeout: () => {}, mintId: () => 'card' });
    let answeredAt;
    const guarded = (now = 10_000) => permissionDialogMayBeOnScreen({ gated: true, held: false, pending: reg.waitingFor('room-1'), lastHookAt: 9_600, answeredAt, now });
    reg.create({ roomId: 'room-1', toolName: 'Bash' });
    reg.answer('card', 'deny', 'room-1');
    expect(guarded()).toBe(true);
    expect(reg.read('card').behavior).toBe('deny');
    answeredAt = 10_000;
    expect(guarded()).toBe(true);
    // The reply was lost: the next poll gets the same Deny and guards again.
    expect(reg.read('card').behavior).toBe('deny');
    answeredAt = 10_500;
    expect(guarded(11_999)).toBe(true);
    expect(guarded(12_000)).toBe(false);
  });

  it('lifts by itself when the hook dies without collecting the answer', () => {
    const reg = createPermissionRegistry({ setTimeout: () => 0, clearTimeout: () => {}, mintId: () => 'card' });
    reg.create({ roomId: 'room-1', toolName: 'Bash' });
    reg.answer('card', 'deny', 'room-1');
    const guarded = (sinceLastPoll) => permissionDialogMayBeOnScreen({
      gated: true, held: false, pending: reg.waitingFor('room-1'), lastHookAt: 10_000, now: 10_000 + sinceLastPoll,
    });
    expect(guarded(PERMISSION_GUARD_GRACE_MS - 1)).toBe(true);
    expect(reg.waitingFor('room-1')).toBe(1);
    expect(guarded(PERMISSION_GUARD_GRACE_MS)).toBe(false);
  });
});

describe('PromptDetector.forgetPrompt', () => {
  it('clears the incomplete mark and the dedupe so the next prompt is judged on its own', () => {
    const d = new PromptDetector();
    d.promptIncomplete = true;
    d.lastEmitted = 'sig';
    d.buf = 'stale';
    d.forgetPrompt();
    expect(d.promptIncomplete).toBe(false);
    expect(d.lastEmitted).toBeNull();
    expect(d.buf).toBe('');
  });
});

// Source-text assertions on index.js (it has no unit harness).
describe('index.js wiring', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const ivFrom = index.indexOf('function createInteractiveSessionForRoom(');
  const iv = index.slice(ivFrom, index.indexOf('\n}\n', ivFrom));

  it('adds the PermissionRequest hook only to a gated interactive spawn', () => {
    expect(iv).toMatch(/\.\.\.\(ivBypass \? \{\} : \{\s*PermissionRequest: \[permissionRequestEntry\(\{\s*hooksDir: path\.join\(__dirname, 'hooks'\), apiPort: API_PORT, roomId, apiHeaderFile: apiHeaderFileFor\(roomId\),\s*timeoutMs: resolvePermissionTimeoutMs\(process\.env\.PERMISSION_PROMPT_TIMEOUT_MS\),\s*\}\)\],\s*\}\),/);
    expect(iv).toContain('permissionGated: !ivBypass,');
  });

  it('routes every detector prompt through the hook rules before surfacing it', () => {
    expect(iv).toContain("iv.on('prompt', (prompt) => routeIvPrompt(prompt));");
    // A dropped copy is forgotten only once the hook's answer has closed it.
    expect(iv).toMatch(/if \(route === 'drop'\) \{[^}]*session\._permScreenHidden = true;\s*return;\s*\}/);
    expect(iv).not.toMatch(/if \(route === 'drop'\) \{[^}]*forgetPrompt/);
    // A prompt the chat is shown is never forgotten by the hook's timer.
    expect(iv).toContain('session._permScreenHidden = false;\n    surfaceIvPrompt(screenPermissionPrompt(prompt, session.permissionGated === true));');
    expect(iv).toMatch(/if \(route === 'hold'\) \{[\s\S]*?setTimeout\([\s\S]*?routeIvPrompt\(prompt, true\);[\s\S]*?PERMISSION_HOOK_RACE_MS\);/);
    expect(iv).toContain('surfaceIvPrompt(screenPermissionPrompt(prompt, session.permissionGated === true));');
    // Nothing else surfaces a detector prompt.
    expect([...iv.matchAll(/iv\.on\('prompt'/g)]).toHaveLength(1);
  });

  it('hides a half-drawn dialog the hook is handling, and drops a held prompt on exit', () => {
    expect(iv).toMatch(/iv\.on\('unclassified-prompt', update => \{\s*\/\/[^\n]*\n\s*if \(session\.permissionGated === true && permissionHookActive\(session\._permHookSeenAt, Date\.now\(\)\)\s*&& screenShowsPermissionQuestion\(update\?\.screen\)\) \{/);
    expect(iv).toMatch(/debug\('IV unclassified-prompt: permission hook active; hidden'\);\s*session\._permScreenHidden = true;\s*return;/);
    expect(iv).toMatch(/debug\('IV unclassified-prompt: surfacing best-effort'\);\s*session\._permScreenHidden = false;\s*handleUnclassifiedPrompt/);
    expect(iv).toMatch(/iv\.on\('exit', exitCode => \{\s*session\.alive = false;\s*clearTimeout\(session\._permHoldTimer\);/);
  });

  it('notes the hook\'s calls on both permission routes, for interactive sessions only', () => {
    const note = index.slice(index.indexOf('function notePermissionHook('), index.indexOf('const permissionRegistry = createPermissionRegistry('));
    expect(note).toMatch(/if \(!s\?\.iv\) return;\s*s\._permHookSeenAt = Date\.now\(\);\s*if \(answered && polled\) s\._permAnsweredAt = s\._permHookSeenAt;/);
    // Forgets the hidden copy shortly after the answer, or once the hook goes quiet.
    expect(note).toMatch(/!s\._permScreenHidden\) return;\s*s\._permScreenHidden = false;\s*s\.iv\.detector\.forgetPrompt\(\);\s*\}, answered \? PERMISSION_HOOK_FORGET_MS : PERMISSION_HOOK_GRACE_MS\);/);
    expect(index).toMatch(/const pollRoom = permissionRegistry\.roomOf\(permId\);\s*const entry = permissionRegistry\.read\(permId\);\s*notePermissionHook\(pollRoom, \{ answered: entry\?\.answered === true, polled: true \}\);/);
    const post = index.slice(index.indexOf("url.pathname === '/permission-request'"), index.indexOf("url.pathname === '/send-attachment'"));
    expect(post).toMatch(/notePermissionHook\(roomId, \{ answered: outcome\.kind === 'allow' \|\| outcome\.kind === 'deny' \}\);\s*if \(outcome\.kind === 'allow'\)/);
    expect([...post.matchAll(/notePermissionHook\(roomId, \{ answered: true \}\);/g)]).toHaveLength(3);
  });

  it('keeps keystrokes out of the screen while a hidden dialog may be up', () => {
    expect(iv).toContain('iv.inputGuard = () => permissionDialogHidden(session);\n  iv.permissionDialogs = session.permissionGated === true;');
    expect(index).toMatch(/lastHookAt: session\?\._permHookSeenAt,\s*answeredAt: session\?\._permAnsweredAt,/);
    expect(index).toMatch(/function permissionDialogHidden\(session\) \{\s*return session\?\.iv\?\.dialogJustDrawn\?\.\(\) === true \|\| permissionDialogMayBeOnScreen\(\{\s*gated: session\?\.permissionGated,\s*held: session\?\._permHeldPrompt != null,\s*pending: session\?\.roomId \? permissionRegistry\.waitingFor\(session\.roomId\) : 0,/);
    // The rescue Enter and a typed message say why instead of failing quietly.
    expect(index).toMatch(/if \(rescue === 'enter'\) \{\s*if \(permissionDialogHidden\(session\)\) \{\s*ctx\.sendReply\(permissionDialogNotice\(session\)\);/);
    expect(index).toMatch(/if \(session\.iv\.sendKeystroke\('enter', \{ submitsAnswer: true \}\) !== true\) \{\s*ctx\.sendReply\(permissionDialogNotice\(session\)\);\s*return;/);
    // An Enter held back later is reported too.
    expect(iv).toContain("iv.on('enter-withheld', () => session.sendCallback?.(MESSAGE_NOT_SUBMITTED_NOTICE));");
    expect(iv).toMatch(/iv\.on\('answer-not-taken', \(\) => \{\s*iv\.redraw\(\);\s*session\.sendCallback\?\.\(ANSWER_NOT_TAKEN_NOTICE\);/);
    // A typed message is refused before it starts or joins a turn.
    const send = index.slice(index.indexOf('function sendToSession('), index.indexOf('const beganTurn = beginOrJoinTurn(session, causes);'));
    expect(send).toMatch(/if \(session\.iv && permissionDialogHidden\(session\)\) \{\s*return reportSessionSendFailure\(session, permissionDialogNotice\(session, 'Send your message again after that\.'\), \{ preserveRunningTurn: true \}\);/);
  });
});
