// How to start a command on Windows without a shell where one is not needed.
//
// child_process.spawn without a shell cannot run `npx` (really npx.cmd) or any
// other .cmd/.bat: it fails with ENOENT or EINVAL. This resolves a bare command
// through PATH and PATHEXT, and runs a .cmd/.bat through cmd.exe with its
// arguments quoted. On any other platform the command is passed through as it
// is. /v:off keeps delayed expansion off even if the machine enables it by
// default, so a ! in an argument is not expanded.
import fs from 'node:fs';
import path from 'node:path';

const SCRIPT_EXT = /\.(cmd|bat)$/i;
// Characters cmd.exe would treat as syntax even inside quotes, or that cannot
// be quoted at all. An argument with one is refused rather than guessed at.
const UNQUOTABLE = /["%\r\n]/;

function envValue(env, name) {
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

export function resolveWindowsCommand(command, { env = process.env, exists = (p) => fs.existsSync(p) && fs.statSync(p).isFile() } = {}) {
  const exts = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasDir = /[\\/]/.test(command);
  const dirs = hasDir ? [''] : (envValue(env, 'PATH') || '').split(';').filter(Boolean);
  const names = path.win32.extname(command) ? [command, ...exts.map(e => command + e)] : exts.map(e => command + e);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? path.win32.join(dir, name) : name;
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function needsQuotes(arg) {
  return /[\s&|<>^()]/.test(arg) || arg === '';
}

function quote(arg) {
  return needsQuotes(arg) ? `"${arg}"` : arg;
}

export function windowsSpawnPlan(command, args = [], {
  env = process.env, platform = process.platform, exists, comspec = envValue(env, 'ComSpec') || 'cmd.exe',
} = {}) {
  if (platform !== 'win32') return { file: command, args, options: {} };
  const resolved = resolveWindowsCommand(command, { env, ...(exists ? { exists } : {}) }) || command;
  if (!SCRIPT_EXT.test(resolved)) return { file: resolved, args, options: {} };
  for (const a of [resolved, ...args]) {
    if (UNQUOTABLE.test(a)) return { error: `cannot start ${command} through cmd.exe: an argument contains a quote, percent sign or line break` };
    // A quoted argument ending in a backslash is read differently by a script
    // that forwards %* to a program (the backslash escapes the closing quote)
    // and by one that reads %~1 (it does not). Neither can be told from here.
    if (needsQuotes(a) && a.endsWith('\\')) return { error: `cannot start ${command} through cmd.exe: an argument that needs quoting ends in a backslash` };
  }
  return {
    file: comspec,
    args: ['/d', '/v:off', '/s', '/c', `"${[resolved, ...args].map(quote).join(' ')}"`],
    options: { windowsVerbatimArguments: true },
  };
}
