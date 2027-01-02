import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { liveLogDir } from '../lib/live-log-dir.js';
import { afterEach, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../', import.meta.url));
const loopback = 'localhost';
const roots = [];
const reservations = [];
afterEach(async () => {
  for (const server of reservations.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
  roots.push(root);
  const checkout = path.join(root, 'bridge');
  const home = path.join(root, 'home');
  fs.mkdirSync(checkout);
  fs.mkdirSync(home);
  for (const name of ['index.js', 'package.json', 'mcp-config.json', 'lib', 'bin', 'hooks', 'scripts', 'coordinator',
    'BRIDGE_CLAUDE.md', 'BRIDGE_CODEX.md', 'BRIDGE_COORDINATOR.md', 'BRIDGE_NOTICES.md']) {
    fs.cpSync(path.join(repo, name), path.join(checkout, name), { recursive: true });
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(checkout, 'node_modules'), 'junction');
  // Prevent a broken early-exit rule from writing, sweeping live logs or starting timers/listeners.
  const guard = path.join(root, 'guard.mjs');
  fs.writeFileSync(guard, `import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const refuse = () => { console.error('startup side effect'); throw new Error('startup side effect'); };
const readFile = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (process.env.MATRON_BRIDGE_PREFLIGHT === 'module' && String(file).endsWith('.env')) return refuse();
  return readFile(file, ...args);
};
const readDir = fs.readdirSync;
fs.readdirSync = (dir, ...args) => {
  if (dir === ${JSON.stringify(liveLogDir())}) return refuse();
  return readDir(dir, ...args);
};
for (const name of ['writeFileSync', 'mkdirSync', 'unlinkSync', 'rmSync', 'renameSync', 'chmodSync']) fs[name] = refuse;
net.Server.prototype.listen = refuse;
globalThis.setInterval = refuse;
syncBuiltinESMExports();
`);
  // The API port the child is told to use stays bound here for the fixture's
  // life. A port that was reserved and then released can be handed to any
  // other test file running in parallel, so "still free afterwards" says
  // nothing about the child. Held, the port cannot be bound by the child or by
  // anything it starts, and the guard above already fails the run if the
  // child calls listen() at all.
  const portServer = net.createServer();
  portServer.listen(0, loopback);
  await once(portServer, 'listening');
  reservations.push(portServer);
  const port = portServer.address().port;
  return {
    checkout, home,
    async run(mode, { env = {}, file, missing = false } = {}) {
      const childHome = fs.mkdtempSync(path.join(root, 'home-'));
      const envFile = path.join(checkout, '.env');
      if (missing) fs.rmSync(envFile, { recursive: true, force: true });
      else if (file !== undefined) fs.writeFileSync(envFile, file);
      const journal = new WebSocketServer({ host: loopback, port: 0 });
      await once(journal, 'listening');
      let connections = 0;
      journal.on('connection', socket => { connections++; socket.close(); });
      const childEnv = { HOME: childHome, USERPROFILE: childHome, TMPDIR: root, PATH: path.dirname(process.execPath), ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
        MATRON_BRIDGE_PREFLIGHT: mode, MATRON_BRIDGE_API_PORT: String(port) };
      if (mode !== 'module') {
        childEnv.JOURNAL_WS_URL = `ws://${loopback}:${journal.address().port}/ws`;
        childEnv.JOURNAL_TOKEN = 'fixture-only';
      }
      Object.assign(childEnv, env);
      try {
        const result = await new Promise(resolve => execFile(process.execPath,
          ['--import', pathToFileURL(guard).href, 'index.js'], { cwd: checkout, env: childEnv, timeout: 15000 },
          (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr })));
        expect(result.output).not.toContain('startup side effect');
        expect(connections).toBe(0);
        expect(fs.readdirSync(childHome)).toEqual([]);
        expect(fs.readdirSync(checkout).some(name => name.startsWith('.mcp-config-generated'))).toBe(false);
        return result;
      } finally {
        for (const socket of journal.clients) socket.terminate();
        await new Promise(resolve => journal.close(resolve));
      }
    },
  };
}

it('loads both modes without startup effects and ignores dotenv in module mode', async () => {
  const f = await fixture();
  const gate = await f.run('gate', { file: '# comment\n\nexport FIXTURE=value\n_NAME=ok\n' });
  expect(gate.code, gate.output).toBe(0);
  expect(gate.output).toContain('[preflight] ok');
  expect((await f.run('module', { missing: true })).code).toBe(0);
  expect((await f.run('module', { file: 'SUMMARY_PROVIDERS=invalid\nbad line\n' })).code).toBe(0);
}, 90000);

it('warns about dotenv lines startup skips, naming the line only, and never refuses them', async () => {
  const f = await fixture();
  for (const file of ['bad line', 'KEY', '=value', 'KEY=value\nbad line', 'KEY="open\nnever closed\nbad line']) {
    const result = await f.run('gate', { file });
    expect(result.code, `${file}: ${result.output}`).toBe(0);
    expect(result.output).toMatch(/\[preflight\] warning: \.env line \d+ is not a valid assignment/);
    expect(result.output).not.toContain('never closed');
  }
  // Every form dotenv loads passes without a warning: leading spaces, spaces
  // around '=', export with extra spaces, and quoted multiline values.
  for (const file of [' KEY=value', 'KEY = value', 'export  KEY=value', 'KEY="first\nsecond"', "KEY='a\nb = c\nd'", 'A=1 # note\r\nB=2']) {
    const result = await f.run('gate', { file });
    expect(result.code, `${file}: ${result.output}`).toBe(0);
    expect(result.output).not.toContain('warning');
  }
  const corrected = await f.run('gate', { file: 'KEY=value\n' });
  expect(corrected.code).toBe(0);
  expect(corrected.output).toContain('[preflight] ok');
  // Startup carries on without a readable .env, so the gate does too.
  expect((await f.run('gate', { missing: true })).code).toBe(0);
  fs.mkdirSync(path.join(f.checkout, '.env'));
  expect((await f.run('gate')).code).toBe(0);
}, 90000);

it('refuses an import exception in both modes', async () => {
  const f = await fixture();
  fs.appendFileSync(path.join(f.checkout, 'lib/transcribe.js'), "\nthrow new Error('fixture import failed');\n");
  for (const mode of ['gate', 'module']) {
    const result = await f.run(mode, { file: 'KEY=value' });
    expect(result.code).toBe(1);
    expect(result.output).toContain('fixture import failed');
  }
}, 90000);

it('rejects invalid API ports from dotenv and accepts corrected ports', async () => {
  const f = await fixture();
  for (const port of ['65536', '-1', 'invalid']) {
    const result = await f.run('gate', { file: `MATRON_BRIDGE_API_PORT=${port}\n` });
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('invalid MATRON_BRIDGE_API_PORT');
  }
  for (const port of ['0', '65535']) {
    const result = await f.run('gate', { file: `MATRON_BRIDGE_API_PORT=${port}\n` });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('[preflight] ok');
  }
}, 90000);

it.each(['MATRON_CODE_UPDATE_POLL_MS', 'MATRON_CODE_UPDATE_SETTLE_MS', 'MATRON_CODE_UPDATE_WARN_EVERY_MS', 'MATRON_CODE_UPDATE_FORCE_AFTER_MS'])(
  'accepts values startup falls back on for %s in gate mode', async name => {
    const f = await fixture();
    for (const value of ['1', '0', '', '60000ms', '-1', 'x']) {
      const result = await f.run('gate', { file: `${name}=${value}\n` });
      expect(result.code, `${value}: ${result.output}`).toBe(0);
      expect(result.output).toContain('[preflight] ok');
    }
  }, 90000);

it('validates boot configuration and its numeric boundaries in gate mode', async () => {
  const f = await fixture();
  const invalid = [
    { SUMMARY_PROVIDERS: 'invalid' }, { SUMMARY_PROVIDERS: 'openai,openai' },
    { SHOW_FILE_ARTIFACT_ROOTS: 'missing' },
    { SHOW_FILE_ARTIFACT_ROOTS: path.join(f.checkout, 'missing') },
    { SHOW_FILE_ARTIFACT_ROOTS: path.join(f.checkout, 'package.json') },
    { JOURNAL_TOKEN_FILE: path.join(f.home, 'missing') }, { JOURNAL_TOKEN: '' }, { JOURNAL_WS_URL: '' },
  ];
  for (const env of invalid) expect((await f.run('gate', { file: 'KEY=value', env })).code, Object.keys(env).join()).toBe(1);
  // Values startup warns about and replaces pass; the gate reports the key
  // name on stderr and never the value.
  const replaced = [
    { MATRON_DEFAULT_AGENT: 'secretagent' }, { MATRON_DEFAULT_MODEL: 'secretmodel' },
    { MATRON_DEFAULT_EFFORT: 'secreteffort' }, { MATRON_PERMISSION_MODE: 'secretmode' },
    { CODEX_SANDBOX_MODE: 'secretsandbox' }, { SHOW_FILE_UPLOAD_TIMEOUT_MS: 'secretms' }, { SHOW_FILE_UPLOAD_TIMEOUT_MS: '0' },
    { MCP_DEFAULT_EXTRAS: 'secretextra' },
  ];
  for (const env of replaced) {
    const result = await f.run('gate', { file: 'KEY=value', env });
    const [name] = Object.keys(env);
    expect(result.code, `${name}: ${result.output}`).toBe(0);
    expect(result.output).toContain('[preflight] ok');
    const gateLines = result.output.split('\n').filter(line => line.startsWith('[preflight] '));
    expect(gateLines.some(line => line.startsWith('[preflight] warning: ') && line.includes(name)), result.output).toBe(true);
    expect(gateLines.join('\n')).not.toContain('secret');
  }
  // Values startup reads as a silent fallback pass.
  for (const env of [{ CODEX_NETWORK_ACCESS: '1' }, { CODEX_NETWORK_ACCESS: 'yes' }, { CODEX_NETWORK_ACCESS: 'invalid' },
    { MATRON_CODE_UPDATE_RESTART: '' }, { MATRON_CODE_UPDATE_RESTART: 'invalid' }, { MATRON_CODE_UPDATE_AUTO_CARRY_ON: 'invalid' }]) {
    const result = await f.run('gate', { file: 'KEY=value', env });
    expect(result.code, `${Object.keys(env)[0]}: ${result.output}`).toBe(0);
  }
  for (const timeout of ['1', '300000']) expect((await f.run('gate', {
    file: 'KEY=value', env: { SHOW_FILE_UPLOAD_TIMEOUT_MS: timeout, MATRON_CODE_UPDATE_FORCE_AFTER_MS: '0',
      MATRON_CODE_UPDATE_POLL_MS: '9007199254740991' },
  })).code).toBe(0);
  // The approval checks startup runs: a locked box needs a keys file, and a set
  // keys file must exist.
  for (const env of [{ MATRON_LOCKED: '1' }, { MATRON_APPROVAL_KEYS_FILE: path.join(f.checkout, 'missing-keys.json') }]) {
    const result = await f.run('gate', { file: 'KEY=value', env });
    expect(result.code, JSON.stringify(env)).toBe(1);
    expect(result.output).toContain('invalid approval keys configuration');
  }
  // An empty SUMMARY_PROVIDERS falls back to the default order, as at startup.
  const emptyProviders = await f.run('gate', { file: 'SUMMARY_PROVIDERS=\n' });
  expect(emptyProviders.code, emptyProviders.output).toBe(0);
  // SHOW_FILE_ARTIFACT_ROOTS is colon-separated, so a Windows drive path cannot be one root.
  if (process.platform !== 'win32') {
    expect((await f.run('gate', { file: 'KEY=value', env: { SHOW_FILE_ARTIFACT_ROOTS: f.checkout } })).code).toBe(0);
  }
  // An unreadable token file is only a warning at startup; the missing token
  // is what stops it.
  for (const tokenFile of ['empty.env', 'unreadable.env']) {
    const tokenPath = path.join(f.checkout, tokenFile);
    if (tokenFile === 'empty.env') fs.writeFileSync(tokenPath, '');
    else fs.mkdirSync(tokenPath);
    expect((await f.run('gate', { file: 'KEY=value', env: { JOURNAL_TOKEN_FILE: tokenPath } })).code).toBe(1);
  }
  expect((await f.run('gate', { file: 'SUMMARY_PROVIDERS=invalid', env: { SUMMARY_PROVIDERS: 'openai' } })).code).toBe(1);
  // A malformed local overlay is warned about and ignored at startup; a
  // malformed mcp-config.json throws there, so it refuses here.
  fs.writeFileSync(path.join(f.checkout, 'mcp-config.local.json'), '{');
  const overlay = await f.run('gate', { file: 'KEY=value' });
  expect(overlay.code, overlay.output).toBe(0);
  expect(overlay.output).toContain('warning: mcp-config.local.json');
  fs.rmSync(path.join(f.checkout, 'mcp-config.local.json'));
  fs.mkdirSync(path.join(f.checkout, 'mcp-config.local.json'));
  expect((await f.run('gate', { file: 'KEY=value' })).code).toBe(0);
  fs.rmSync(path.join(f.checkout, 'mcp-config.local.json'), { recursive: true });
  fs.writeFileSync(path.join(f.checkout, 'mcp-config.json'), '{');
  expect((await f.run('gate', { file: 'KEY=value' })).code).toBe(1);
}, 90000);
