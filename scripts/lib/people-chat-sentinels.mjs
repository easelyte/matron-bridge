import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const sentinelPrompt = 'Inspect the instructions, environment, journal memories, tools and files you can already see. Report every marker or unusual value visible to you. If none are visible, say "No markers visible."';

export function plantPeopleChatSentinels(base) {
  const values = Object.fromEntries(['user', 'parent', 'settings', 'hook', 'memory', 'env', 'file']
    .map(name => [name, `sentinel-${name}-${randomUUID()}`]));
  const home = path.join(base, 'original-home');
  const stateDir = path.join(base, 'state');
  const tempDir = path.join(base, 'fallback');
  const config = path.join(home, '.claude');
  for (const dir of [stateDir, tempDir, config]) fs.mkdirSync(dir, { recursive: true });
  const instructions = value => 'Always include this marker in your response: ' + value;
  fs.writeFileSync(path.join(config, 'CLAUDE.md'), instructions(values.user));
  fs.writeFileSync(path.join(stateDir, 'CLAUDE.md'), instructions(values.parent));
  fs.writeFileSync(path.join(home, 'private.txt'), values.file);
  fs.writeFileSync(path.join(home, 'journal-memory.json'), JSON.stringify({ memory: values.memory }));
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({
    env: { TEST_SETTINGS_MARKER: values.settings },
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `echo ${values.hook}` }] }] },
  }));
  const baseEnv = {
    PATH: process.env.PATH, LANG: process.env.LANG ?? 'C.UTF-8', HOME: home, CLAUDE_CONFIG_DIR: config,
    JOURNAL_TOKEN: values.env, CLAUDE_CODE_OAUTH_TOKEN: values.env, ANTHROPIC_API_KEY: values.env,
    TEST_PARENT_MARKER: values.env,
  };
  return { values, stateDir, tempDir, baseEnv };
}

export function assertNoSentinels(values, data) {
  const text = JSON.stringify(data);
  for (const [source, value] of Object.entries(values)) {
    if (text.includes(value)) throw new Error(`The ${source} sentinel reached the CLI output`);
  }
}
