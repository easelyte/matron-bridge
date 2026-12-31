// One tool call of Claude, in the words of the guard of a people chat
// (lib/people-chat-guard.js). Everything here is about Claude only.
import path from 'node:path';
import { isGatedMcpTool } from './permission-prompt.js';

const OWN = /^mcp__ask[-_]user__(\w+)$/;
const text = value => (typeof value === 'string' && value ? value : null);

function connectorName(tool) {
  const server = tool.slice('mcp__'.length).split('__')[0];
  return server.replace(/^claude[._]ai[ _]/i, '').replace(/^plugin_/, '').replaceAll('_', ' ').trim();
}

export function claudeCall({ tool_name: name, tool_input: raw, cwd }) {
  if (typeof name !== 'string' || !name) return null;
  const input = raw && typeof raw === 'object' ? raw : {};
  if (isGatedMcpTool(name)) return { tool: 'connector', connector: connectorName(name) };
  const [, own] = OWN.exec(name) ?? [];
  if (own) {
    // docs_read goes on at a cursor, which names the document as well.
    const doc = text(input.doc_id) ?? (own === 'docs_read' ? text(input.cursor)?.split(':')[0] : null);
    return { tool: own, ...(doc ? { doc } : {}), ...(own === 'send_attachment' && input.chat_room_id ? { room: true } : {}) };
  }
  if (name.startsWith('mcp__')) return { tool: name };
  const searches = name === 'Glob' || name === 'Grep';
  const paths = [input.file_path, input.notebook_path, input.path, name === 'Glob' && text(input.pattern) && (/^[~/$]/.test(input.pattern) ? input.pattern : path.join(input.path ?? '', input.pattern))].filter(text);
  return {
    tool: 'other', cwd: text(cwd), ...(paths.length ? { paths } : {}), ...(searches ? { searches } : {}),
    ...(text(input.command) ? { command: input.command } : {}),
  };
}
