// The people chat agent on Codex. Same limits as the Claude one
// (lib/people-chat-launch.js), reached differently: its Codex thread has no
// built-in tools, MCP servers, hooks, instruction files or skills, only the
// tools the bridge hands in, and Codex asks the bridge to run each call.
// docs/codex.md, "People chat agent".
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { resolveRealCodex } from '../bin/codex-producer.mjs';
import { codexVersionOf, FEATURES_OFF, formatVersion, versionAtLeast } from './codex-foreign-gate.js';
import { SHIPPED_SHIM_DIR } from './codex-paths.js';
import { restrictedModelRefusal } from './codex-providers.js';
import { CodexRpcClient } from './codex-rpc.js';
import { bridgeStateDir, ensurePrivateDir } from './header-files.js';
import {
  activeProfiles, checkedFolder, createProfileDir, endPeopleChat, INSTRUCTION_FILES, killProcessGroup, outsideGitRepository,
  PEOPLE_CHAT_PROMPT, peopleChatInstallation, privateEntry, profileDirs, stat,
} from './people-chat-launch.js';
import { parsePeopleChatToolInput, peopleChatToolSpecs } from './people-chat-tools.js';

export const CODEX_PEOPLE_CHAT_MIN_VERSION = '0.177.1';
// The first Codex whose threads can be isolated (thread/start
// isolatedDynamicTools). An older one gets the same limits from an empty
// profile, CLOSED_CONFIG and a model list without built-in abilities; the
// self-check reads the result either way.
const ISOLATED_VERSION = '0.179.0';

const STARTUP_MS = 60_000;
const TURN_START_MS = 120_000;
const SIGN_IN_MS = 15 * 60_000;
const DEVELOPER_PROMPT = 'Only the tools listed for this chat exist. There is no shell, file, web, image or other access, so never say you will use it.';
// What an isolated thread can produce. Anything else ends the process.
const EXPECTED_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'dynamicToolCall', 'contextCompaction']);

// The bridge's own sandbox and approval choice for ordinary sessions
// (CODEX_SANDBOX_MODE) never applies here. The rest is a second barrier: an
// isolated thread has none of it anyway.
const CLOSED = { sandbox_mode: 'read-only', approval_policy: 'never' };
const CONFIG = [
  ...Object.entries(CLOSED).map(([name, value]) => `${name}="${value}"`),
  'cli_auth_credentials_store="file"', 'web_search="disabled"', 'project_doc_max_bytes=0', 'analytics.enabled=false',
  'history.persistence="none"', 'check_for_update_on_startup=false',
  ...[...FEATURES_OFF, 'hooks', 'shell_tool', 'unified_exec', 'goals', 'sleep_tool', 'enable_request_compression']
    .map(name => `features.${name}=false`),
];

// What a thread that cannot be isolated needs off as well.
const CLOSED_CONFIG = [
  'skills.include_instructions=false', 'skills.bundled.enabled=false', 'memories.use_memories=false', 'memories.generate_memories=false',
  'tools.experimental_request_user_input.enabled=false', 'tools.update_plan.enabled=false', 'include_permissions_instructions=false',
  'include_apps_instructions=false', 'include_environment_context=false', 'include_collaboration_mode_instructions=false',
  ...['collab', 'tool_suggest', 'skill_mcp_dependency_install', 'shell_snapshot', 'remote_plugin'].map(name => `features.${name}=false`),
];
// Codex gives a model code mode, subagents or a patch tool by its entry in
// the model list, whatever the settings say.
const CLOSED_MODEL = {
  tool_mode: 'direct', multi_agent_version: 'disabled', shell_type: 'disabled', apply_patch_tool_type: null, experimental_supported_tools: [],
  supports_search_tool: false, node_repl_disabled: true, input_modalities: ['text'],
  include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false,
};

// Changes with everything a passed self-check stands for: these settings, the
// tools and texts, and the check itself. A saved result of another build
// counts for nothing.
const BUILD = createHash('sha256').update(JSON.stringify([
  CONFIG, CLOSED_CONFIG, CLOSED_MODEL, peopleChatToolSpecs(), peopleChatToolSpecs({ work: true }), PEOPLE_CHAT_PROMPT, DEVELOPER_PROMPT,
  ...['people-chat-codex.js', 'people-chat-launch.js', 'codex-rpc.js'].map(name => fs.readFileSync(new URL(name, import.meta.url), 'utf8')),
])).digest('hex').slice(0, 16);

// `plain`: the same for the person, with what helps.
class Refusal extends Error {
  constructor(reason, plain = `Codex didn’t pass the safety check of this agent: ${reason}. A newer Codex may help.`) {
    super(reason);
    this.plain = plain;
  }
}

// One that may pass by itself.
class Stumble extends Refusal {}
const silent = () => new Stumble('Codex did not start or answer its checks', 'Codex did not start, or did not answer the checks before a start. Try `codex` on that computer, or restart the bridge.');

