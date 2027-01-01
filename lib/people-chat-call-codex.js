// One tool call of Codex, in the words of the guard of a people chat
// (lib/people-chat-guard.js), from what Codex gives its hook. A call made
// inside `exec`, or by a sub-agent, comes the same way. Everything here is
// about Codex only.
import { claudeCall } from './people-chat-call-claude.js';

const text = value => (typeof value === 'string' && value ? value : null);
const RESOURCES = /^(?:list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/;

// Codex writes a server's name with underscores.
export const toolName = name => name.replace(/^mcp__(ask_user|show_file)__/, (_all, server) => `mcp__${server.replace('_', '-')}__`);

// The files a patch names.
export function patchPaths(patch) {
  return [...patch.matchAll(/^\s*\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map(([, file]) => file);
}

// Codex's own tool that draws a picture, as its hook names it.
const DRAWS = /^image_gen\W*_*imagegen$/;

// `what: 'file'`: one that is known to open or change files. Unlike Claude's
// file tools it is refused in a turn that has documents alone.
export function codexCall({ tool_name: name, tool_input: raw, cwd }) {
  if (typeof name !== 'string' || !name) return null;
  const input = raw && typeof raw === 'object' ? raw : {};
  // The bridge's own tools, and what a connector is, are the same for both.
  if (name.startsWith('mcp__')) {
    // An app of the person's account: the bridge finds out which one it is
    // (lib/people-chat-connectors-codex.js).
    const [, app] = /^mcp__codex_apps__(.+)/.exec(name) ?? [];
    return app ? { tool: 'connector', connector: app.replaceAll('_', ' '), app } : claudeCall({ tool_name: toolName(name), tool_input: input });
  }
  if (RESOURCES.test(name)) {
    const server = text(input.server)?.replaceAll('-', '_');
    const call = claudeCall({ tool_name: toolName(`mcp__${server ?? 'connector'}__read`), tool_input: {} });
    return call.tool === 'connector' ? { ...call, ...(server ? {} : { connector: '' }), reads: true } : call;
  }
  // `earlier`: it goes on from a picture of this chat that it doesn't name.
  if (DRAWS.test(name)) {
    const paths = (Array.isArray(input.referenced_image_paths) ? input.referenced_image_paths : []).filter(text);
    return { tool: 'other', cwd: text(cwd), draws: true, ...(paths.length ? { paths } : {}), ...(input.num_last_images_to_include ? { earlier: true } : {}) };
  }
  if (name === 'apply_patch') return { tool: 'other', cwd: text(cwd), what: 'file', writes: true, paths: patchPaths(text(input.command) ?? '') };
  return { tool: 'other', cwd: text(cwd), ...(name === 'view_image' ? { what: 'file' } : {}), ...(text(input.path) ? { paths: [input.path] } : {}), ...(text(input.command) ? { command: input.command } : {}) };
}

// The step an item of Codex shows, when the guard's hook is asked about steps
// of its kind. Not among them: Codex's own web search, JavaScript in `exec`,
// what is typed into a running command, and a command of the person's own.
const HOOKED = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'imageView']);
const UNHOOKED_SOURCES = new Set(['userShell', 'unifiedExecInteraction']);
export const ranStep = item => (HOOKED.has(item?.type) && !UNHOOKED_SOURCES.has(item.source) ? [item.id] : []);
