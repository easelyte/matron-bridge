// The connectors of a Codex session behind a people chat: which one a tool of
// the person's account belongs to, and which calls they just allowed.
import { claudeCall } from './people-chat-call-claude.js';

const LIST_MS = 5000;
// The hook takes a yes within a second; Codex's own question follows at once.
const YES_MS = 10_000;

const wordsOf = value => String(value ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('_');

// Codex joins an app's name and its tool with underscores, so `google_calendar_list_events`
// doesn't say where the name ends. Codex's list of tools does. A name it doesn't
// list stays unknown, and is asked about.
export function connectorNames(codex) {
  let apps = [];
  async function read() {
    const reply = await codex.client.request('mcpServerStatus/list', { threadId: codex.threadId, serverName: 'codex_apps', detail: 'toolsAndAuthOnly' }, { timeoutMs: LIST_MS });
    const names = (reply?.data ?? []).flatMap(({ name, tools }) => (name === 'codex_apps' ? Object.values(tools ?? {}) : [])).map(tool => tool?._meta?.connector_name);
    apps = [...new Set(names)].filter(wordsOf).map(name => ({ name, words: wordsOf(name) })).sort((a, b) => b.words.length - a.words.length);
  }
  return async (call) => {
    if (typeof call?.app !== 'string') return call;
    const { app, ...unknown } = call;
    const words = wordsOf(app);
    const find = () => apps.find(entry => words.startsWith(`${entry.words}_`));
    if (!find()) await read().catch(() => {});
    const found = find();
    if (!found) return unknown;
    const { reads } = claudeCall({ tool_name: `mcp__${found.words}__${words.slice(found.words.length + 1)}`, tool_input: {} });
    return { ...unknown, connector: found.name, ...(reads ? { reads } : {}) };
  };
}

const sorted = value => JSON.stringify(value ?? {}, (_key, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner));

// Codex asks about some of these calls itself, after the hook. The person's
// yes to the card stands for that one question: the same tool with the same
// input, once. A connector can word a question of its own like Codex's.
export function allowedCalls({ now = Date.now } = {}) {
  let allowed = [];
  return {
    add(name, input) { allowed.push({ name: wordsOf(name), input: sorted(input), until: now() + YES_MS }); },
    clear() { allowed = []; },
    take({ method, params }) {
      const { codex_approval_kind: kind, tool_name: tool, tool_params: input, connector_name: app } = params?._meta ?? {};
      if (method !== 'mcpServer/elicitation/request' || kind !== 'mcp_tool_call' || Object.keys(params.requestedSchema?.properties ?? {}).length) return false;
      allowed = allowed.filter(call => call.until > now());
      const names = [[params.serverName, tool], [params.serverName, app, tool]].map(parts => wordsOf(['mcp', ...parts].join('_')));
      const at = allowed.findIndex(call => names.includes(call.name) && call.input === sorted(input));
      if (at >= 0) allowed.splice(at, 1);
      return at >= 0;
    },
  };
}