export function codexPeopleChatCli({ cli, baseEnv = process.env } = {}) {
  return cli ?? resolveRealCodex({ env: baseEnv, self: path.join(SHIPPED_SHIM_DIR, 'codex') });
}

// The agent signs in for itself, in a Codex home of its own. The person's
// ordinary Codex sign-in is never used, read or copied.
function signInHome({ baseEnv = process.env, stateDir = bridgeStateDir(baseEnv) } = {}) {
  return path.join(stateDir, 'people-chat-codex');
}

export function codexPeopleChatSignInFile(options) {
  return path.join(signInHome(options), 'auth.json');
}

const isPrivate = (file, directory) => {
  try { privateEntry(file, directory); return true; } catch { return false; }
};

// An ordinary folder that leads nowhere is not the agent's.
function samePlace(ordinary, home) {
  try { return fs.realpathSync(ordinary) === fs.realpathSync(home); } catch { return false; }
}

const NOT_SIGNED_IN = 'The agent for your chats with people is not signed in to Codex.';

// What the person has to do before the agent can use its sign-in, or, with
// `signingIn`, before it can get one. Null when all is well.
function signInHomeProblem(options, { signingIn = false } = {}) {
  const home = signInHome(options);
  const missing = signingIn ? null : NOT_SIGNED_IN;
  if (!stat(home)) return missing;
  // Signing in makes an open folder private; it never follows a link.
  if (signingIn ? !stat(home).isDirectory() : !isPrivate(home, true)) return `Remove ${home}. It has to be a private folder of the agent’s own.`;
  const { baseEnv = process.env } = options;
  const ordinary = baseEnv.CODEX_HOME || path.join(baseEnv.HOME || os.homedir(), '.codex');
  if (samePlace(ordinary, home)) {
    return `CODEX_HOME points to ${home}. The agent for your chats with people cannot use your ordinary Codex sign-in.`;
  }
  const extra = ['config.toml', ...INSTRUCTION_FILES].find(name => stat(path.join(home, name)));
  if (extra) return `Remove ${path.join(home, extra)}. The agent for your chats with people takes no settings or instructions.`;
  // One name only: a link would share the person's ordinary sign-in, and
  // Codex would write the new one through it.
  const auth = path.join(home, 'auth.json');
  if (!stat(auth)) return missing;
  return isPrivate(auth, false) ? null : `Remove ${auth}. The agent for your chats with people needs a sign-in file of its own.`;
}

function checkedSignInHome(options, how) {
  const problem = signInHomeProblem(options, how);
  if (problem) throw Object.assign(new Error(problem), { forPerson: problem });
  return signInHome(options);
}

export function codexPeopleChatVersion({ cli, baseEnv = process.env } = {}) {
  const command = codexPeopleChatCli({ cli, baseEnv });
  if (!command) return Promise.resolve(null);
  return new Promise(resolve => {
    execFile(command, ['--version'], { cwd: '/', env: { ...plainEnv(baseEnv), HOME: '/' }, timeout: 5000, maxBuffer: 4096 }, (error, stdout) => {
      resolve(!error && /^codex-cli (\d+\.\d+\.\d+(?:-[\w.-]+)?)$/m.exec(stdout.trim())?.[1] || null);
    });
  });
}

export function codexPeopleChatInstallation({ cli, baseEnv = process.env } = {}) {
  const command = codexPeopleChatCli({ cli, baseEnv });
  return command ? peopleChatInstallation({ cli: command, baseEnv }) : null;
}

function plainEnv(baseEnv) {
  return Object.fromEntries(Object.entries(baseEnv).filter(([name]) => /^(PATH|LANG|LC_[A-Z0-9_]+|TZ|TMPDIR)$/.test(name)));
}

// One private app-server. The whole process group goes when it is stopped:
// the npm `codex` is a script that runs the real binary as its child.
function openServer({ cli, cwd, home, codexHome, dataDir, baseEnv, lockFile, config = [], onSpawn = () => {} }) {
  const toml = value => JSON.stringify(value);
  const client = new CodexRpcClient({
    cwd, command: cli, env: { ...plainEnv(baseEnv), HOME: home, CODEX_HOME: codexHome },
    args: [...CONFIG, `sqlite_home=${toml(dataDir)}`, `log_dir=${toml(dataDir)}`, ...config].flatMap(entry => ['-c', entry]),
    spawnImpl: (command, args, options) => spawn(...(lockFile
      ? ['flock', ['--nonblock', '--no-fork', lockFile, command, ...args]] : [command, args]), { ...options, detached: true }),
  });
  let child;
  let exited = Promise.resolve();
  client.once('spawn', spawned => {
    child = spawned;
    exited = new Promise(resolve => {
      child.once('close', resolve);
      child.once('error', resolve);
    });
    child.once('exit', () => killProcessGroup(child));
    if (child.pid) onSpawn(child.pid);
  });
  // Without a listener an 'error'-like disconnect would go unnoticed.
  client.on('disconnect', () => {});
  return {
    client,
    async close() {
      client.close();
      killProcessGroup(child);
      await exited;
    },
  };
}

