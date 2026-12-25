import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import pty from 'node-pty';
import { ensureWorkspaceTrusted } from './pre-trust.js';
import { bracketedPaste, keystroke, SUBMIT_DELAY_MS } from './pty-input.js';
import { TranscriptTail } from './transcript-tail.js';
import { PromptDetector } from './prompt-detector.js';
import { transcriptPathFor } from './transcript-dir.js';
import { killProcessTree } from './process-kill.js';
import { ensureSpawnHelperExecutable, resolveNodePtyDir, describeSpawnHelperResult } from './pty-spawn-helper.js';

// Re-exported so existing importers (and tests) can keep pulling it from here.
export { transcriptPathFor };

// How much recent raw PTY output to retain for preamble extraction. The
// spinner/redraw animation emits a lot of escape bytes, so the prose above a
// menu can sit well beyond the detector's 16KB classification buffer; 256KB
// comfortably covers a normal explanation + the animation between it and the
// menu.
const RECENT_OUTPUT_LIMIT = 262144;

export class InteractiveSession extends EventEmitter {
  constructor({ roomId, workdir, sessionId, ptyHandle, tail }) {
    super();
    this.roomId = roomId;
    this.workdir = workdir;
    this.sessionId = sessionId;
    this.pty = ptyHandle;
    this.tail = tail;
    this.alive = true;

    // Recent raw PTY output, kept larger than the detector's classification
    // buffer so the prose claude renders above an AskUserQuestion menu (pushed
    // up by spinner animation) is still present when we extract the preamble.
    this._recent = '';

    this.detector = new PromptDetector();
    this.detector.on('prompt', p => this.emit('prompt', p));
    this.detector.on('screen-update', s => this.emit('screen-update', s));
    this.detector.on('unclassified-prompt', u => this.emit('unclassified-prompt', u));
    // TEMP DEBUG: dump raw PTY bytes for diagnosing prompt-detector misses.
    // Enable with MATRON_DUMP_PTY=1; writes to a fresh mkdtemp dir under the
    // OS temp dir, e.g. /tmp/iv-pty-XXXXXX/<roomId>.log (the private dir
    // avoids predictable-name clobbering in the shared /tmp).
    if (process.env.MATRON_DUMP_PTY === '1') {
      try {
        const safeRoom = String(roomId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50);
        const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-pty-'));
        this._dumpPath = path.join(dumpDir, `${safeRoom}.log`);
        fs.writeFileSync(this._dumpPath, `--- iv session ${sessionId} ---\n`);
        console.log(`[iv] PTY dump: ${this._dumpPath}`);
      } catch (_) { /* ignore */ }
    }
    this.pty.onData(data => {
      this.detector.feed(data);
      this._recent += data;
      if (this._recent.length > RECENT_OUTPUT_LIMIT) {
        this._recent = this._recent.slice(-RECENT_OUTPUT_LIMIT);
      }
      if (this._dumpPath) {
        try { fs.appendFileSync(this._dumpPath, data); } catch (_) { /* ignore */ }
      }
      this.emit('pty-data', data);
    });
    this.pty.onExit(({ exitCode }) => {
      this.alive = false;
      // Give the tail one more tick to drain anything written just before
      // process exit, then stop it and emit.
      setTimeout(() => {
        this.tail.stop().finally(() => this.emit('exit', exitCode));
      }, 150);
    });
    this.tail.on('event', e => this.emit('event', e));
    this.tail.on('parseError', e => this.emit('parseError', e));
  }

  // Type a user message into the prompt. Uses bracketed paste then a delayed
  // Enter — sending \r immediately after the paste close sequence is silently
  // dropped by claude's TUI (see Phase 0.4 finding in
  // docs/superpowers/plans/2026-05-14-interactive-mode-migration.md).
  // `inputGuard`, when set, returns true while nothing may be typed into the
  // screen: a permission dialog may be up there, hidden from the chat while
  // Claude's PermissionRequest hook asks the user, and Enter would pick its
  // highlighted Yes (lib/permission-hook-cover.js). Esc stays allowed: it
  // only cancels.
  inputBlocked() {
    return typeof this.inputGuard === 'function' && this.inputGuard() === true;
  }

  sendText(text) {
    if (!this.alive || this.inputBlocked()) return false;
    this.pty.write(bracketedPaste(text));
    // Cancel any prior pending Enter so back-to-back sendText calls
    // (e.g. queue flushes that don't consolidate) don't fire two Enters
    // and submit garbled or empty input on top of the latest paste.
    if (this._enterTimer) clearTimeout(this._enterTimer);
    this._enterTimer = setTimeout(() => {
      this._enterTimer = null;
      if (this.alive && !this.inputBlocked()) this.pty.write(keystroke('enter'));
    }, SUBMIT_DELAY_MS);
    return true;
  }

  sendKeystroke(name) {
    if (!this.alive) return false;
    if (name !== 'esc' && this.inputBlocked()) return false;
    this.pty.write(keystroke(name));
    return true;
  }

