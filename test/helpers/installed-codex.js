import { spawnSync } from 'node:child_process';
import { codexVersionOf, versionAtLeast } from '../../lib/codex-foreign-gate.js';
import { CODEX_PEOPLE_CHAT_MIN_VERSION, codexPeopleChatCli } from '../../lib/people-chat-codex.js';

// The installed Codex (or MATRON_CODEX_REAL_BIN), when it is new enough for
// people chat sessions.
export function installedCodex() {
  const cli = codexPeopleChatCli();
  const [, version] = /^codex-cli (\S+)/.exec(cli ? spawnSync(cli, ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/' } }).stdout ?? '' : '') ?? [];
  return version && versionAtLeast(codexVersionOf({ userAgent: `x/${version}` }), CODEX_PEOPLE_CHAT_MIN_VERSION) ? cli : null;
}