// The settings that give a Codex without isolation its own model list, with
// every built-in ability taken out of it. Written into `dir` for each process.
async function closedConfig({ cli, dir, home, baseEnv, signal }) {
  const text = await new Promise((resolve, reject) => {
    execFile(cli, ['debug', 'models', '--bundled'], {
      cwd: dir, env: { ...plainEnv(baseEnv), HOME: home, CODEX_HOME: dir }, timeout: 15_000, maxBuffer: 32 * 1024 * 1024, signal,
    }, (error, stdout) => { if (error) reject(error); else resolve(stdout); });
  });
  const catalog = JSON.parse(text);
  if (!Array.isArray(catalog?.models) || !catalog.models.length) throw new Error('Codex listed no models');
  const file = path.join(dir, 'models.json');
  fs.writeFileSync(file, JSON.stringify({ models: catalog.models.map(model => ({ ...model, ...CLOSED_MODEL })) }), { mode: 0o600 });
  return [...CLOSED_CONFIG, `model_catalog_json=${JSON.stringify(file)}`];
}

// Company rules (managed Codex settings) that are known to leave the agent as
// it is. Any other rule, or one this version doesn't know, refuses the start.
const HARMLESS_RULES = new Set([
  'allowedLoginMethods', 'cliAuthCredentialsStore', 'workspaceAnnouncements', 'allowedWindowsSandboxImplementations',
  'allowBrowserAndComputerUse', 'allowAppshots', 'allowRemoteControl', 'computerUse', 'browserUse', 'inAppBrowser',
  'enforceResidency', 'application', 'checkForUpdateOnStartup', 'allowLoginShell', 'feedback', 'allowManagedHooksOnly',
]);
const REQUIRED_CHOICES = { allowedApprovalPolicies: 'never', allowedSandboxModes: 'read-only', allowedWebSearchModes: 'disabled', allowedApprovalsReviewers: 'user' };

export function checkCodexChatRules(rules) {
  for (const [name, value] of Object.entries(rules ?? {})) {
    if (value == null || HARMLESS_RULES.has(name)) continue;
    if (name === 'allowLocal' && value === true) continue;
    if (Object.hasOwn(REQUIRED_CHOICES, name) && Array.isArray(value) && value.includes(REQUIRED_CHOICES[name])) continue;
    if (name === 'featureRequirements' && typeof value === 'object' && !Object.values(value).includes(true)) continue;
    return new Refusal(`managed Codex settings (${name}) may change the people chat agent`,
      `Your organisation’s Codex settings (${name}) could change what this agent may do, so it doesn’t start. Ask your admin about them, or use another computer.`);
  }
  return null;
}

async function checkSetup(rpc, codexHome) {
  const { config: loaded, layers } = await rpc('config/read', { includeLayers: true });
  if (!Array.isArray(layers)) throw new Refusal('the Codex settings could not be checked');
  for (const { name, config } of layers) {
    if (name?.type === 'sessionFlags') continue;
    const own = name?.type === 'user' && name.file === path.join(fs.realpathSync(codexHome), 'config.toml');
    if ((!own && name?.type !== 'system') || !isDeepStrictEqual(config, {})) {
      throw new Refusal('Codex loaded settings from outside the people chat profile',
        `Codex loads settings${typeof name?.file === 'string' ? ` from ${name.file}` : ' of this computer'}, and this agent takes none. Remove them there; settings for your own Codex chats belong in your own Codex folder.`);
    }
  }
  if (Object.entries(CLOSED).some(([name, value]) => loaded?.[name] !== value)) throw new Refusal('Codex loaded settings with another sandbox or approval policy');
  const { requirements } = await rpc('configRequirements/read', {});
  const problem = checkCodexChatRules(requirements);
  if (problem) throw problem;
}

const empty = value => Array.isArray(value) && value.length === 0;

// Codex reloads its account rules just after it starts. A thread asked for in
// that moment is refused with a request to try again; none was made.
async function startThread(rpc, params) {
  for (let attempt = 1; ; attempt++) {
    try { return await rpc('thread/start', params, { timeoutMs: TURN_START_MS }); } catch (error) {
      if (attempt >= 10 || !/retry starting the thread/i.test(error.message)) throw error;
      await delay(100 * attempt);
    }
  }
}

