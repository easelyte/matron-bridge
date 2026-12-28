import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

let bridge, client, transport;
const requests = [];

beforeAll(async () => {
  bridge = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ path: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // A label of "unfiled" stands for a request whose tracker item failed.
      const unfiled = body.label === 'unfiled' ? { itemNum: null, itemError: 'journal unreachable' } : { itemNum: 120 };
      res.end(JSON.stringify({ secretId: 'fixture-secret-request', ...unfiled, ...(body.linkFile ? { linkFile: '/tmp/secrets/fixture.link' } : {}) }));
    });
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../ask-user.js', import.meta.url))],
    env: { BRIDGE_API_URL: `http://127.0.0.1:${bridge.address().port}`, BRIDGE_ROOM_ID: 'room-fixture' },
    stderr: 'pipe',
  });
  client = new Client({ name: 'secret-context-test', version: '1.0.0' });
  await client.connect(transport);
});

afterAll(async () => {
  await client?.close();
  bridge?.close();
});

describe('request_secret MCP contract', () => {
  it('requires context in the advertised schema and forwards a valid explanation', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((entry) => entry.name === 'request_secret');
    expect(tool.inputSchema.required).toContain('context');
    expect(tool.inputSchema.properties).not.toHaveProperty('convoId');
    expect(tool.inputSchema.properties).not.toHaveProperty('origin');
    const context = 'For the staging release: Workers Scripts Edit on the staging account, to deploy the fix.';
    const result = await client.callTool({ name: 'request_secret', arguments: { label: 'Deployment token', context, multiline: true } });
    expect(result.isError).not.toBe(true);
    expect(requests.at(-1)).toEqual({ path: '/secret', body: { label: 'Deployment token', context, roomId: 'room-fixture', multiline: true } });
  });

  it('does not forward caller-supplied conversation, URL or room overrides', async () => {
    const context = 'For the staging release; worker edits on staging only.';
    const result = await client.callTool({ name: 'request_secret', arguments: {
      label: 'token', context, convoId: 'forged-conversation', origin: 'https://untrusted.example', roomId: 'forged-room',
    } });
    expect(result.isError).not.toBe(true);
    expect(requests.at(-1)).toEqual({ path: '/secret', body: { label: 'token', context, roomId: 'room-fixture', multiline: false } });
  });

  it.each([undefined, '', ' \n ', 'x'.repeat(2001)])('rejects absent or invalid context without calling the bridge: %j', async (context) => {
    const count = requests.length;
    const result = await client.callTool({ name: 'request_secret', arguments: { label: 'Deployment token', ...(context === undefined ? {} : { context }) } });
    expect(result.isError).toBe(true);
    expect(requests.length).toBe(count);
  });

  it('asks for a link file only when link_file is true, and names the file it got back', async () => {
    const context = 'For a delivery script: a DNS token for certbot renewals.';
    const result = await client.callTool({ name: 'request_secret', arguments: { label: 'DNS token', context, link_file: true } });
    expect(requests.at(-1).body).toEqual({ label: 'DNS token', context, roomId: 'room-fixture', multiline: false, linkFile: true });
    const text = result.content[0].text;
    expect(text).toContain('/tmp/secrets/fixture.link');
    expect(text).toMatch(/pass that path/);
    expect(text).toMatch(/never print/i);
    expect(text).toMatch(/user was shown no link/);
    await client.callTool({ name: 'request_secret', arguments: { label: 'DNS token', context, link_file: false } });
    expect(requests.at(-1).body).not.toHaveProperty('linkFile');
  });

  it('names the fallback that exists when the tracker item could not be filed', async () => {
    const context = 'For a delivery script: a DNS token for certbot renewals.';
    const tool = await client.callTool({ name: 'request_secret', arguments: { label: 'unfiled', context, link_file: true } });
    expect(tool.content[0].text).toContain('could not be filed (journal unreachable)');
    expect(tool.content[0].text).toContain('the form still works through the link file');
    expect(tool.content[0].text).not.toContain('chat link');
    const plain = await client.callTool({ name: 'request_secret', arguments: { label: 'unfiled', context } });
    expect(plain.content[0].text).toContain('the chat link still works');
  });
});
