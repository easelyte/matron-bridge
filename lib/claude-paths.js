import fs from 'node:fs';
import path from 'node:path';

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

// Is there a `claude` CLI on this box's PATH? The bridge spawns a bare
// `claude` (sessions, `/usage`, `auth status`) without a shell, so that is
// what is checked: an executable regular file named `claude` in a PATH
// directory. On Windows a no-shell spawn resolves `.com` and `.exe` (not the
// PATHEXT shims such as `.cmd`), and strips quotes around PATH directories.
// A relative or empty PATH entry, or an empty or unset PATH, is resolved by
// the child against its own working directory (or a built-in default), which
// is not known here, so it counts as "might be there" and the answer is true. Cheap: a few stat calls, no process spawned.
// Gates the Claude usage-limit reads on a Codex-only box, where every read
// could only fail with `spawn claude ENOENT`.
export function detectClaudeBinary({ env = process.env, platform = process.platform, exists = isExecutableFile } = {}) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const exts = win ? ['.com', '.exe'] : [''];
  const raw = String(env.PATH || '');
  if (!raw) return true;
  let unknown = false;
  for (let dir of raw.split(win ? ';' : ':')) {
    if (win) dir = dir.replace(/^"(.*)"$/, '$1');
    if (!dir || !p.isAbsolute(dir)) { unknown = true; continue; }
    for (const ext of exts) {
      if (exists(p.join(dir, `claude${ext}`))) return true;
    }
  }
  return unknown;
}

// A found `claude` is kept for the process. A miss is checked again on the
// next call (a few stat calls), so a box that installs Claude while the
// bridge runs starts its usage reads without a restart. `detect` is
// injectable for tests.
export function createClaudeAvailability({ detect = detectClaudeBinary } = {}) {
  let found = false;
  return () => {
    if (!found) found = Boolean(detect());
    return found;
  };
}