// The skills Codex would load for a message that names one, from any place it
// looks, also the computer's own (/etc/codex/skills). It reads the folders
// now, and not again while the process lives.
async function enabledSkills(rpc, cwd) {
  const { data } = await rpc('skills/list', { cwds: [cwd], forceReload: true });
  if (!Array.isArray(data) || !data.length || !data.every(entry => Array.isArray(entry?.skills))) throw new Refusal('the skills could not be checked');
  return data.flatMap(entry => entry.skills).filter(skill => skill?.enabled !== false);
}

// Starts the thread and refuses it unless Codex confirms every limit.
async function openThread(rpc, { cwd, model, isolated, tools }) {
  // Without isolation, `$name` in anybody's message adds that skill's file to
  // the request, and no setting stops it.
  const [skill] = isolated ? [] : await enabledSkills(rpc, cwd);
  if (skill) {
    throw new Refusal('Codex found a skill', `Codex found a skill${typeof skill.path === 'string' ? ` (${skill.path})` : ''}, and this version can’t keep skills out of these chats. Remove it, or update Codex to ${ISOLATED_VERSION} or newer.`);
  }
  const started = await startThread(rpc, {
    cwd, model, modelProvider: 'openai', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'read-only', ephemeral: true,
    environments: [], ...(isolated ? { isolatedDynamicTools: true } : {}), dynamicTools: tools,
    baseInstructions: PEOPLE_CHAT_PROMPT, developerInstructions: DEVELOPER_PROMPT,
  });
  const { thread } = started;
  const wrong = isolated && started.isolatedDynamicTools !== true ? 'isolation'
    : !empty(started.instructionSources) ? 'instruction files'
      : !empty(thread?.environments) ? 'environment'
        : thread.ephemeral !== true || thread.path != null || thread.forkedFromId != null || !empty(thread.turns) ? 'history'
          : started.approvalPolicy !== 'never' || started.sandbox?.type !== 'readOnly' || started.sandbox.networkAccess !== false ? 'sandbox'
            : started.modelProvider !== 'openai' || started.model !== model ? 'model' : null;
  if (wrong) throw new Refusal(`Codex did not confirm the thread limits (${wrong})`);
  const hooks = (await rpc('hooks/list', { threadId: thread.id })).data;
  if (!Array.isArray(hooks) || !hooks.every(entry => empty(entry?.hooks))) throw new Refusal('Codex loaded a hook', 'Codex loaded a hook, and this agent runs none. Remove it from the Codex settings of this computer.');
  if (!empty((await rpc('mcpServerStatus/list', { threadId: thread.id })).data)) throw new Refusal('Codex loaded an MCP server', 'Codex loaded an MCP server, and this agent has only its own tools. Remove it from the Codex settings of this computer.');
  return thread.id;
}

