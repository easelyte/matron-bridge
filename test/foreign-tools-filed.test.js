import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// What an agent is told after foreign_notice and foreign_action_request, from
// the real tools over MCP: "filed" only when the bridge names the item.
let bridge, client;
let answer = { status: 200, body: '{}' };

beforeAll(async () => {
  bridge = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(answer.status, { 'Content-Type': 'application/json' }); res.end(answer.body); });
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  client = new Client({ name: 'foreign-tools-filed-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../ask-user.js', import.meta.url))],
    env: { BRIDGE_API_URL: `http://127.0.0.1:${bridge.address().port}`, BRIDGE_ROOM_ID: 'room-fixture' },
    stderr: 'pipe',
  }));
});
afterAll(async () => { await client?.close(); bridge?.close(); });

const TOOLS = {
  foreign_notice: { title: 'PRs', text: 'Sixty of them.' },
  foreign_action_request: { tool_name: 'Bash', tool_input: { command: 'ls' }, why: 'they asked' },
};
const call = async (name, body, status = 200) => {
  answer = { status, body: typeof body === 'string' ? body : JSON.stringify(body) };
  const r = await client.callTool({ name, arguments: TOOLS[name] });
  return { text: r.content[0].text, isError: r.isError === true };
};

describe.each(Object.keys(TOOLS))('%s', (name) => {
  it('says filed when the bridge names the item', async () => {
    expect(await call(name, { ok: true, item: 'it_41', note: 'Noted.' })).toEqual({ text: expect.stringMatching(/^Filed it_41.*Noted\.$/), isError: false });
  });
  it.each(['', '{}', { ok: true }, { ok: false, item: 'it_41' }, { ok: true, item: {} }, { ok: true, item: '' }, { ok: true, item: ' ' }])('does not say filed on %j', async (body) => {
    const out = await call(name, body);
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/did not confirm/);
    expect(out.text).not.toMatch(/^Filed/);
  });
  it('reports a refusal', async () => {
    expect(await call(name, { error: 'no such turn' }, 409)).toEqual({ text: `${name} failed: no such turn`, isError: true });
  });
});

it('a notice the bridge skipped on purpose is not called filed, nor an error', async () => {
  expect(await call('foreign_notice', { ok: true, filed: false, note: 'Not filed: follow it here.' })).toEqual({ text: 'Not filed: follow it here.', isError: false });
});
