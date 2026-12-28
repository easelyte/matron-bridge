import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPublishRedactor } from '../lib/redact.js';
import { createAgentChatHandlers } from '../lib/agent-chat.js';
import { createTrackerLinkChecker } from '../lib/tracker-link-check.js';

const sample = ['demo', 'Proof', '42'].join('');
const assignment = ['password', sample].join('=');
const policy = 'patterns:\n  - name: fixture\n    regex: "demoProof[0-9]+"';
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixture(options = {}) {
  const local = vi.fn();
  const publisher = {
    identity: () => ({ deviceId: 1, name: 'demo' }),
    publishText: vi.fn(),
    upsertConvo: vi.fn(),
    fetchRoster: async () => ({ agents: [], conversations: [
      { id: 'guest', title: assignment, agent_device_id: 1 },
    ] }),
  };
  const rooms = { get: () => ({ sessionRoomId: 'owner', role: 'owner', state: 'joined', guestSessionRoomId: 'guest', guestState: 'joined' }),
    record: vi.fn(), setState: vi.fn() };
  const sessions = new Map([['owner', { roomId: 'owner', alive: true }], ['guest', { roomId: 'guest', alive: true }]]);
  const handlers = (options.make ?? createAgentChatHandlers)({
    sessions, publisher, rooms, routeLocalRoomMessage: local,
    journalConvoIdFor: session => session?.roomId,
    invites: { inviteLocal: async () => ({ kind: 'refused', reason: 'busy' }) },
    deliverLocalInvite: vi.fn(), ...options,
  });
  return { handlers, local, publisher, rooms };
}

const data = { roomId: 'owner', room_id: 'pair' };
const start = { roomId: 'owner', target_convo_id: 'guest', justification: 'review', message: 'hi' };