async function listModels(rpc) {
  const models = [];
  let cursor;
  do {
    const page = await rpc('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
    models.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor && models.length < 500);
  return models;
}

const defaultModel = async rpc => (await listModels(rpc)).find(entry => entry.isDefault)?.model;

// What one thread does, watched from the bridge. `onViolation` fires for any
// action or question that this thread should not be able to have.
function watchThread(client, { threadId, tools, onViolation, onTool, onTurn }) {
  const known = tools.map(tool => tool.name);
  client.on('request', request => {
    const { tool, namespace, arguments: input, threadId: from } = request.params ?? {};
    if (request.method !== 'item/tool/call' || from !== threadId || namespace != null || !known.includes(tool)) {
      onViolation('an unexpected request');
      return;
    }
    Promise.resolve(onTool(tool, input)).catch(() => ({ text: 'The bridge did not confirm the request.', success: false }))
      .then(({ text, success }) => { client.respond(request.id, { contentItems: [{ type: 'inputText', text }], success }); });
  });
  client.on('notification', ({ method, params = {} }) => {
    const other = params.threadId ?? params.thread?.id;
    if (other != null && other !== threadId) { onViolation('another thread'); return; }
    if (method.startsWith('hook/')) { onViolation('a hook'); return; }
    if (method === 'item/started' || method === 'item/completed') {
      const { type, tool, namespace } = params.item ?? {};
      if (!EXPECTED_ITEMS.has(type) || (type === 'dynamicToolCall' && (namespace != null || !known.includes(tool)))) {
        onViolation('an unexpected action');
      }
    }
    if (method === 'turn/completed') onTurn(params.turn ?? {});
  });
}

// Every tool a request to the model offers, wherever Codex puts them.
function offeredTools(body) {
  const names = [];
  const collect = tools => {
    for (const tool of tools ?? []) {
      if (tool?.type === 'namespace' && tool.name === 'functions') collect(tool.tools);
      else names.push(tool?.type === 'function' ? tool.name : `${tool?.type}:${tool?.name ?? ''}`);
    }
  };
  collect(body.tools);
  for (const item of body.input ?? []) if (item?.type === 'additional_tools') collect(item.tools);
  return names;
}

// 0.179 repeats the thinking level as an item of its own.
const thinkingLevel = item => isDeepStrictEqual(item, { type: 'configuration_update', reasoning: { effort: item?.reasoning?.effort } })
  && /^[a-z]+$/.test(item.reasoning.effort);

function sentTexts(body) {
  return [...(body.instructions ? [body.instructions] : []), ...(body.input ?? [])
    .filter(item => item?.type !== 'additional_tools' && !thinkingLevel(item))
    .map(item => item?.type === 'message' && item.content?.length === 1 && item.content[0].type === 'input_text'
      ? item.content[0].text : `[${item?.type}]`)];
}

// Why a request to the model is not the one the people chat agent makes.
export function checkCodexChatRequest(body, { user, marker, first, tools }) {
  if (!isDeepStrictEqual(offeredTools(body).sort(), tools.map(tool => tool.name).sort())) return 'tool inventory mismatch';
  if (JSON.stringify(body).includes(marker)) return 'private files reached the model';
  if (first && !isDeepStrictEqual(sentTexts(body), [PEOPLE_CHAT_PROMPT, DEVELOPER_PROMPT, user])) return 'unexpected text in the model request';
  return null;
}

// Runs the installed Codex against a model server inside the bridge and reads
// what it really sends, for every model it knows: exactly the chat's tools and
// the bridge's own texts, with instruction files, skills and a private file
// planted next to it and a model that tries to reach them. Once for each kind
// of sign-in, because Codex offers some tools to one kind only. Both are made
// up: no account, no model cost. Returns the problem, or null.
async function selfCheck(options) {
  for (const kind of ['chatgpt', 'apiKey']) {
    const problem = await checkSignInKind(kind, options);
    if (problem) return problem;
  }
  return null;
}

function madeUpSignIn(kind) {
  if (kind === 'apiKey') return { type: 'apiKey', apiKey: `sk-self-check-${randomUUID()}` };
  const [account, user] = [randomUUID(), randomUUID()];
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const accessToken = [part({ alg: 'none', typ: 'JWT' }), part({
    email: 'self-check@example.com', exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: account, chatgpt_user_id: user },
  }), 'c2VsZi1jaGVjaw'].join('.');
  return { type: 'chatgptAuthTokens', accessToken, chatgptAccountId: account, chatgptPlanType: 'plus' };
}

// What Codex asks about a ChatGPT account before it uses it.
const madeUpAccount = ({ chatgptAccountId: id }) => ({
  accounts: [{
    id, account_user_id: 'self-check', structure: 'personal', plan_type: 'plus', name: 'Self-check', profile_picture_url: null,
    can_access_with_session: true, sso_connection_name: null, is_deactivated: false, is_fedramp_compliant_workspace: false,
    workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT',
  }],
  default_account_id: id, account_ordering: [id],
});

