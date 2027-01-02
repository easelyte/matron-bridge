import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const askUser = fileURLToPath(new URL('../ask-user.js', import.meta.url));
const open = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });

// ask-user.js as a session gets it, with a bridge that answers every call.
async function tools(env, handle = () => ({})) {
  const calls = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; }).on('end', () => {
      calls.push([req.url, raw ? JSON.parse(raw) : null]);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(handle(req.url)));
    });
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [askUser], stderr: 'ignore',
    env: { PATH: process.env.PATH, BRIDGE_ROOM_ID: 'room', BRIDGE_API_URL: `http://127.0.0.1:${server.address().port}`, ...env },
  }));
  open.push(async () => { await client.close(); server.closeAllConnections(); server.close(); });
  return { client, calls, names: (await client.listTools()).tools.map(tool => tool.name) };
}

it('gives the session behind a chat its own tools, and leaves out what belongs elsewhere', async () => {
  const plain = await tools({ BRIDGE_CHAT_WORK: '1' });
  const chat = await tools({ BRIDGE_PEOPLE_CHAT_SESSION: '1' }, () => ({ message: 'Read.' }));
  const own = ['chat_file_get', 'chat_read', 'chat_post'];
  expect(plain.names.filter(name => own.includes(name))).toEqual([]);
  expect(chat.names).toEqual(expect.arrayContaining(own));
  const left = plain.names.filter(name => !chat.names.includes(name));
  expect(left.sort()).toEqual(['chat_work_answer', 'foreign_action_request', 'foreign_notice', 'foreign_notice_review']);
  const reply = await chat.client.callTool({ name: 'chat_read', arguments: { before: 7 } });
  expect(reply.content[0].text).toBe('Read.');
  expect(chat.calls.at(-1)).toEqual(['/chat-read', { before: 7, roomId: 'room' }]);
}, 30_000);

it('says that every answer goes into the chat, with what was asked for', async () => {
  const post = async env => (await (await tools({ BRIDGE_PEOPLE_CHAT_SESSION: '1', ...env })).client.listTools()).tools.find(({ name }) => name === 'chat_post');
  const { description, inputSchema } = (await post({ BRIDGE_PEOPLE_CHAT_FILES: '1' }));
  expect(description).toMatch(/every answer goes there this way\. Leave `to` out, and both people can read it.* Put in `files` what they asked you to make, a picture you generated too/);
  expect(inputSchema.properties.to.description).toContain('only_you: your user alone, when they asked for that or it would tell the other person something private');
  expect(inputSchema.properties.files.description).toContain('where a picture you generated was saved');
  // Anywhere else it is as it was.
  const plain = await post({});
  expect(plain.description).toMatch(/^Answer in the people chat this session belongs to\. Without `to` both people can read it/);
  expect(Object.keys(plain.inputSchema.properties)).toEqual(Object.keys(inputSchema.properties));
  expect(JSON.stringify(plain)).not.toMatch(/picture|something private/);
}, 30_000);

it('says how to save a document that changed meanwhile', async () => {
  const available = url => (url === '/docs/available' ? { can_use_shared: true } : {});
  const texts = async env => Object.fromEntries((await (await tools({ MATRON_BRIDGE_API_HEADER_FILE: '/none', ...env }, available)).client.listTools()).tools.map(tool => [tool.name, tool.description]));
  const [chat, plain] = [await texts({ BRIDGE_PEOPLE_CHAT_SESSION: '1' }), await texts({})];
  for (const name of ['docs_edit', 'docs_shared_edit']) {
    expect(chat[name]).toContain('up to 5 times. Never send your old text again');
    expect(plain[name]).not.toContain('5 times');
  }
  expect(chat.docs_shared_edit).not.toContain('twice');
  expect(plain.docs_shared_edit).toContain('at most twice');
}, 30_000);

it('asks about a document by its id alone, and only in a chat', async () => {
  const ask = { name: 'permission_request', arguments: { tool_name: 'mcp__ask-user__docs_edit', input: { doc_id: 'doc_1', base_version: 1, markdown: 'WORDS' } } };
  const chat = await tools({ BRIDGE_PEOPLE_CHAT_SESSION: '1' }, () => ({ behavior: 'allow' }));
  // What it asked about is what runs.
  expect(JSON.parse((await chat.client.callTool(ask)).content[0].text)).toEqual({ behavior: 'allow', updatedInput: ask.arguments.input });
  expect(chat.calls.at(-1)).toEqual(['/permission-request', { roomId: 'room', toolName: 'mcp__ask-user__docs_edit', input: { doc_id: 'doc_1' } }]);
  const plain = await tools({}, () => ({ behavior: 'allow' }));
  expect(JSON.parse((await plain.client.callTool(ask)).content[0].text).behavior).toBe('deny');
}, 30_000);