  // Recent raw PTY output (up to RECENT_OUTPUT_LIMIT), for preamble extraction.
  recentOutput() {
    return this._recent;
  }

  // Send a response to a previously-detected interactive prompt. `kind` is
  // the prompt kind from the detector (yes-no, numbered, lettered, arrow-
  // menu); `key` is the option key (or index for arrow menus).
  //
  // resetDetector (default true) clears the detector's dedup so the SAME prompt
  // can fire again later. Pass false when answering a best-effort
  // `unclassified-prompt`: resetting would clear lastUnclassifiedSig and let the
  // still-visible screen immediately re-emit, duplicating the warning right
  // after a valid answer.
  respondToPrompt({ kind, key }, { resetDetector = true } = {}) {
    if (!this.alive || this.inputBlocked()) return false;
    if (kind === 'yes-no' || kind === 'numbered' || kind === 'lettered') {
      // Multi-digit numbered keys ("10", "11", …) would crash `keystroke`
      // (single-char or named keys only). Send each digit individually so
      // menus with 10+ options work.
      for (const ch of String(key)) this.pty.write(keystroke(ch));
      setTimeout(() => {
        if (this.alive && !this.inputBlocked()) this.pty.write(keystroke('enter'));
      }, 50);
      if (resetDetector) this.detector.reset();
      return true;
    }
    if (kind === 'arrow-menu') {
      const idx = parseInt(key, 10);
      if (!Number.isFinite(idx) || idx < 0) return false;
      // Naive: assume cursor starts at the topmost option. The detector
      // marks options[0] as `selected` so callers should match that. We send
      // `idx` down-arrow keystrokes, then Enter.
      for (let i = 0; i < idx; i++) this.pty.write(keystroke('down'));
      setTimeout(() => {
        if (this.alive && !this.inputBlocked()) this.pty.write(keystroke('enter'));
      }, 50);
      if (resetDetector) this.detector.reset();
      return true;
    }
    return false;
  }

  kill(signal = 'SIGTERM') {
    if (!this.alive) return;
    // Windows: taskkill /T the ConPTY's process tree first (lib/process-kill.js
    // explains the ordering), then pty.kill() releases the handles. POSIX:
    // pty.kill(signal) exactly as before.
    void killProcessTree(this.pty.pid, signal, { kill: (sig) => this.pty.kill(sig) });
  }

  // Force-read any transcript content appended since the last poll. Used by
  // the Stop-hook turn-end handler to close the race between the hook firing
  // and the next scheduled tail poll (the assistant event is guaranteed to
  // have been written before the Stop hook ran, but the tail may not have
  // ticked yet).
  drainTranscript() {
    // Stop-hook callers do not consume asynchronous drain completion. A zero
    // window performs the strict synchronous tick without arming per-turn
    // interval/timeout pairs; drain itself remains non-rejecting.
    this.tail.drain({ windowMs: 0 });
  }

}

// node-pty's macOS spawn-helper can be installed without its execute bit
// (lib/pty-spawn-helper.js). The postinstall script repairs it; this repeats
// the check once per process for checkouts installed some other way. A check
// that finds nothing to fix is a few stat() calls.
let spawnHelperChecked = false;
function repairSpawnHelperOnce() {
  if (spawnHelperChecked) return;
  spawnHelperChecked = true;
  try {
    const result = ensureSpawnHelperExecutable({ ptyDir: resolveNodePtyDir() });
    for (const line of describeSpawnHelperResult(result)) console.warn(`[interactive] ${line}`);
  } catch (error) {
    console.warn(`[interactive] node-pty spawn-helper check failed: ${error?.message || error}`);
  }
}

// Seam for tests: the pty spawn a failed-spawn test replaces.
let spawnPty = (...args) => pty.spawn(...args);
export function setPtySpawnForTests(fn) {
  spawnPty = fn || ((...args) => pty.spawn(...args));
}

export function createInteractiveSession({
  roomId,
  workdir,
  sessionId,
  claudeBin = 'claude',
  claudeArgs = [],
  env = process.env,
  transcriptPath,
  cols = 120,
  rows = 40,
  claudeJsonPath,
}) {
  ensureWorkspaceTrusted(workdir, claudeJsonPath);
  const txPath = transcriptPath || transcriptPathFor(workdir, sessionId);

  repairSpawnHelperOnce();

  const tail = new TranscriptTail(txPath);
  tail.start(); // begin polling before spawn so first events aren't missed

  let ptyHandle;
  try {
    ptyHandle = spawnPty(claudeBin, claudeArgs, {
      name: 'xterm-256color',
      cwd: workdir,
      env: Object.fromEntries(Object.entries(env).filter(([_, v]) => v !== undefined)),
      cols,
      rows,
    });
  } catch (error) {
    // No session will own the tail: stop it, or it polls a transcript forever.
    void tail.stop();
    throw error;
  }

  return new InteractiveSession({ roomId, workdir, sessionId, ptyHandle, tail });
}