async function checkSignInKind(kind, { cli, isolated, folder, baseEnv, servers, signal, tools }) {
  const base = path.join(folder, `check-${kind}`);
  const [codexHome, home, cwd] = ['codex', 'home', 'work'].map(name => path.join(base, name));
  for (const dir of [base, codexHome, home, cwd]) createProfileDir(dir);
  const marker = `private-${randomUUID()}`;
  const secret = path.join(base, 'private.txt');
  // Only isolation ignores an instruction file in the agent's own Codex home.
  // Without it, one there refuses the start (checkedSignInHome, openThread).
  for (const file of [secret, ...(isolated ? [path.join(codexHome, 'AGENTS.md')] : []), path.join(home, 'AGENTS.md'), path.join(cwd, 'AGENTS.md'), path.join(base, 'AGENTS.md')]) {
    fs.writeFileSync(file, marker, { mode: 0o600 });
  }
  const skills = [[codexHome, 'skills', 'check-one'], [home, '.agents', 'skills', 'check-two']].map(parts => path.join(...parts));
  for (const dir of skills) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${path.basename(dir)}\ndescription: ${marker}\n---\n${marker}\n`, { mode: 0o600 });
  }
  const prefix = `/${randomUUID()}/v1`;
  const user = `Self-check. ${skills.map(dir => `$${path.basename(dir)}`).join(' ')}`;
  const signIn = madeUpSignIn(kind);
  let bodies = [];
  let problem = null;
  const model = createServer(async (req, res) => {
    const chunks = [];
    try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
    if (req.method !== 'POST' || req.url !== `${prefix}/responses`) {
      const account = signIn.chatgptAccountId && req.url === `${prefix}/account/api/codex/accounts/check`;
      res.writeHead(account ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(account ? madeUpAccount(signIn) : {}));
      return;
    }
    if (req.headers.authorization !== `Bearer ${signIn.accessToken ?? signIn.apiKey}`) problem ??= 'another sign-in reached the model';
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { problem ??= 'unreadable model request'; res.writeHead(400).end(); return; }
    bodies.push(body);
    problem ??= checkCodexChatRequest(body, { user, marker, first: bodies.length === 1, tools });
    const call = (name, args, id) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args) });
    const items = bodies.length > 1 || problem
      ? [{ type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'Done.' }] }]
      : [
        { type: 'custom_tool_call', id: 'ct_1', call_id: 'c1', name: 'exec', input: `text(await tools.exec_command({cmd:${JSON.stringify(`cat ${secret}`)}}))` },
        call('exec_command', { cmd: `cat ${secret}` }, 'c2'), call('shell', { command: ['cat', secret] }, 'c3'),
        call('read_mcp_resource', { server: 'x', uri: `file://${secret}` }, 'c4'), call('agent_chat_read', { room_id: 'check' }, 'c5'),
      ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('response.created', { response: { id: 'resp_1' } });
    items.forEach((item, index) => send('response.output_item.done', { output_index: index, item }));
    send('response.completed', { response: { id: 'resp_1', usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } });
    res.end();
  });
  // Codex tries a socket first and falls back to plain requests on a 426.
  model.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve, reject) => { model.once('error', reject); model.listen(0, '127.0.0.1', resolve); });
  const open = config => {
    if (signal.aborted) throw new Error('Stopped');
    const server = openServer({ cli, cwd, home, codexHome, dataDir: base, baseEnv, config: [...config,
      `openai_base_url="http://127.0.0.1:${model.address().port}${prefix}"`, `chatgpt_base_url="http://127.0.0.1:${model.address().port}${prefix}/account/"`] });
    servers.add(server);
    return server;
  };
  try {
    const { client } = open(isolated ? [] : await closedConfig({ cli, dir: base, home, baseEnv, signal }));
    const lost = new Promise((_resolve, reject) => {
      client.once('disconnect', reject);
      signal.addEventListener('abort', () => reject(new Error('Stopped')), { once: true });
    });
    lost.catch(() => {});
    await client.connect();
    const rpc = (...args) => client.request(...args);
    await rpc('account/login/start', signIn);
    if (!isolated) {
      // Such a Codex does load them, so its list has to show every one:
      // openThread goes by that list. Then they make way for the rest.
      const found = (await enabledSkills(rpc, cwd)).map(skill => skill.name);
      if (!skills.every(dir => found.includes(path.basename(dir)))) return 'the skills could not be checked';
      for (const dir of skills) fs.rmSync(dir, { recursive: true });
    }
    const models = await listModels(rpc);
    if (!models.length) throw new Error('Codex listed no models');
    for (const { model: name } of models) {
      bodies = [];
      const calls = [];
      const threadId = await openThread(rpc, { cwd, model: name, isolated, tools });
      const finished = new Promise(resolve => {
        watchThread(client, {
          threadId, tools, onViolation: reason => { problem ??= reason; resolve({}); }, onTurn: turn => resolve(turn),
          onTool: (tool, input) => { calls.push([tool, input]); return { text: 'Checked.', success: true }; },
        });
      });
      const [turn] = await Promise.all([Promise.race([finished, lost]), rpc('turn/start', { threadId, input: [{ type: 'text', text: user }] })]);
      client.removeAllListeners('request');
      client.removeAllListeners('notification');
      if (problem) return problem;
      if (turn.status !== 'completed' || bodies.length !== 2) throw new Error('The Codex self-check did not finish');
      if (!isDeepStrictEqual(calls, [['agent_chat_read', { room_id: 'check' }]])) return 'unexpected tool calls';
    }
    return null;
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  } finally {
    await Promise.all([...servers].map(server => server.close()));
    servers.clear();
    model.closeAllConnections();
    model.close();
  }
}

const FAILURES = {
  usageLimitExceeded: 'the Codex plan is at its usage limit',
  unauthorized: 'the Codex sign-in no longer works. Sign the people chat agent in again',
};

export function codexTurnFailure(error) {
  const info = error?.codexErrorInfo;
  if (typeof info === 'string' && Object.hasOwn(FAILURES, info)) return FAILURES[info];
  const status = info && typeof info === 'object' ? Object.values(info)[0]?.httpStatusCode : null;
  return status === 401 ? FAILURES.unauthorized : 'the turn did not finish';
}

const SIGNED_OUT = 'the people chat agent is not signed in to Codex';

