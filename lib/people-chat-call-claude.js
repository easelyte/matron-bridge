// One tool call of Claude, in the words of the guard of a people chat
// (lib/people-chat-guard.js). Everything here is about Claude only.
import path from 'node:path';
import { isGatedMcpTool } from './permission-prompt.js';

const OWN = /^mcp__ask[-_]user__(\w+)$/;
const text = value => (typeof value === 'string' && value ? value : null);

const connectorName = server =>
  server.replace(/^claude[._]ai[ _]/i, '').replace(/^plugin_/, '').replaceAll('_', ' ').trim();

// Whether a connector's tool only reads, by its name: that is all there is to
// go by. One whose name doesn't say so counts as a change.
const READING = new Set(['search', 'list', 'get', 'read', 'fetch', 'find']);
const CHANGING = new Set(['add', 'append', 'approve', 'archive', 'assign', 'cancel', 'close', 'create', 'delete', 'edit', 'execute', 'forward', 'insert', 'invite', 'make', 'mark', 'merge', 'modify', 'move', 'patch', 'post', 'publish', 'put', 'remove', 'rename', 'replace', 'reply', 'run', 'save', 'send', 'set', 'share', 'submit', 'trash', 'update', 'upload', 'upsert', 'write']);
const wordsOf = name => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
function readsOnly(name) {
  const [server, ...tool] = name.slice('mcp__'.length).split('__');
  const words = wordsOf(tool.join('_'));
  const service = wordsOf(connectorName(server));
  // The name of the service itself may come first, as in notion-search.
  if (words.length > service.length && service.every((word, index) => word === words[index])) words.splice(0, service.length);
  return READING.has(words[0]) && !words.some(word => CHANGING.has(word));
}

// What a tool of the tracker is about.
function trackerRefs(tool, input) {
  if (!/^(?:item|mission|milestone|project)_/.test(tool)) return {};
  const project = tool.startsWith('project_') ? input.num : input.project;
  const refs = { item: input.id, mission: input.mission, project, into: input.into, sharedBy: input.shared_by };
  return Object.fromEntries(Object.entries(refs).filter(([, value]) => (typeof value === 'string' && value) || Number.isSafeInteger(value)));
}

// What Claude's own tools do. One that isn't here, such as one of a newer
// version, stays unknown to the guard.
const WHAT = new Map(Object.entries({
  files: ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep'],
  // Only for the agent itself: they reach nothing.
  quiet: ['ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'ReportFindings'],
  // They bring words from the web, no file.
  web: ['WebFetch', 'WebSearch'],
  // The person's other sessions of Claude.
  sessions: ['ListAgents'],
  // What comes of these asks for itself.
  inner: ['Agent', 'Task', 'TaskOutput', 'TaskStop', 'Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'],
  // Words for a sub-agent, or for another session on this computer or elsewhere.
  message: ['SendMessage'],
}).flatMap(([what, tools]) => tools.map(tool => [tool, what])));

// The sub-agents this process started, by what the CLI says in its stream. A
// name goes to the latest of them before any other session, and an id is never
// a session's. Taken from no call: one that failed started nobody.
export function subAgents() {
  const named = new Map();
  const known = new Set();
  return {
    note({ type, subtype, message, tool_use_id: use, task_id: id, task_type: kind }) {
      if (type === 'assistant' && Array.isArray(message?.content)) {
        for (const block of message.content) if (block?.type === 'tool_use' && ['Agent', 'Task'].includes(block.name) && text(block.input?.name)) named.set(block.id, block.input.name);
      } else if (type === 'system' && subtype === 'task_started' && kind === 'local_agent' && text(id)) {
        known.add(id);
        if (named.has(use)) known.add(named.get(use));
      }
    },
    // `main` is where a sub-agent came from.
    has: call => known.has(call.to) || (!!call.subAgent && call.to === 'main'),
  };
}

// The last calls the hook asked about, by their id.
export function recentCalls(max = 200) {
  const calls = new Map();
  return {
    get: id => calls.get(id),
    set(id, call) {
      if (typeof id !== 'string') return;
      calls.set(id, call);
      if (calls.size > max) calls.delete(calls.keys().next().value);
    },
  };
}

// `agent_id` is there for a step of a sub-agent alone.
export function claudeCall({ agent_id: subAgent, ...raw }) {
  const call = callOf(raw);
  return call && subAgent ? { ...call, subAgent: true } : call;
}

function callOf({ tool_name: name, tool_input: raw, cwd }) {
  if (typeof name !== 'string' || !name) return null;
  const input = raw && typeof raw === 'object' ? raw : {};
  if (isGatedMcpTool(name)) return { tool: 'connector', connector: connectorName(name.slice('mcp__'.length).split('__')[0]), ...(readsOnly(name) ? { reads: true } : {}) };
  // Claude's own tools for the resources of a server name it in their input.
  if (/^(?:List|Read)McpResource/.test(name)) {
    const server = text(input.server);
    return !server || isGatedMcpTool(`mcp__${server}__x`) ? { tool: 'connector', connector: connectorName(server ?? ''), reads: true } : { tool: name };
  }
  const [, own] = OWN.exec(name) ?? [];
  if (own) {
    // docs_read goes on at a cursor, which names the document as well.
    const doc = text(input.doc_id) ?? (own === 'docs_read' ? text(input.cursor)?.split(':')[0] : null);
    return { tool: own, ...(doc ? { doc } : {}), ...trackerRefs(own, input), ...(own === 'send_attachment' && input.chat_room_id ? { room: true } : {}) };
  }
  if (name.startsWith('mcp__')) return { tool: name };
  const searches = name === 'Glob' || name === 'Grep';
  const paths = [input.file_path, input.notebook_path, input.path, name === 'Glob' && text(input.pattern) && (/^[~/$]/.test(input.pattern) ? input.pattern : path.join(input.path ?? '', input.pattern))].filter(text);
  return {
    tool: 'other', ...(WHAT.has(name) ? { what: WHAT.get(name) } : {}), cwd: text(cwd), ...(paths.length ? { paths } : {}), ...(searches ? { searches } : {}), ...(/^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(name) ? { writes: true } : {}),
    ...(text(input.command) ? { command: input.command } : {}),
    ...(name === 'SendMessage' ? { to: text(input.to) } : {}),
    // It runs in the cloud, where the guard isn't asked.
    ...(/^(?:Agent|Task)$/.test(name) && ![undefined, null, 'worktree'].includes(input.isolation) ? { remote: true } : {}),
  };
}

// The calls of an event of Claude's stream that ran, also a sub-agent's. A
// refusal of the CLI, or of a hook, comes as an error in its own words, as does
// a call that still waited when the person pressed Stop; a failed command
// begins with its exit code.
const REFUSED = /^(?:<tool_use_error>|PreToolUse:|(?:The user doesn't want to|The tool use was rejected|Permission for this tool use was denied|\[Request interrupted)(?![^]*stopped while running))/;
export function ranCalls({ type, message }) {
  if (type !== 'user' || !Array.isArray(message?.content)) return [];
  return message.content.filter(block => block?.type === 'tool_result' && !(block.is_error === true && REFUSED.test(typeof block.content === 'string' ? block.content : block.content?.[0]?.text ?? '')))
    .map(block => block.tool_use_id);
}
