import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { startBridge } from './helpers/bridge-process.js';

const script = fileURLToPath(new URL('./support/fake-codex.mjs', import.meta.url));
let bridge, dir;
afterEach(async () => {
  await bridge?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform !== 'linux')('asks for the sign-in in For you, and offers the agent once the tap led to a working one', async () => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sign-in-bridge-'));
  fs.writeFileSync(path.join(dir, 'behaviour.json'), '{"signIn":true}');
  fs.writeFileSync(path.join(dir, 'codex'), `#!/bin/sh\nexec '${process.execPath}' '${script}' '${dir}' "$@"\n`, { mode: 0o700 });
  const requests = [];
  bridge = await startBridge({
    // Its own temporary folder holds the stand-in for Codex.
    confine: false, env: { MATRON_PEOPLE_CHAT_AGENT: 'codex', PATH: `${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    journalRequest(req, res) {
      if (req.url === '/items/it_sign_in') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ item: { id: 'it_sign_in', num: 1, state: 'open', awaiting: 'user' } }));
        return true;
      }
      if (req.method !== 'POST' || !req.url.startsWith('/items')) return false;
      let raw = '';
      req.on('data', chunk => { raw += chunk; }).on('end', () => {
        requests.push({ url: req.url, ...JSON.parse(raw) });
        res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ item: { id: 'it_sign_in', num: 1 } }));
      });
      return true;
    },
  });
  const cards = () => requests.filter(request => request.title === 'Sign in the agent for your chats with people');
  await vi.waitFor(() => expect(cards()).toHaveLength(1), 10_000);
  expect(cards()[0]).toMatchObject({ private: true, convo_id: 'harness-control', actions: ['Sign in'] });
  const features = () => bridge.frames.filter(frame => frame.features).at(-1).features;
  const offered = () => features().includes('people_chat_codex');
  expect(offered()).toBe(false);
  expect(features()).toContain('people_chat_signed_out');
  expect(features()).not.toContain('people_chat');

  // The journal's start for a chat is refused with the same reason.
  const start = id => bridge.sendFrame({ kind: 'rpc', request: { request_id: id, from_device_id: 0, method: 'start', params: { people_chat: {
    link_id: 'pr_sample', agent_ref: 'a_sample', convo_id: 'pchat_sample', person: 'harness', peer_label: 'priya',
  } } } });
  const response = id => bridge.frames.find(frame => frame.op === 'agent_response' && frame.request_id === id);
  start('unsigned');
  await vi.waitFor(() => expect(response('unsigned')).toBeTruthy(), 5000);
  expect(response('unsigned')).toMatchObject({ ok: false, error: { code: 'signed_out' } });

  // The bridge has to have read the answer that names the card.
  await vi.waitFor(() => expect(bridge.output).toContain('people chat sign-in with a card'), 5000);
  const tap = { item_id: 'it_sign_in', num: 1, kind: 'question', title: 'Sign in the agent for your chats with people', action: 'commented', by: 'user', awaiting: 'agent', comment: { id: 'c1', body: 'Sign in', action: 'Sign in', attachments: [] } };
  bridge.sendFrame({ convo_id: 'harness-control', type: 'item', sender: 'person:priya', payload: tap });
  bridge.sendFrame({ convo_id: 'harness-control', type: 'item', payload: tap });
  await vi.waitFor(() => expect(requests.at(-1).url).toBe('/items/it_sign_in/close'), 20_000);
  const comments = requests.filter(request => request.url === '/items/it_sign_in/comments');
  expect(comments).toHaveLength(1);
  expect(comments[0].body).toContain('**ABCD-1234**');
  await vi.waitFor(() => expect(offered()).toBe(true), 5000);
  expect(features()).not.toContain('people_chat_signed_out');
  expect(cards()).toHaveLength(1);
}, 60_000);