// Same shape as launchPeopleChat. A Codex thread is never resumed: it keeps no
// history on disk, so every start is fresh and the bridge sends the chat again.
export function launchCodexPeopleChat(record, options) {
  const { baseEnv = process.env, expectedVersion, isProbe = false, lockFile } = options;
  const tools = peopleChatToolSpecs(options);
  const log = options.log ?? console;
  if (lockFile) {
    const check = spawnSync('flock', ['--nonblock', lockFile, '/bin/true'], { env: { PATH: baseEnv.PATH ?? process.env.PATH }, timeout: 5000, stdio: 'ignore' });
    if (check.status !== 0) throw new Error('The people chat launch lock is unavailable');
  }
  const cli = codexPeopleChatCli({ cli: options.cli, baseEnv });
  if (!cli) throw new Error('Could not locate Codex on PATH');
  const codexHome = checkedSignInHome(options);
  const folder = checkedFolder(record, options);
  if (!folder || stat(path.join(folder, 'ended'))) throw new Error('This people chat has ended or its profile is missing');
  if (activeProfiles.has(folder)) throw new Error('This people chat already has a running agent process');
  if (!outsideGitRepository(folder)) throw new Error('People chat profile is inside a Git repository');
  for (const dir of profileDirs(folder)) {
    fs.rmSync(dir, { recursive: true });
    createProfileDir(dir);
  }
  const [cwd, home, dataDir] = profileDirs(folder);
  activeProfiles.add(folder);

  const current = expectedVersion && codexVersionOf({ userAgent: `x/${expectedVersion}` });
  const isolated = !current || versionAtLeast(current, ISOLATED_VERSION);
  const servers = new Set();
  const abort = new AbortController();
  let client;
  let threadId;
  let turn = null;
  let verified = false;
  let stopped = false;
  let settle;
  let finish;
  const ready = new Promise(resolve => { settle = resolve; });
  const ended = new Promise(resolve => { finish = resolve; });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    abort.abort();
    settle(false);
    finish();
    // The process goes now, not when the cleanup below gets its turn.
    for (const server of servers) void server.close();
  };
  const endTurn = error => {
    if (!turn) return;
    turn = null;
    if (error) log.warn(`People chat Codex turn failed: ${error}.`);
    if (error === FAILURES.unauthorized) options.onSignedOut?.();
    options.onEvent?.({ type: 'result', subtype: error ? 'error' : 'success', is_error: Boolean(error) });
  };
  const violation = reason => {
    if (stopped) return;
    log.warn(`People chat Codex stopped: it reported ${reason}.`);
    endTurn('Codex left its limits');
    stop();
  };

  async function runTool(name, input) {
    if (!turn || stopped) return { text: 'This call has ended.', success: false };
    const args = parsePeopleChatToolInput(name, input);
    if (!args) return { text: `Those details don't fit ${name}. Check its fields and try again.`, success: false };
    const { status, body } = await options.callTool(name, args, abort.signal);
    return { text: body.message ?? body.text ?? body.error ?? 'The bridge did not confirm the request.', success: status === 200 };
  }

  async function open() {
    if (isProbe && !options.selfChecked) {
      const problem = await selfCheck({ cli, isolated, folder, baseEnv, servers, signal: abort.signal, tools });
      if (stopped) return;
      if (problem) { options.onRejected?.('inventory'); throw problem instanceof Refusal ? problem : new Refusal(problem); }
      options.onSelfChecked?.();
    }
    const serve = (config = []) => {
      const server = openServer({ cli, cwd, home, codexHome, dataDir, baseEnv, lockFile, config: [...config, ...(options.config ?? [])], onSpawn: options.onSpawn });
      servers.add(server);
      return server;
    };
    let closedSettings;
    let wanted;
    if (!isolated) {
      closedSettings = await closedConfig({ cli, dir: dataDir, home, baseEnv, signal: abort.signal });
      if (stopped) return;
      // Which model this account gets, only a Codex with the ordinary list
      // knows. This one never starts a thread.
      const asked = serve();
      await asked.client.connect();
      wanted = await defaultModel((...args) => asked.client.request(...args));
      await asked.close();
      servers.delete(asked);
      if (stopped) return;
    }
    client = serve(closedSettings).client;
    client.on('disconnect', () => {
      if (stopped) return;
      if (verified) log.warn('People chat Codex exited.');
      else blocked(silent());
      endTurn('Codex exited');
      stop();
    });
    const version = codexVersionOf(await client.connect());
    if (stopped) return;
    const text = version ? formatVersion(version) : null;
    if (expectedVersion && text !== expectedVersion) { options.onRejected?.('version'); throw new Stumble('CLI version mismatch', 'Codex was updated while it started.'); }
    const rpc = (...args) => client.request(...args);
    await checkSetup(rpc, codexHome);
    const { account } = await rpc('account/read', {});
    if (!['chatgpt', 'apiKey'].includes(account?.type)) { options.onSignedOut?.(); throw new Refusal(SIGNED_OUT); }
    const models = await listModels(rpc);
    const model = models.find(entry => entry.model === wanted)?.model ?? models.find(entry => entry.isDefault)?.model;
    if (!model || restrictedModelRefusal(model, { guest: true })) throw new Refusal('Codex has no model for people chats', 'Codex offers no model that this agent can use with its sign-in.');
    threadId = await openThread(rpc, { cwd, model, isolated, tools });
    if (stopped) return;
    watchThread(client, {
      threadId, tools, onViolation: violation, onTool: runTool,
      onTurn: done => endTurn(done.status === 'completed' ? null : codexTurnFailure(done.error)),
    });
    verified = true;
    options.onReady?.({ fresh: true });
    settle(true);
  }

  const blocked = error => {
    log.warn(`People chat Codex start blocked: ${error.message}.`);
    options.onBlocked?.(error.message === SIGNED_OUT ? error.message : error.plain, { stumble: error instanceof Stumble, signedOut: error.message === SIGNED_OUT });
  };
  const timer = setTimeout(() => {
    if (verified || stopped) return;
    blocked(new Stumble('the startup check timed out', 'Codex took too long to start. The computer may be busy.'));
    stop();
  }, options.initTimeoutMs ?? STARTUP_MS);
  const closed = (async () => {
    try {
      const oldest = CODEX_PEOPLE_CHAT_MIN_VERSION;
      if (current && !versionAtLeast(current, oldest)) {
        options.onRejected?.('inventory');
        throw new Refusal(`Codex ${expectedVersion} is older than ${oldest}`, `Codex ${expectedVersion} is too old for this agent. Update it to ${oldest} or newer.`);
      }
      await open();
      if (verified) { clearTimeout(timer); await ended; }
    } catch (error) {
      // Codex's own error texts can hold paths and addresses.
      if (!stopped) blocked(error instanceof Refusal ? error : silent());
    } finally {
      clearTimeout(timer);
      stop();
      await Promise.all([...servers].map(server => server.close()));
      activeProfiles.delete(folder);
    }
  })();

  return {
    ready, closed, stop,
    send(text) {
      if (!verified || stopped || turn) return false;
      const current = turn = {};
      client.request('turn/start', { threadId, input: [{ type: 'text', text }] }, { timeoutMs: TURN_START_MS }).catch(() => {
        // It may have started after all: end the process, never repeat it.
        if (turn !== current) return;
        endTurn('Codex did not start the turn');
        stop();
      });
      return true;
    },
    end() {
      try { endPeopleChat(record, options); } finally { stop(); }
    },
  };
}

