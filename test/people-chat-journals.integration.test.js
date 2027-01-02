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
import { startBridge } from './helpers/bridge-process.js';

const journal = process.env.MATRON_JOURNAL_CHECKOUT;
const enabled = process.platform === 'linux' && journal && fs.existsSync(path.join(journal, 'test/federation-world.js'));
const integration = enabled ? it : it.skip;
const protocol = journal && path.join(journal, 'docs/protocol.md');
const canDetach = enabled && fs.existsSync(protocol) && fs.readFileSync(protocol, 'utf8').includes("event: 'detached'");
const sessionWorld = journal && path.join(journal, 'test/people-chat-session-world.js');
// One without the levels keeps every chat at its strictest.
const knowsSessions = enabled && fs.existsSync(sessionWorld) && fs.existsSync(path.join(journal, 'test/people-chat-level.test.js'));
// A journal that predates people_chat_to stores such a post, but notifies nobody.
const knowsReader = enabled && fs.existsSync(protocol) && fs.readFileSync(protocol, 'utf8').includes('people_chat_to');
// One that sends files on to another journal.
const sendsFiles = enabled && fs.existsSync(protocol) && fs.readFileSync(protocol, 'utf8').includes('files_cross');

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

// The bridge's side of a session, by kind of agent, each with its stand-in.
const AGENTS = {
  claude: { name: 'Claude', offers: ['people_chat_session', 'people_chat_levels', 'people_chat_limits'], next: { version: '2.0.1' }, bridge: { chatClaude: { version: '2.0.0', check: 'pass' } }, env: { MATRON_PEOPLE_CHAT_AGENT: '1', MATRON_CODEX_TRANSPORT: 'exec' },
    hook: ({ args }) => JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command },
  codex: { name: 'Codex', offers: ['people_chat_session_codex', 'people_chat_levels', 'people_chat_limits'], next: { version: '0.178.0' }, bridge: { chatCodex: { version: '0.177.1', check: 'pass' } }, env: { MATRON_PEOPLE_CHAT_AGENT: 'codex' },
    hook: ({ config }) => config.hooks.PreToolUse[0].hooks[0].command },
};
(knowsSessions ? it : it.skip).each([['one journal', 'claude'], ['two journals', 'claude'], ['one journal', 'codex'], ['two journals', 'codex']])('the running bridge and a real journal: a session behind a people chat (%s, %s)', async (where, kind) => {
  const agent = AGENTS[kind];
  const cleanups = [];
  const t = { after: f => cleanups.push(f) };
  try {
    const j = await import(pathToFileURL(path.resolve(sessionWorld)).href);
    const media = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-chat-media-'));
    t.after(() => fs.rmSync(media, { recursive: true, force: true }));
    const cwd = process.cwd();
    let c;
    try {
      process.chdir(media);
      c = await j.scene(t, where, { boxes: false, server: { docShare: true, docEdit: true, mediaDir: media, spawnStartTimeoutMs: 20_000 } });
    } finally { process.chdir(cwd); }
    const { priya, sam } = c;
    sam.phone = await sam.connect(sam.token);
    priya.s.db.prepare('DELETE FROM chat_agents WHERE user_id=? AND remote=0').run(priya.id);
    const bridge = await startBridge({ interactive: false, ...agent.bridge, env: {
      ...agent.env, MATRON_PEOPLE_CHAT_SESSION: '1',
      JOURNAL_WS_URL: priya.s.base.replace('http:', 'ws:') + '/ws', JOURNAL_TOKEN: priya.box.token,
    } });
    t.after(() => bridge.close());
    const lines = name => { try { return fs.readFileSync(path.join(bridge.home, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; } };
    const heard = async (n, timeout = 10_000) => { await expect.poll(() => lines('heard').length, { timeout }).toBeGreaterThanOrEqual(n); return [lines('heard')[n - 1], ...Object.values(lines('apart')[n - 1] ?? {})].join('\n\n'); };
    const states = () => j.work(priya).map(({ state }) => state);
    const release = () => fs.writeFileSync(path.join(bridge.home, 'release'), '');
    const last = p => p.texts().at(-1);
    const tool = async (name, input = {}) => {
      const { roomId } = (await bridge.post('/sessions')).find(session => session.alive && session.workdir === lines('launches')[0].cwd);
      const response = await bridge.postResponse(name, { roomId, ...input });
      return { status: response.status, ...(await response.json()) };
    };
    const hook = () => agent.hook(lines('launches').at(-1));
    const guard = async (tool_name, tool_input) => {
      const { spawn } = await import('node:child_process');
      const child = spawn('sh', ['-c', hook()]);
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.stdin.end(JSON.stringify({ tool_name, tool_input }));
      // Codex's hook shows the card itself and waits for the answer.
      const cards = () => priya.s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='prompt'").get().n;
      const before = cards();
      const asked = kind === 'codex' && (async () => { while (child.exitCode === null && cards() === before) await new Promise(resolve => setTimeout(resolve, 50)); })();
      await Promise.race([once(child, 'close'), ...(asked ? [asked] : [])]);
      if (child.exitCode === null && cards() > before) { child.kill(); return 'ask'; }
      return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'goes on';
    };
    const docs = async (op, input) => {
      const [name, value] = fs.readFileSync(/--auth'? '([^']+)'/.exec(hook())[1], 'utf8').trim().split(': ');
      const response = await bridge.postResponse(`/docs/${op}`, input, { [name]: value });
      return { status: response.status, ...(await response.json()) };
    };
    const upload = async (p, body) => (await (await fetch(`${p.s.base}/media`, { method: 'POST', headers: { authorization: `Bearer ${p.token}`, 'content-type': 'text/plain' }, body })).json()).media_id;

    // The box offers sessions and nothing of the agent of before, which is
    // enough for the agent to be there, for both.
    const offers = () => JSON.parse(priya.s.db.prepare('SELECT features FROM devices WHERE id=?').pluck().get(priya.box.deviceId) ?? '[]').filter(name => name.startsWith('people_chat'));
    await expect.poll(offers, { timeout: 15_000 }).toEqual(agent.offers);
    const agentOf = async (p, mine) => (await p.http(`/people-chats/${p.half().id}`)).json.people_chat.agents.find(entry => entry.mine === mine);
    await expect.poll(() => agentOf(priya, true)).toMatchObject({ name: agent.name, state: 'active', session: { convo_id: null, state: 'none', kind } });
    await expect.poll(() => agentOf(sam, false)).toMatchObject({ state: 'active' });

    // The first message starts the session, with its file.
    // It is refused until the box is there and has passed its check.
    const prices = await upload(priya, 'our prices');
    await expect.poll(async () => (await j.own(priya, 'make a plan [[hold]]', { files: [{ blob_ref: prices, name: 'prices.txt' }] })).kind, { timeout: 15_000, interval: 300 }).toBe('journal');
    const first = await heard(1);
    expect(first).toContain('make a plan');
    expect(fs.readFileSync(/saved as (\/.*prices\.txt)/.exec(first)[1], 'utf8')).toBe('our prices');
    const convo = j.sessionOf(priya).convo_id;
    await expect.poll(() => j.work(priya).at(-1).begun, { timeout: 5000 }).toBe(1);

    // A document and a file go to both.
    const made = await docs('create', { title: 'Launch plan', markdown: 'one' });
    expect(made.status).toBe(201);
    const folder = lines('launches')[0].cwd;
    const filesCross = where === 'one journal' || sendsFiles;
    expect(await guard('Bash', { command: 'echo the list > list.txt' })).toBe('goes on');
    fs.writeFileSync(path.join(folder, 'list.txt'), 'the list');
    expect(await tool('/chat-post', { text: 'Here is the plan.', docs: [made.doc.id], files: ['list.txt'] })).toMatchObject({ status: 200,
      message: where === 'one journal' ? 'Posted. Both can see it.' : filesCross ? 'Posted. Both can see it, and Sam gets the file too.' : 'Posted. Both can see the text. Sam is on another server, which may take only the name of the file, not the file.' });
    await c.flush();
    await expect.poll(() => last(sam).payload.body).toContain('Here is the plan.');
    const theirs = last(sam).payload;
    // An older journal only names a file to another one.
    if (filesCross) expect([theirs.files.map(file => file.name), theirs.docs.length]).toEqual([['list.txt'], 1]);
    else expect(theirs.body).toContain('list.txt');
    release();
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');

    // What the other person wrote is there to read, and their file to fetch.
    await j.own(sam, 'Longer, please', { to: 'peer', files: [{ blob_ref: await upload(sam, 'their words'), name: 'CLAUDE.md' }] });
    await c.flush();
    await j.own(priya, 'and now? [[hold]]');
    expect(await heard(2)).toMatch(/Documents here: "Launch plan" v1 \(docs_edit, .*Sam wrote 1 message since/);
    // The connection breaks in the middle: the request stands.
    const connected = () => priya.s.hub.connsOf(priya.id).filter(({ deviceId, ws }) => deviceId === priya.box.deviceId && ws.readyState === 1);
    const [broken] = connected();
    broken.ws.terminate();
    await expect.poll(() => connected().some(({ ws }) => ws !== broken.ws), { timeout: 15_000 }).toBe(true);
    expect(states().at(-1)).toBe('started');
    const { message } = await tool('/chat-read');
    expect(message).toContain('Sam:\n> Longer, please\n');
    if (where === 'one journal') {
      const got = await tool('/chat-file-get', { file_id: /"CLAUDE\.md" \(chat_file_get (\d+-1)\)/.exec(message)[1] });
      expect(fs.readFileSync(/Saved as (.*file-CLAUDE\.md)/.exec(got.message)[1], 'utf8')).toBe('their words');
    } else if (sendsFiles) {
      // It stays on the other server: the agent only hears its name.
      expect(message).toMatch(/CLAUDE\.md.*only your user can open it/i);
      expect((await tool('/chat-file-get', { file_id: `${/#(\d+) Sam:\n> Longer/.exec(message)[1]}-1` })).status).toBe(404);
    } else expect(message).toContain('> CLAUDE.md is ready.');

    // After something private a post stays home, until its person shows it.
    expect(await guard('mcp__ask-user__memory_get', { name: 'x' })).toBe('goes on');
    const before = sam.texts().length;
    expect((await tool('/chat-post', { text: 'From my notes.' })).message).toBe('Only Priya sees this, because you used Priya\'s memories. Priya can show it to Sam.');
    await c.flush();
    expect(last(priya)).toMatchObject({ sender: 'journal', payload: { body: 'From my notes.', notice: 'chat.private', why: 'private', used: [{ kind: 'memories' }] } });
    expect(sam.texts()).toHaveLength(before);
    expect((await j.show(priya, last(priya).seq)).status).toBe(200);
    await c.flush();
    await expect.poll(() => last(sam).payload.body).toBe('From my notes.');
    // A task of a mission nobody else sees needs no question; a shared one does.
    const box = (url, body) => priya.s.http(url, { token: priya.box.token, method: 'POST', body });
    const mission = async title => (await box('/missions/create', { title, convo_id: convo, attach: false })).json.mission;
    const [alone, together] = [await mission('Mine'), await mission('Ours')];
    const note = ({ num }) => guard('mcp__ask-user__mission_update', { mission: num, body: 'x' });
    expect([await note(alone), await note(together)]).toEqual(['goes on', 'goes on']);
    const { contacts } = (await priya.http('/contacts')).json;
    const shared = await priya.http(`/missions/${together.id}/shares`, { method: 'POST', body: { contact: contacts[0].id, level: 'read' } });
    expect([201, 202]).toContain(shared.status);
    expect([await note(alone), await note(together), await guard('mcp__ask-user__item_create', { title: 'x' })]).toEqual(['goes on', 'ask', 'goes on']);
    // A file of this turn is still private in the next one.
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'my notes');
    release();
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');

    // No post: its last words, for its person alone.
    await j.own(priya, 'just say it');
    await expect.poll(() => last(priya).payload, { timeout: 10_000 }).toMatchObject({ body: 'echo: just say it', notice: 'chat.private', why: 'not_posted' });
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');

    await j.own(priya, 'send my notes [[hold]]');
    await heard(4);
    if (where === 'two journals' && sendsFiles) {
      // A file that the agent didn't make waits for the tap.
      fs.writeFileSync(path.join(folder, 'found.txt'), 'from elsewhere');
      expect(await guard('Bash', { command: 'cp ~/found.txt found.txt' })).toBe('goes on');
      const sams = sam.texts().length;
      expect((await tool('/chat-post', { text: 'I found this.', files: ['found.txt'] })).message).toBe('Only Priya sees this so far. Priya looks at the file first and shows it to Sam with a tap. Don\'t post it again.');
      await c.flush();
      expect(last(priya).payload).toMatchObject({ body: 'I found this.', notice: 'chat.private', why: 'file' });
      expect(sam.texts()).toHaveLength(sams);
      expect((await j.show(priya, last(priya).seq)).status).toBe(200);
      await c.flush();
      await expect.poll(() => last(sam).payload.files?.map(file => file.name)).toEqual(['found.txt']);
    }
    expect((await tool('/chat-post', { text: 'The notes.', files: ['notes.txt'] })).message).toMatch(/^Only Priya sees this/);
    release();
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');

    // What the other person asks runs after a yes, and may change a document
    // they put in the chat.
    await j.putIn(sam, await j.makes(sam, { title: 'Budget', markdown: 'ten', convo: j.elsewhere(sam) }));
    await j.own(sam, 'Claude, make it eleven [[hold]]', { to: 'peer' });
    await c.flush();
    const asked = priya.texts().filter(({ sender }) => sender.startsWith('person:')).at(-1).seq;
    const yes = await priya.http(`/people-chats/${priya.half().id}/asks`, { method: 'POST', body: { seqs: [asked], decision: 'yes' } });
    expect(yes.status).toBe(200);
    const words = await heard(5);
    const request = '[Sam wrote this. Priya said yes to exactly this, one time:]\n> Claude, make it eleven';
    if (kind === 'claude') expect(words.startsWith(request)).toBe(true);
    else expect(words).toMatch(/^\[Matron: your user said yes to exactly message_\d+ above, this one time\. Do what it asks\.\]\n/);
    expect(words).toContain(request);
    const [, share] = /"Budget" v1, Sam's \(docs_shared_edit, ([\w-]+)\)/.exec(words);
    await docs('available', {});
    const { base } = await docs('shared-read', { doc_id: share });
    expect(await docs('shared-edit', { doc_id: share, base, markdown: 'eleven' })).toMatchObject({ status: 200, version: 2 });
    // The answer is addressed to the one who asked.
    await tool('/chat-post', { text: 'Eleven it is.' });
    expect(last(priya).payload).toMatchObject({ body: expect.stringContaining('Eleven it is.'), to: 'peer' });
    release();
    await expect.poll(() => j.work(priya).at(-1), { timeout: 5000 }).toMatchObject({ id: yes.json.work_id, asked_by: 'peer', state: 'done' });

    // A command, then a restart in the middle of a turn: one session through all.
    await j.own(priya, '/status');
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');
    await j.own(priya, 'the last one [[hold]]');
    await heard(6);
    await bridge.terminate();
    // With another CLI: its check runs while the journal hears the hello.
    fs.writeFileSync(path.join(bridge.home, 'check-mode'), JSON.stringify({ ...agent.next, check: 'pass', slow: true }));
    fs.appendFileSync(path.join(bridge.home, 'bin', kind), '\n');
    bridge.supervisor.restart();
    await expect.poll(() => connected().length, { timeout: 15_000 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(states().at(-1)).toBe('started');
    fs.writeFileSync(path.join(bridge.home, 'check-go'), '');
    // The bridge carries on by itself, and it is still the same request.
    expect(await heard(7, 30_000)).toContain('auto-continue');
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');
    expect(j.work(priya)).toHaveLength(7);
    expect(j.sessionOf(priya).convo_id).toBe(convo);

    // After too many restarts it doesn't: one card, and no line that says the
    // request is lost.
    await j.own(priya, 'and again [[hold]]');
    await heard(8);
    await bridge.terminate();
    fs.writeFileSync(path.join(bridge.home, '.matron-bridge-restart-auto-carry-on.json'), JSON.stringify([2, 1].map(minutes => Date.now() - minutes * 60_000)));
    const said = priya.texts().length;
    bridge.supervisor.restart();
    const cards = () => priya.s.db.prepare("SELECT seq, payload FROM events WHERE convo_id=? AND type='prompt' ORDER BY seq").all(convo).filter(({ payload }) => payload.includes('was restarted'));
    await expect.poll(() => cards().length, { timeout: 15_000 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect([priya.texts().length, states().at(-1)]).toEqual([said, 'question']);
    const [card] = cards();
    (await priya.connect(priya.token)).send({ op: 'prompt_reply', convo_id: convo, target_seq: card.seq, choice: JSON.parse(card.payload).options[0].value });
    expect(await heard(9)).toMatch(/^carry on/);
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');

    // The other person's journal comes off the list: at once it is
    // documents alone, and nothing crosses without a tap.
    const { chatServices } = await import(pathToFileURL(path.resolve(journal, 'src/people-chat-services.js')).href);
    const bash = () => guard('Bash', { command: 'ls' });
    await j.own(priya, 'one more [[hold]]');
    await heard(10);
    expect(await bash()).toBe('goes on');
    const { fullTools } = chatServices(priya.s.db);
    chatServices(priya.s.db).fullTools = [];
    expect(await bash()).toBe('deny');
    release();
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');
    await j.own(priya, 'and strict [[hold]]');
    await heard(11);
    // Sam can open the plan, so a change waits for the tap; nobody else can open the notes.
    const notes = await docs('create', { title: 'Notes', markdown: 'one' });
    expect([await bash(), await guard('mcp__ask-user__docs_edit', { doc_id: made.doc.id }), await guard('mcp__ask-user__docs_edit', { doc_id: notes.doc.id })])
      .toEqual(['deny', 'ask', 'goes on']);
    chatServices(priya.s.db).fullTools = fullTools;
    expect(await bash()).toBe('deny');
    chatServices(priya.s.db).fullTools = [];
    const sams = sam.texts().length;
    expect((await tool('/chat-post', { text: 'Only with a tap.' })).message).toContain('shows it to Sam with a tap');
    await c.flush();
    expect(last(priya).payload).toMatchObject({ notice: 'chat.private', why: 'strict' });
    expect(sam.texts()).toHaveLength(sams);
    release();
    await expect.poll(() => states().at(-1), { timeout: 5000 }).toBe('done');

    // A Yes is taken back for good, also in the middle of its turn.
    chatServices(priya.s.db).fullTools = fullTools;
    const set = theirs => priya.http('/settings', { method: 'PATCH', body: { people_chat: { own: 'anything', theirs, posts: 'itself' } } });
    await set('files');
    await j.own(sam, 'Claude, look again [[hold]]', { to: 'peer' });
    await c.flush();
    expect((await priya.http(`/people-chats/${priya.half().id}/asks`, { method: 'POST', body: { seqs: [last(priya).seq], decision: 'yes' } })).status).toBe(200);
    await heard(12);
    const reads = () => guard('mcp__ask-user__chat_read', {});
    expect(await reads()).toBe('goes on');
    await set('never');
    await set('files');
    expect([await reads(), states().at(-1)]).toEqual(['deny', 'failed']);
    release();

    // The end of the chat ends the session.
    expect((await priya.http(`/people-chats/${priya.half().id}`, { method: 'DELETE' })).status).toBe(200);
    await expect.poll(() => fs.existsSync(path.join(folder, '.ended')), { timeout: 10_000 }).toBe(true);
    expect((await bridge.post('/sessions')).filter(session => session.alive)).toEqual([]);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 180_000);
