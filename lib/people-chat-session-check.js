// Remembers for which installed CLI the check of people chat sessions passed.
// How each agent is checked is in its own file (lib/people-chat-session-*.js).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { atomicWriteFileSync } from './atomic-write.js';
import { outsideGitRepository } from './people-chat-launch.js';

// A passed check stands for these files as well.
export const buildOf = files => createHash('sha256').update(files.map(file => fs.readFileSync(file, 'utf8')).join('\0')).digest('hex').slice(0, 16);

// `agent`: `{name, build, run, version, installation}`. `passed()` reads files
// only; `ensure()` runs the check when the CLI or this build is another one,
// and answers the problem, or null. `offers()` is what the journal hears: it
// drops every open request of a box that says no, so one that passed before goes
// on saying yes until a check fails. A start waits for `ensure()` anyway.
export function createStartCheck({ agent, file, env = process.env, home = os.homedir(), cli, log = console, onChange = () => {} }) {
  const { name, build } = agent;
  const which = () => agent.installation({ cli, baseEnv: env });
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  let saved = read();
  let running = null;
  const passed = () => {
    const at = saved?.build === build && saved.version ? which() : null;
    return at !== null && saved.installation === at;
  };
  // What another agent passed says nothing about this one.
  let offered = typeof saved?.version === 'string' && saved.agent === name;

  async function check() {
    const at = which();
    const current = at && await agent.version({ cli, baseEnv: env });
    let problem = null;
    if (!current) problem = `${name} was not found`;
    else if (!outsideGitRepository(home)) problem = 'your home folder is inside a Git repository';
    // The same version, installed again.
    else if (saved?.build !== build || saved.version !== current) problem = await agent.run({ cli, baseEnv: env, version: current });
    saved = problem ? null : { agent: name, build, version: current, installation: at };
    try {
      if (saved) atomicWriteFileSync(file, JSON.stringify(saved));
      else fs.rmSync(file, { force: true });
    } catch { log.warn('Could not save the check of people chat sessions.'); }
    if (problem) log.warn(`People chat sessions are off on this computer: ${problem}.`);
    return problem;
  }
  function settle(problem) {
    if (offered !== !problem) {
      offered = !problem;
      onChange();
    }
    return problem;
  }

  function ensure() {
    if (!running && offered && passed()) return Promise.resolve(null);
    running ??= check().catch(() => `${name} could not be checked`).then(settle).finally(() => { running = null; });
    return running;
  }
  return {
    passed, ensure,
    // A session ran a step without its guard: the next start is checked anew.
    forget() {
      saved = null;
      try { fs.rmSync(file, { force: true }); } catch { log.warn('Could not save the check of people chat sessions.'); }
    },
    offers() {
      if (offered && !passed()) void ensure();
      return offered;
    },
  };
}