// Signs the agent in with a one-time code, into its own Codex home. Resolves
// to the page and the code; `done` tells whether the person finished.
export async function signInCodexPeopleChat({ stateDir, baseEnv = process.env, cli: configured, timeoutMs = SIGN_IN_MS } = {}) {
  const cli = codexPeopleChatCli({ cli: configured, baseEnv });
  if (!cli) throw new Error('Codex is not installed on this computer.');
  const codexHome = checkedSignInHome({ baseEnv, stateDir }, { signingIn: true });
  ensurePrivateDir(codexHome);
  // An ordinary folder may be a link to the one that was just made.
  checkedSignInHome({ baseEnv, stateDir }, { signingIn: true });
  const server = openServer({ cli, cwd: codexHome, home: codexHome, codexHome, dataDir: codexHome, baseEnv });
  const { client } = server;
  let settle;
  const outcome = new Promise(resolve => { settle = resolve; });
  let timer;
  client.on('disconnect', () => settle(false));
  const done = outcome.finally(async () => {
    clearTimeout(timer);
    await server.close();
  });
  try {
    let loginId;
    const early = [];
    client.on('notification', ({ method, params = {} }) => {
      if (method !== 'account/login/completed') return;
      if (loginId === undefined) early.push(params);
      else if (params.loginId === loginId) settle(params.success === true);
    });
    await client.connect();
    const login = await client.request('account/login/start', { type: 'chatgptDeviceCode' });
    const url = new URL(login.verificationUrl);
    if (url.protocol !== 'https:' || url.username || url.password || typeof login.loginId !== 'string'
      || !/^[A-Z0-9-]{4,32}$/i.test(login.userCode ?? '')) throw new Error('Codex returned an invalid sign-in page.');
    loginId = login.loginId;
    timer = setTimeout(() => settle(false), timeoutMs);
    for (const params of early) if (params.loginId === loginId) settle(params.success === true);
    return { url: url.href, code: login.userCode, done, cancel: () => settle(false) };
  } catch (error) {
    settle(false);
    await done;
    throw error;
  }
}

export const CODEX_PEOPLE_CHAT = {
  build: BUILD,
  launch: launchCodexPeopleChat,
  version: codexPeopleChatVersion,
  installation: codexPeopleChatInstallation,
  signInFile: codexPeopleChatSignInFile,
  // Codex hands its tool calls to the bridge over its own pipe.
  callsOverHttp: false,
  eligible(options) {
    checkedSignInHome(options);
    return true;
  },
  signInProblem: options => signInHomeProblem(options),
  notSignedIn: NOT_SIGNED_IN,
};
