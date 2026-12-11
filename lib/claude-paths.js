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
// `claude` (sessions, `/usage`, `auth status`), so that is what is checked:
// an executable regular file named `claude` in a PATH directory (with the
// PATHEXT suffixes on Windows). Cheap: a few stat calls, no process spawned.
// Gates the Claude usage-limit reads on a Codex-only box, where every read
// could only fail with `spawn claude ENOENT`.
export function detectClaudeBinary({ env = process.env, platform = process.platform, exists = isExecutableFile } = {}) {
  const win = platform === 'win32';
  const exts = win
    ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)]
    : [''];
  const dirs = String(env.PATH || '').split(win ? ';' : path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      if (exists(path.join(dir, `claude${ext}`))) return true;
    }
  }
  return false;
}

// Resolved on first use and kept for the process: PATH does not change under
// a running bridge, and a box that installs Claude later picks it up on the
// next start. `detect` is injectable for tests.
export function createClaudeAvailability({ detect = detectClaudeBinary } = {}) {
  let value;
  return () => {
    if (value === undefined) value = Boolean(detect());
    return value;
  };
}
