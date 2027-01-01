// The files that hold up the guard of a people chat (lib/people-chat-guard.js):
// the bridge with its hooks, the services its person switched on or off for
// this computer (lib/integration-settings.js), and the agents' settings. A step of the agent
// there may read them and not change them, as far as its paths and its command
// show it. What they don't show is found when a step runs without the guard
// (`createStepWatch`).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE = fileURLToPath(new URL('..', import.meta.url));
const SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.claude.json', '.codex/config.toml', '.codex/hooks.json', '.matron-bridge-integration-settings.json'];
const READERS = /^(?:cat|cd|ls|head|tail|less|grep|rg|wc|stat|file|diff|tree|echo|printf|pwd|jq|du|cut|realpath|readlink|basename|dirname|true)$/;
export const PROTECTED = 'This would change the bridge or the agents\' settings, which hold the check of every step here. You can read them. Your user can change them in another chat.';

// Where a path really leads; of a new file, its folder.
function real(file) {
  try { return fs.realpathSync(file); } catch { /* it isn't there yet */ }
  try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { return file; }
}
const inside = (folder, file) => file === folder || file.startsWith(folder + path.sep);

function onlyReads(command) {
  const plain = command.replace(/\bsed\s+-n\s+(['"]?)[\d,$p; ]+\1(?=\s)/g, 'cat')
    .replace(/'[^']*'|"[^"$`]*"/g, '_').replace(/\d?>{1,2}\s*(?:\/dev\/null|&\d)/g, ' ');
  return !plain.includes('>') && plain.split(/[;|&\n`(){}]+/).every(part => !part.trim() || READERS.test(part.trim().split(/\s+/)[0].replace(/^\$$/, 'true')));
}

export function changesProtected({ cwd, paths = [], writes = false, command }, { home, bridge = BRIDGE }) {
  const folder = path.resolve(bridge);
  const places = [...new Set([folder, real(folder), ...SETTINGS.flatMap(name => [path.join(home, name), real(path.join(home, name))])])];
  const full = (file, base) => path.resolve(base, file.replace(/^~(?=\/|$)|^\$HOME\b|^\$\{HOME\}/, home));
  const hit = (file) => {
    const wildcard = file.search(/[*?[{]/);
    // A pattern counts when it can reach there.
    if (wildcard >= 0) return places.some(place => inside(folder, file.slice(0, wildcard)) || (place.startsWith(file.slice(0, wildcard)) && path.dirname(file.slice(0, wildcard) + 'x') !== home));
    return places.some(place => inside(place, file) || inside(place, real(file)));
  };
  const at = cwd ?? home;
  if (writes && paths.some(file => hit(full(file, at)))) return true;
  if (!command || onlyReads(command)) return false;
  const words = command.replace(/["'\\]/g, '').split(/[\s`;|&<>()=,]+/).filter(Boolean);
  // A path may be meant from a folder the command goes to first.
  const moved = words.flatMap((word, index) => (['cd', 'pushd', '-C'].includes(words[index - 1]) ? [full(word, at)] : []));
  return hit(at) || words.some(word => hit(full(word, at)) || moved.some(base => hit(full(word, base))));
}

// ---- steps that ran without the guard -------------------------------------------

// The guard's hook names every call it asks about, before it runs; what the
// agent then shows as run has to be one of them. An emptied or replaced hook
// lets a call through without a word.
export function createStepWatch(onUnchecked) {
  const asked = new Set();
  let over = false;
  return {
    asked(id) { if (typeof id === 'string') asked.add(id); },
    // False when the session is stopped because of it.
    ran(ids) {
      if (!over && ids.some(id => !asked.has(id))) { over = true; onUnchecked(); }
      return !over;
    },
  };
}
