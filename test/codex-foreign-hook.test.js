import { describe, it, expect, vi } from 'vitest';
import { decide } from '../hooks/codex-foreign-gate.mjs';
import { foreignAllowedToolNames, bridgeToolName } from '../lib/foreign-turn.js';

// hooks/codex-foreign-gate.mjs: the Codex PreToolUse hook for a turn another
// person started. A tool-name allowlist first, then the bridge's decision.
const argv = ['--port', '9802', '--room', 'room-1', '--auth', '/nonexistent'];
const call = (tool_name, tool_input = {}) => JSON.stringify({ session_id: 't', tool_name, tool_input });
const bridge = (body, ok = true) => vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }));
const isDeny = (out) => out?.hookSpecificOutput?.permissionDecision === 'deny';

describe('the allowlist', () => {
  const denied = [
    'Bash', 'apply_patch', 'spawn_agent', 'collaborationlist_agents', 'view_image', 'update_plan', 'request_user_input',
    'image_generation', 'list_mcp_resources', 'read_mcp_resource', 'mcp__codex_apps__github_create_issue', 'mcp__other__anything',
    'mcp__ask_user__permission_request', 'mcp__ask_user__contact_remove', 'mcp__ask_user__reminder_create', 'mcp__ask_user__spawn_session',
    'mcp__ask-user__agent_chat_send', // Codex never reports the hyphenated form; only its own spelling counts
    'write_stdin', 'web_search', '',
  ];
  it.each(denied)('denies %s without asking the bridge', async (name) => {
    const fetchImpl = bridge({});
    const out = await decide({ input: call(name), argv, fetchImpl });
    expect(isDeny(out)).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('allows nothing the Claude gate would not', () => {
    const allowed = foreignAllowedToolNames();
    for (const n of ['Bash', 'Write', 'Read', 'WebFetch', 'Task']) expect(allowed.has(n)).toBe(false);
    expect([...allowed].every((n) => n.startsWith('mcp__ask-user__'))).toBe(true);
    for (const t of ['agent_chat_send', 'agent_chat_read', 'foreign_notice', 'foreign_action_request', 'item_comment', 'foreign_notice_review']) {
      expect(allowed.has(`mcp__ask-user__${t}`)).toBe(true);
    }
    expect(allowed.has('mcp__ask-user__permission_request')).toBe(false);
  });
  it('maps only ask-user names', () => {
    expect(bridgeToolName('mcp__ask_user__agent_chat_send')).toBe('mcp__ask-user__agent_chat_send');
    expect(bridgeToolName('mcp__other__agent_chat_send')).toBe(null);
    expect(bridgeToolName(undefined)).toBe(null);
  });
});

describe('the bridge decision', () => {
  it('asks strictly, by room, with the policy name, and lets an allowed call go on', async () => {
    const fetchImpl = bridge({});
    const out = await decide({ input: call('mcp__ask_user__agent_chat_send', { room_id: 'room-1' }), argv, fetchImpl });
    expect(out).toBe(null);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:9802/foreign-check?room=room-1&strict=1');
    expect(JSON.parse(init.body).tool_name).toBe('mcp__ask-user__agent_chat_send');
  });
  it('passes the bridge deny through', async () => {
    const d = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'wrong room' } };
    expect(await decide({ input: call('mcp__ask_user__agent_chat_send'), argv, fetchImpl: bridge(d) })).toEqual(d);
  });
  it('denies when the bridge errors, is unreachable, answers oddly, or the input is not JSON', async () => {
    expect(isDeny(await decide({ input: call('mcp__ask_user__agent_chat_send'), argv, fetchImpl: bridge({}, false) }))).toBe(true);
    expect(isDeny(await decide({ input: call('mcp__ask_user__agent_chat_send'), argv, fetchImpl: vi.fn(async () => { throw new Error('refused'); }) }))).toBe(true);
    expect(isDeny(await decide({ input: call('mcp__ask_user__agent_chat_send'), argv, fetchImpl: bridge({ something: 1 }) }))).toBe(true);
    expect(isDeny(await decide({ input: 'nope', argv, fetchImpl: bridge({}) }))).toBe(true);
  });
  it('an empty array is not an allow: only {} is', async () => {
    expect(isDeny(await decide({ input: call('mcp__ask_user__agent_chat_send'), argv, fetchImpl: bridge([]) }))).toBe(true);
  });
  it('denies without a port or room', async () => {
    const fetchImpl = bridge({});
    expect(isDeny(await decide({ input: call('mcp__ask_user__agent_chat_send'), argv: [], fetchImpl }))).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
