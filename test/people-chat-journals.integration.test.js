import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createJournalPublisher } from '../lib/journal-publisher.js';
import { createPeopleChatBridge, peopleChatFeatures } from '../lib/people-chat-bridge.js';
import { createPublishRedactor } from '../lib/redact.js';

const journal = process.env.MATRON_JOURNAL_CHECKOUT;
const enabled = process.platform === 'linux' && journal && fs.existsSync(path.join(journal, 'test/federation-world.js'));
const integration = enabled ? it : it.skip;
const protocol = journal && path.join(journal, 'docs/protocol.md');
const canDetach = enabled && fs.existsSync(protocol) && fs.readFileSync(protocol, 'utf8').includes("event: 'detached'");
// A journal that predates people_chat_to stores such a post, but notifies nobody.
const knowsReader = enabled && fs.existsSync(protocol) && fs.readFileSync(protocol, 'utf8').includes('people_chat_to');

function fakeClaude(dir) {
  const cli = path.join(dir, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const mark = name => path.join(dir, name);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.355 (Claude Code)');
  process.exit(0);
}
const arg = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const id = arg('--session-id') ?? arg('--resume');
const mcp = JSON.parse(arg('--mcp-config')).mcpServers['ask-user'];
const hook = JSON.parse(arg('--settings')).hooks.PreToolUse[0].hooks[0].command;
const check = (tool_name, tool_input) => JSON.parse(execFileSync('/bin/sh', ['-c', hook], {
  input: JSON.stringify({ session_id: id, tool_name, tool_input }), encoding: 'utf8',
})).hookSpecificOutput.permissionDecision;
const emit = event => console.log(JSON.stringify(event));
let boot = true;
async function consume(line) {
  const { text } = JSON.parse(line).message.content[0];
  if (boot) {
    boot = false;
    assert.equal(check('ToolSearch', { query: 'select:mcp__ask-user__agent_chat_read' }), 'allow');
    emit({ type: 'system', subtype: 'init', session_id: id, claude_code_version: '2.1.355',
      tools: ['ToolSearch', 'mcp__ask-user__agent_chat_send', 'mcp__ask-user__agent_chat_read',
        'mcp__ask-user__foreign_notice', 'mcp__ask-user__foreign_action_request'],
      permissionMode: 'dontAsk', plugins: [], skills: [], slash_commands: [], agents: [],
      mcp_servers: [{ name: 'ask-user', status: 'connected' }] });
  } else {
    assert.match(text, /^\\[Matron:.*sam.*priya/s);
    // Check just the latest owner's ask. Earlier text can include any of
    // these words from a completed call.
    const ask = text.split('Your person asked you:')[1].split('Since you last looked:')[0];
    if (ask.includes('deliberately fail')) throw Error('intentional test failure');
    if (ask.includes('history review')) {
      assert.ok(text.includes('history row 120'));
      assert.ok(!text.includes('history row 1»'));
      assert.ok(text.includes('earlier messages'));
      fs.writeFileSync(mark('history-seen'), '');
      while (!fs.existsSync(mark('follow-up-queued'))) await delay(20);
      emit({ type: 'result', subtype: 'success' });
      return;
    }
    if (ask.includes('after detachment')) {
      emit({ type: 'result', subtype: 'success' });
      return;
    }
    if (ask.includes('unmentioned follow-up')) {
      fs.writeFileSync(mark('follow-up-seen'), '');
      emit({ type: 'result', subtype: 'success' });
      return;
    }
    if (ask.includes('restart this turn')) {
      if (!fs.existsSync(mark('first-attempt'))) {
        fs.writeFileSync(mark('first-attempt'), '');
        await new Promise(resolve => setTimeout(resolve, 20_000));
        throw Error('bridge did not interrupt first attempt');
      }
      fs.writeFileSync(mark('resumed-attempt'), '');
      emit({ type: 'result', subtype: 'success' });
      return;
    }
    assert.ok(text.includes('peer context'));
    const room_id = text.match(/Use "([^"]+)" as room_id/)[1];
    assert.equal(check('Bash', {}), 'deny');
    assert.equal(check('mcp__ask-user__agent_chat_send', { room_id: 'fr_other' }), 'deny');
    assert.equal(check('mcp__ask-user__agent_chat_send', { room_id }), 'allow');
    const { Client } = await import(${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))});
    const { StdioClientTransport } = await import(${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/stdio.js'))});
    const client = new Client({ name: 'fake-claude', version: '1' });
    await client.connect(new StdioClientTransport({ command: mcp.command, args: mcp.args, env: mcp.env }));
    try {
      assert.equal((await client.listTools()).tools.length, 4);
      const tool = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
      assert.match(await tool('agent_chat_read', { room_id }), /peer context/);
      assert.match(await tool('agent_chat_send', { room_id, message: 'x'.repeat(16001) }), /too long/);
      assert.equal(await tool('agent_chat_send', { room_id, message: 'Hello from the agent' }), 'Sent.');
      assert.equal(await tool('agent_chat_send', { room_id, message: 'Sam asks: do you like it?', for_other_person: true }),
        ${JSON.stringify(knowsReader ? 'Sent. priya gets a notification.' : 'Sent, but priya was not notified.')});
      assert.match(await tool('foreign_notice', { text: 'Private card' }), /as a card/);
      emit({ type: 'assistant', message: { content: [{ text: 'unposted assistant sentinel' }] } });
    } finally { await client.close(); }
  }
  emit({ type: 'result', subtype: 'success' });
}
createInterface({ input: process.stdin }).on('line', line => {
  consume(line).catch(() => emit({ type: 'result', subtype: 'error', is_error: true }));
});
`, { mode: 0o700 });
  return cli;
}

integration.each(['End', 'Remove contact', 'Block contact'])(
  'two real journals deliver with the history binding and revoke the agent on %s', async (ending) => {
  const cleanups = [];
  const t = { after: f => cleanups.push(f) };
  try {
    const { world, post } = await import(pathToFileURL(path.resolve(journal, 'test/federation-world.js')).href);
    const { makeWsClient } = await import(pathToFileURL(path.resolve(journal, 'test/helpers.js')).href);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-chat-journals-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    // The journal's in-memory harness mints its disposable approval key in
    // the current directory. Keep that file with the rest of the fixtures.
    const cwd = process.cwd();
    let w;
    try {
      process.chdir(home);
      w = await world(t, { peopleChat: 'on', names: ['sam', 'priya'], hosts: ['a.test', 'b.test'] });
    } finally { process.chdir(cwd); }
    const token = path.join(home, 'token');
    fs.writeFileSync(token, 'synthetic-test-oauth', { mode: 0o600 });
    const cli = fakeClaude(home);
    const api = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let body = '';
      for await (const chunk of req) body += chunk;
      const response = await bridge.route({
        headers: req.headers, method: req.method, pathname: url.pathname, data: JSON.parse(body),
        roomQuery: url.searchParams.get('room'),
      });
      res.writeHead(response?.status ?? 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response?.body ?? {}));
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    t.after(() => { api.closeAllConnections(); return new Promise(resolve => api.close(resolve)); });
    let bridge;
    let publisher;
    let capable;
    let connected;
    const hellos = [];
    const called = [];
    async function boot() {
      capable = false;
      connected = false;
      bridge = createPeopleChatBridge({
        stateDir: home, apiPort: api.address().port, cli, idleMs: 2000,
        baseEnv: { PATH: process.env.PATH, MATRON_PEOPLE_CHAT_AGENT: '1', MATRON_PEOPLE_CHAT_TOKEN_FILE: token },
        fetchMessages: (...args) => publisher.fetchPeopleChatMessages(...args),
        op: frame => publisher.requestPeopleChat(frame), redact: createPublishRedactor(),
        onCapabilityChange: enabled => { capable = enabled; publisher.refreshFeatures(); },
      });
      const currentBridge = bridge;
      t.after(() => currentBridge.stop());
      publisher = createJournalPublisher({
        url: w.a.base.replace('http:', 'ws:') + '/ws', token: w.box.token,
        onHelloSent: () => { if (!capable) return bridge.capability(); },
        helloExtras: () => {
          capable = bridge.cachedCapability();
          hellos.push(capable);
          return { features: peopleChatFeatures(capable) };
        },
        onReconnect: () => { connected = capable; },
        onPeopleChatHello: bridge.hello,
        onPeopleChatFrame: frame => { called.push(frame); void bridge.frame(frame); },
        onRpcRequest: async request => {
          const ok = await bridge.start(request.params.people_chat);
          publisher.respondRpc({ requestId: request.request_id, toDeviceId: request.from_device_id, ok, result: {}, error: { code: 'unavailable' } });
        },
      });
      const currentPublisher = publisher;
      t.after(() => currentPublisher.close());
      await expect.poll(() => connected, { timeout: 5000 }).toBe(true);
    }
    await boot();
    expect(hellos.slice(0, 2)).toEqual([false, true]);
    const invite = await w.phones.sam('/people-chats', post({ contact: 'priya@b.test', body: 'Hello' }));
    expect(invite.status).toBe(201);
    const chat = invite.json.people_chat;
    await w.settle();
    const [guest] = (await w.phones.priya('/people-chats')).json.people_chats;
    expect((await w.phones.priya(`/people-chats/${guest.id}/answer`, post({ decision: 'open' }))).status).toBe(200);
    await w.settle();
    const sam = await makeWsClient(w.a.base, { token: w.tokens.sam });
    const priya = await makeWsClient(w.b.base, { token: w.tokens.priya });
    t.after(() => sam.close());
    t.after(() => priya.close());
    const ref = w.a.db.prepare('SELECT agent_ref FROM chat_agents WHERE remote=0').get().agent_ref;
    const mention = body => sam.send({ op: 'send', convo_id: chat.convo_id, payload: { body, mentions: [{ kind: 'agent', ref, start: 0, len: 6 }] } });
    priya.send({ op: 'send', convo_id: guest.convo_id, payload: { body: 'peer context' } });
    await expect.poll(async () => { await w.settle(); return sam.frames.some(f => f.payload?.body === 'peer context'); }).toBe(true);
    mention('@Agent please reply');
    await sam.waitFor(frame => frame.payload?.notice === 'chat.answered', 10_000);
    await expect.poll(async () => {
      await w.settle();
      return priya.frames.find(f => f.payload?.body === 'Hello from the agent')?.payload?.via;
    }).toBe('agent');
    const log = w.a.db.prepare('SELECT agent_convo_id FROM chat_agents WHERE remote=0').get().agent_convo_id;
    const entries = (await w.phones.sam(`/convo/${log}/messages`)).json.events;
    expect(entries.some(frame => frame.payload?.notice === 'chat.card')).toBe(true);
    expect(entries.every(frame => frame.sender === 'journal')).toBe(true);
    expect(JSON.stringify([...sam.frames, ...priya.frames])).not.toContain('unposted assistant sentinel');
    expect(JSON.stringify((await w.aliceBox('/roster')).json)).not.toContain(chat.convo_id);
    if (ending === 'End') {
      const cursor = () => w.a.db.prepare('SELECT turn_seq FROM chat_agents WHERE remote=0').get().turn_seq;
      const send = async (body, addressed = false) => {
        if (addressed) mention(body);
        else sam.send({ op: 'send', convo_id: chat.convo_id, payload: { body } });
        return sam.waitFor(frame => frame.sender === 'user:sam' && frame.payload?.body === body);
      };
      const failed = await send('@Agent deliberately fail', true);
      await sam.waitFor(frame => frame.payload?.notice === 'chat.failed');
      expect(cursor()).toBeLessThan(failed.seq);
      expect(sam.frames.filter(frame => frame.payload?.notice === 'chat.failed')).toHaveLength(1);
      for (let n = 1; n <= 120; n++) await send(`history row ${n}`);
      await send('@Agent history review', true);
      await expect.poll(() => fs.existsSync(path.join(home, 'history-seen')), { timeout: 5000 }).toBe(true);
      const followUp = await send('unmentioned follow-up');
      await expect.poll(() => called.some(frame => frame.call_seq === followUp.seq)).toBe(true);
      fs.writeFileSync(path.join(home, 'follow-up-queued'), '');
      await expect.poll(cursor, { timeout: 5000 }).toBe(followUp.seq);
      expect(fs.existsSync(path.join(home, 'follow-up-seen'))).toBe(true);
      const restart = await send('@Agent restart this turn', true);
      await expect.poll(() => fs.existsSync(path.join(home, 'first-attempt')), { timeout: 5000 }).toBe(true);
      await bridge.stop();
      publisher.close();
      const beforeRestart = hellos.length;
      await boot();
      expect(hellos.slice(beforeRestart)).toEqual([true]);
      await expect.poll(cursor, { timeout: 5000 }).toBe(restart.seq);
      expect(fs.existsSync(path.join(home, 'resumed-attempt'))).toBe(true);
      if (canDetach) {
        const previous = bridge.binding(chat.id);
        const protect = w.a.db.prepare('UPDATE devices SET protected=? WHERE id=?');
        protect.run(1, w.box.deviceId);
        await send('@Agent on an ineligible box', true);
        await expect.poll(() => called.some(frame => frame.event === 'detached')).toBe(true);
        await expect.poll(() => bridge.binding(chat.id)).toBeUndefined();
        expect(fs.existsSync(path.join(previous.folder, 'ended'))).toBe(true);
        protect.run(0, w.box.deviceId);
        const reattached = await send('@Agent after detachment', true);
        await expect.poll(cursor, { timeout: 5000 }).toBe(reattached.seq);
        expect(bridge.binding(chat.id).sessionId).not.toBe(previous.sessionId);
      }
    }
    const { contacts } = (await w.phones.sam('/contacts')).json;
    const contact = contacts.find(entry => entry.address === 'priya@b.test');
    const ended = ending === 'End'
      ? await w.phones.sam(`/people-chats/${chat.id}`, { method: 'DELETE' })
      : ending === 'Remove contact' ? await w.phones.sam(`/contacts/${contact.id}`, { method: 'DELETE' })
        : await w.phones.sam(`/contacts/${contact.id}/block`, post({}));
    expect(ended.status).toBe(200);
    await expect.poll(() => fs.existsSync(path.join(bridge.binding(chat.id).folder, 'ended'))).toBe(true);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 30_000);
