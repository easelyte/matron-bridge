import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { OUTBOUND_MASKED, OUTBOUND_BLOCKED } from '../lib/outbound-redaction.js';

let bridge, client, status = 200, response = {};
beforeAll(async () => {
  bridge = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  client = new Client({ name: 'outbound-fixture', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../ask-user.js', import.meta.url))], stderr: 'pipe',
    env: { BRIDGE_API_URL: `http://127.0.0.1:${bridge.address().port}`, BRIDGE_ROOM_ID: 'session-fixture' },
  }));
});
afterAll(async () => {
  await client?.close();
  await new Promise((resolve) => bridge ? bridge.close(resolve) : resolve());
});
const cases = [
  ['agent_chat_start', { target_convo_id: 'convo-fixture', justification: 'Discuss', message: 'Hello' }],
  ['agent_chat_send', { room_id: 'room-fixture', message: 'Hello' }],
  ['agent_chat_invite', { room_id: 'room-fixture', target_convo_id: 'convo-fixture', justification: 'Discuss' }],
  ['agent_chat_join', { room_id: 'room-fixture', justification: 'Discuss' }],
  ['agent_chat_refuse', { room_id: 'room-fixture', reason: 'Busy' }],
  ['agent_chat_mute', { room_id: 'room-fixture', reason: 'Busy' }],
  ['agent_chat_unmute', { room_id: 'room-fixture' }],
  ['agent_chat_leave', { room_id: 'room-fixture', reason: 'Done' }],
  ['send_attachment', { path: 'fixture.txt', chat_room_id: 'room-fixture', caption: 'Fixture' }],
  ['foreign_notice', { title: 'Fixture', text: 'Hello' }],
  ['foreign_notice_review', { asking: 'Fixture', actions: [{ label: 'Reply', does: 'Reply in the room' }] }],
  ['foreign_action_request', { tool_name: 'Bash', tool_input: { command: 'pwd' }, why: 'Check' }],
  ['mission_share', { contact: 'alice', level: 'owner', brief: 'Fixture' }],
  ['item_create', { kind: 'task', title: 'Fixture' }],
  ['item_comment', { id: 'it_fixture', body: 'Fixture' }],
  ['item_close', { id: 'it_fixture', resolution: 'done', comment: 'Fixture' }],
  ['item_reopen', { id: 'it_fixture', comment: 'Fixture' }],
  ['milestone_post', { kind: 'progress', title: 'Fixture' }],
  ['mission_status', { status: 'Fixture' }],
  ['project_create', { title: 'Fixture' }],
  ['project_update', { num: 1, title: 'Fixture' }],
  ['project_status', { num: 1, status: 'Fixture' }],
  ['project_close', { num: 1, summary: 'Fixture' }],
  ['agent_session_start', { device_id: 2, workdir: '/workspace', task: 'Fixture', topic: 'Fixture' }],
  ...['item_create', 'item_comment', 'item_close', 'item_reopen', 'milestone_post', 'mission_status'].map((name) => [name,
    { shared_by: 'alice', mission: 1, id: 'it_fixture', kind: name === 'milestone_post' ? 'progress' : 'task', title: 'Fixture', body: 'Fixture', resolution: 'done', status: 'Fixture' }]),
];
describe('the MCP caller sees redaction outcomes', () => {
  it.each(cases)('%s reports masking in its actual tool response', async (name, args) => {
    status = 200;
    response = { ok: true, redacted: true, note: OUTBOUND_MASKED, room_id: 'room-fixture',
      item: { id: 'it_fixture', num: 1, title: 'Fixture', kind: 'task' },
      mission: { num: 1, title: 'Fixture' }, milestone: { num: 2 },
      project: { num: 1, title: 'Fixture' }, spawn_id: 'spawn-fixture',
      status: name === 'send_attachment' ? 'queued' : 'accepted', name: 'fixture.txt', size: 7,
    };
    const result = await client.callTool({ name, arguments: args });
    expect(result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')).toContain(OUTBOUND_MASKED);
  });
  it('keeps the masking notice when chat_send returns a reply', async () => {
    status = 200;
    response = { ok: true, redacted: true, note: OUTBOUND_MASKED, reply: { from: 'box-b', body: 'Received' } };
    const result = await client.callTool({ name: 'agent_chat_send', arguments: { room_id: 'room-fixture', message: 'Hello', wait_seconds: 1 } });
    expect(result.content[0].text).toContain('Received');
    expect(result.content[0].text).toContain(OUTBOUND_MASKED);
  });
  it.each(cases)('%s explains that nothing was sent on failure', async (name, args) => {
    status = 503;
    response = { error: OUTBOUND_BLOCKED };
    const result = await client.callTool({ name, arguments: args });
    expect(result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')).toContain(OUTBOUND_BLOCKED);
  });
});