describe('room preflight', () => {
  it('checks a local peer title before creating the room or quoting it on refusal', async () => {
    const f = fixture();
    const res = await f.handlers.chatStart(start);
    expect(res.status).toBe(200);
    expect(JSON.stringify([f.publisher.upsertConvo.mock.calls, f.publisher.publishText.mock.calls, f.rooms.record.mock.calls])).not.toContain(sample);
    expect(f.publisher.upsertConvo.mock.calls[0][1].title).toContain('[masked]');
    expect(f.publisher.publishText.mock.calls.at(-1)[1].body).toContain('[masked]');
    expect(res.body.masked).toMatch(/secret.*masked/);
  });

  it.each(['chatStart', 'chatSend'])('refuses a masked tracker title before lookup or search in %s', async method => {
    const lookup = vi.fn(async () => ({ status: 200, data: { kind: 'item', num: 12, title: 'Ship' } }));
    const search = vi.fn();
    const check = createTrackerLinkChecker({ lookup, search, base: 'https://chat.example/u/alice' });
    const f = fixture({ checkRoomLinks: check, trackerBase: () => 'https://chat.example/u/alice' });
    const message = '[#12 ' + assignment + '](https://chat.example/u/alice/12)';
    const result = await f.handlers[method]({ ...(method === 'chatStart' ? start : data), message });
    expect(result.status).toBe(422);
    expect(result.body.error).toMatch(/link.*title|title.*link/i);
    expect(JSON.stringify(result)).not.toContain(sample);
    expect(lookup).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(f.publisher.publishText).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });

  it('refuses a slash credential in a tracker title before search or either hop', async () => {
    const base = 'https://chat.example/u/demo';
    const checkRoomLinks = vi.fn();
    const f = fixture({ checkRoomLinks, trackerBase: () => base });
    const message = '[#12 API_KEY: ' + sample + '/part review](https://chat.example/u/demo/12)';
    const result = await f.handlers.chatSend({ ...data, message });
    expect(result.status).toBe(422);
    expect(checkRoomLinks).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
    expect(f.publisher.publishText).not.toHaveBeenCalled();
  });

  it('preserves a complete tracker link after a passphrase', async () => {
    const base = 'https://chat.example/u/demo';
    const checkRoomLinks = vi.fn(async () => ({ ok: true }));
    const f = fixture({ checkRoomLinks, trackerBase: () => base });
    const link = '[#12 Ship](' + base + '/12)';
    const res = await f.handlers.chatSend({ ...data, message: 'Fix password: see ' + link });
    expect(res.status).toBe(200);
    expect(checkRoomLinks.mock.calls[0][0][0]).toContain(link);
    expect(f.local.mock.calls[0][2]).toBe(checkRoomLinks.mock.calls[0][0][0]);
  });

  it('keeps tracker validation ahead of delivery after checking the title', async () => {
    const lookup = vi.fn(async () => ({ status: 200, data: { kind: 'item', num: 12, title: 'Ship' } }));
    const search = vi.fn();
    const base = 'https://chat.example/u/alice';
    const f = fixture({ checkRoomLinks: createTrackerLinkChecker({ lookup, search, base }), trackerBase: () => base });
    const res = await f.handlers.chatSend({ ...data, message: '[#12 Review](https://chat.example/u/alice/12)\n' + assignment });
    expect(res.status).toBe(422);
    expect(lookup).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith('Review');
    expect(f.publisher.publishText).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });

  it('rejects a masked link title even when its value is a single explicit token', async () => {
    const checkRoomLinks = vi.fn();
    const base = 'https://chat.example/u/alice';
    const f = fixture({ checkRoomLinks, trackerBase: () => base });
    const res = await f.handlers.chatSend({ ...data, message: '[#12 token=' + sample + ' Ship](' + base + '/12)' });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/link.*title/);
    expect(checkRoomLinks).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });

  it('checks a clean link even when another sentence changes and sends only the checked text', async () => {
    const checkRoomLinks = vi.fn(async () => ({ ok: true }));
    const f = fixture({ checkRoomLinks, trackerBase: () => 'https://chat.example/u/alice' });
    const link = '[#12 Ship](https://chat.example/u/alice/12)';
    const res = await f.handlers.chatSend({ ...data, message: link + '\n' + assignment });
    expect(res.status).toBe(200);
    expect(checkRoomLinks).toHaveBeenCalledOnce();
    expect(checkRoomLinks.mock.calls[0][0][0]).toBe(f.local.mock.calls[0][2]);
    expect(checkRoomLinks.mock.calls[0][0][0]).toContain(link);
    expect(checkRoomLinks.mock.calls[0][0][0]).not.toContain(sample);
  });

  it('stops on a throwing guard before tracker validation', async () => {
    const checkRoomLinks = vi.fn();
    const f = fixture({ checkRoomLinks, redact: () => { throw Error(sample); } });
    const result = await f.handlers.chatSend({ ...data, message: '[#12 Ship](https://chat.example/u/alice/12)' });
    expect(result.status).toBe(503);
    expect(checkRoomLinks).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });
});

describe('configuration loaded after module import', () => {
  it.each(['valid', 'missing', 'invalid'])('loads a %s policy on first send', async kind => {
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { createAgentChatHandlers: make } = await import('../lib/agent-chat.js');
    const configPath = path.join(mkdtempSync(path.join(tmpdir(), 'room-policy-')), 'policy.yaml');
    try {
      if (kind !== 'missing') writeFileSync(configPath, kind === 'valid' ? policy : 'broken');
      vi.stubEnv('MATRON_REDACTOR_CONFIG', configPath);
      const f = fixture({ make });
      const res = await f.handlers.chatSend({ ...data, message: sample });
      if (kind === 'valid') {
        const { createClaudePublishGuard } = await import('../lib/claude-publish.js');
        expect(f.local.mock.calls[0][2]).toBe(createClaudePublishGuard().text(sample));
        expect(res.body.masked).toMatch(/secret.*masked/);
      } else {
        expect(res.status).toBe(503);
        expect(f.publisher.publishText).not.toHaveBeenCalled();
        expect(f.local).not.toHaveBeenCalled();
      }
    } finally { rmSync(path.dirname(configPath), { recursive: true, force: true }); }
  });

  it.each(['a'.repeat(262145), '🙂'.repeat(65537), 'a'.repeat(262130) + ' password=x'])('reports the checked byte limit (case %#)', async message => {
    const redact = createPublishRedactor({ configPath: '/fixture/policy', readFileSyncFn: () => policy, throwOnOversize: true, prose: true });
    const f = fixture({ redact });
    const res = await f.handlers.chatSend({ ...data, message });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too long.*262144.*bytes.*nothing was sent/i);
    expect(f.publisher.publishText).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });
});
