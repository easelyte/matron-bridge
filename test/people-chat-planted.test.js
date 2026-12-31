import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { plantedFile, plantedWords } from '../lib/people-chat-planted.js';

let top; let home; let folder;
beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-planted-')));
  home = path.join(top, 'users', 'sam');
  folder = path.join(home, '.matron-people-chats', 'pr_1');
  fs.mkdirSync(folder, { recursive: true });
});
afterEach(() => fs.rmSync(top, { recursive: true, force: true }));
const put = (file, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const found = () => plantedFile(folder, { home });

it('starts in a folder with ordinary files', () => {
  for (const name of ['plan.pdf', '.env', 'files/CLAUDE.md', 'repo/.claude/settings.json', 'repo/AGENTS.md', 'skills/x/SKILL.md', '.ended']) put(path.join(folder, name));
  fs.mkdirSync(path.join(folder, '.claude/skills'), { recursive: true });
  expect(found()).toBe(null);
});

it.each(['CLAUDE.md', 'claude.MD', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'MATRON.md', '.mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.claude/CLAUDE.md', '.claude/commands/a.md', '.claude/agents/a.md', '.claude/rules/a.md',
  '.claude/skills/a/SKILL.md', '.claude/hooks/a.sh', '.claude/plugins/a/b.json', '.claude/output-styles/a.md', '.claude-plugin/plugin.json', '.codex/config.toml', '.codex/hooks.json', '.codex/skills/a/SKILL.md', '.agents/skills/a/SKILL.md'])('finds %s in the chat\'s folder and in every folder above it but the home folder', name => {
  // The owner's own.
  put(path.join(home, name));
  expect(found()).toBe(null);
  for (const dir of [folder, path.dirname(folder), path.dirname(home), top]) {
    const file = put(path.join(dir, name));
    expect(found()).toBe(file);
    fs.rmSync(path.join(dir, name.split('/')[0]), { recursive: true });
  }
});

it('takes a link for what it could lead to', () => {
  fs.symlinkSync('/nowhere', path.join(folder, 'CLAUDE.md'));
  expect(found()).toBe(path.join(folder, 'CLAUDE.md'));
  fs.rmSync(path.join(folder, 'CLAUDE.md'));
  fs.symlinkSync(home, path.join(folder, '.claude'));
  expect(found()).toBe(path.join(folder, '.claude'));
});

it('finds a repository in the folder that runs something', () => {
  const git = (...args) => execFileSync('git', args, { cwd: folder, env: { PATH: process.env.PATH, HOME: home }, stdio: 'ignore' });
  git('init');
  git('config', 'user.name', 'Sam');
  expect(found()).toBe(null);
  git('config', 'core.fsmonitor', 'touch x');
  expect(found()).toBe(path.join(folder, '.git/config'));
  git('config', '--unset', 'core.fsmonitor');
  // On the line of its section, as Git takes it too.
  const config = path.join(folder, '.git', 'config');
  const plain = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, `${plain}[core] fsmonitor = touch x\n`);
  expect(found()).toBe(config);
  fs.writeFileSync(config, plain);
  put(path.join(folder, '.git/hooks/pre-commit'));
  expect(found()).toBe(path.join(folder, '.git/hooks/pre-commit'));
  fs.rmSync(path.join(folder, '.git'), { recursive: true });
  put(path.join(folder, '.git'), 'gitdir: /elsewhere');
  expect(found()).toBe(path.join(folder, '.git'));
});

it.skipIf(process.getuid?.() === undefined)('counts a file in the home folder as the owner\'s only when nobody else could write it', () => {
  const file = put(path.join(home, 'CLAUDE.md'));
  expect(plantedFile(folder, { home, uid: process.getuid() })).toBe(null);
  fs.chmodSync(file, 0o666);
  expect(found()).toBe(file);
  fs.chmodSync(file, 0o600);
  expect(plantedFile(folder, { home, uid: 12345 })).toBe(process.getuid() === 0 ? null : file);
});

it('says which file it is, and doesn\'t start where it can\'t look', () => {
  expect(plantedWords(folder, { home })).toBe(null);
  put(path.join(folder, 'CLAUDE.md'));
  expect(plantedWords(folder, { home })).toBe('Your agent for this chat didn\'t start: the file ~/.matron-people-chats/pr_1/CLAUDE.md would give it instructions or run something. Delete it if you didn\'t put it there, or move it away, then write again.');
  expect(plantedWords(path.join(home, 'gone'), { home })).toContain('could not be checked');
});
