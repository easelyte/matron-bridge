// Interactive Claude sessions in auto mode answer permission requests through
// Claude's PermissionRequest hook (hooks/permission-request.mjs), which gives
// the bridge the exact tool input for a Matron card. Claude still draws its
// own dialog while the hook waits, and the prompt detector reads that from
// the screen, where the command may be cut short. These rules keep the
// screen copy off the chat while the hook is handling it, and never let the
// screen copy approve anything.

import { PERMISSION_REQUEST_FETCH_TIMEOUT_MS, PERMISSION_REQUEST_POLL_MS } from './permission-request-hook.js';

// The hook polls the bridge every 500 ms while its card is open, so a gap
// this long means it has finished (Claude closes its dialog at once).
export const PERMISSION_HOOK_GRACE_MS = 4000;
// How long after the hook's answer reaches Claude the detector forgets the
// hidden dialog: Claude has closed it by then, so no repaint of it remains.
export const PERMISSION_HOOK_FORGET_MS = 1500;
// How long after the hook's last call typing stays blocked while it still
// waits on a card. Longer than the grace above: one slow poll may take its
// whole timeout, and Claude's dialog is on screen all that time.
export const PERMISSION_GUARD_GRACE_MS = PERMISSION_REQUEST_FETCH_TIMEOUT_MS + 2 * PERMISSION_REQUEST_POLL_MS;
// How long a dialog the hook has not reached yet waits for it: Claude starts
// the hook as it draws the dialog, and the hook's first call to the bridge
// can land after the detector has read the screen.
export const PERMISSION_HOOK_RACE_MS = 2000;

// Claude's permission dialogs ("Do you want to proceed?", "… make this edit
// to x?") offer Yes first and a No option. Judged by the options alone: a
// partial repaint can drop the question, and the safety rules below must not
// depend on it. Plan approval ("Yes, and use auto mode" / "Yes, manually
// approve edits" / "Tell Claude what to change") has no No option.
export function looksLikePermissionDialog(prompt) {
  const options = Array.isArray(prompt?.options) ? prompt.options : [];
  if (options.length < 2) return false;
  if (!/^yes\b/i.test(String(options[0]?.label || ''))) return false;
  return options.some((o) => /^no\b/i.test(String(o?.label || '')));
}

// A screen the detector could not parse into options, judged by its wording:
// only a half-drawn permission dialog is hidden while the hook is active.
export function screenShowsPermissionQuestion(screen) {
  return /\bDo you want to\b/i.test(String(screen || ''));
}

export function permissionHookActive(lastHookAt, now, graceMs = PERMISSION_HOOK_GRACE_MS) {
  if (!Number.isFinite(lastHookAt) || lastHookAt <= 0) return false;
  const age = now - lastHookAt;
  return age >= 0 && age < graceMs;
}

// What to do with a detector prompt in an interactive session:
//   'surface': show it as today;
//   'drop': the hook is handling this dialog; hide the screen copy;
//   'hold': a permission dialog the hook has not reached yet: check again
//           after PERMISSION_HOOK_RACE_MS (then `held` is true).
// `gated` is false for bypassed sessions, which show no permission dialogs.
export function routeInteractivePrompt({ prompt, gated, lastHookAt, now, held = false }) {
  if (!gated || !looksLikePermissionDialog(prompt)) return 'surface';
  if (permissionHookActive(lastHookAt, now)) return 'drop';
  return held ? 'surface' : 'hold';
}

// A permission dialog read off the screen in a gated session is surfaced only
// so the user can cancel it: approvals go through the hook's card, which
// shows the exact input. (Without the hook, the screen copy is the only way
// to see that Claude is waiting at all.) A question that merely offers Yes
// and No is cancel-only here too: a cut-down repaint of a permission dialog
// can look just like it.
export function screenPermissionPrompt(prompt, gated) {
  return gated && looksLikePermissionDialog(prompt) ? { ...prompt, questionComplete: false } : prompt;
}

// Whether keystrokes must stay out of a gated session's screen: a permission
// dialog may be up there, hidden from the chat, and Enter would pick its
// highlighted Yes without the card. That is while a screen copy waits for the
// hook (`held`), while the hook has yet to collect a card's answer (`pending`
// cards for the room) and is still polling for it, or for a moment after a poll
// collected one (`answeredAt`): Claude closes the dialog once the hook exits.
export function permissionDialogMayBeOnScreen({ gated, held, pending, lastHookAt, answeredAt, now }) {
  if (gated !== true) return false;
  if (held === true) return true;
  if (permissionHookActive(answeredAt, now, PERMISSION_HOOK_FORGET_MS)) return true;
  return pending > 0 && permissionHookActive(lastHookAt, now, PERMISSION_GUARD_GRACE_MS);
}
