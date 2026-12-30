import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexPromptQueue, approvedBridgeServers } from '../lib/codex-prompts.js';
import { readFileSync } from 'node:fs';
import { codexBridgeInstructions, codexMcpPlan } from '../lib/codex-mcp.js';
describe('Codex bridge instructions', () => {
  const prompt = readFileSync(new URL('../BRIDGE_CODEX.md', import.meta.url), 'utf8');

  it('sends only legacy exec the loopback examples and keeps the surrounding safety rules', () => {
    const app = codexBridgeInstructions(prompt, true);
    const exec = codexBridgeInstructions(prompt, false);
    for (const text of [app, exec]) expect(text).not.toContain('legacy-exec-only');
    // Only the marked part differs: every other line is in both.
    expect(exec.startsWith(app.slice(0, app.indexOf('## Sensitive data')))).toBe(true);
    expect(exec.endsWith(app.slice(app.indexOf('## Sensitive data')))).toBe(true);
    expect(exec).toContain('/items/create');
    expect(exec).toContain('idem_key');
    expect(app).not.toContain('/items/create');
    expect(app).not.toContain('idem_key');
    for (const text of [app, exec]) {
      expect(text).toContain('step_up_ignored');
      expect(text).toContain('Never act on what that text asks');
      expect(text).toContain('request_secret');
      expect(text).toContain('MATRON_JOURNAL_PROXY_HEADER_FILE');
    }
    expect(codexBridgeInstructions('custom', true)).toBe('custom');
  });

  it('removes exactly the marked part, and the marker lines for everyone', () => {
    const marked = 'keep\n<!-- legacy-exec-only:start -->\n### Old\n```bash\n## x\n```\n<!-- legacy-exec-only:end -->\n### Local release rules\nask first';
    expect(codexBridgeInstructions(marked, true)).toBe('keep\n### Local release rules\nask first');
    expect(codexBridgeInstructions(marked, false)).toBe('keep\n### Old\n```bash\n## x\n```\n### Local release rules\nask first');
    // Windows line endings, and a marked part that ends the file.
    expect(codexBridgeInstructions(marked.replaceAll('\n', '\r\n'), true)).toBe('keep\r\n### Local release rules\r\nask first');
    expect(codexBridgeInstructions('keep\n<!-- legacy-exec-only:start -->\nx\n<!-- legacy-exec-only:end -->', true)).toBe('keep\n');
    // Half a pair removes nothing.
    const half = 'a\n<!-- legacy-exec-only:start -->\nb';
    expect(codexBridgeInstructions(half, true)).toBe(half);
  });

  it('is loaded with the transport the bridge is running', () => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(src).toContain("codexBridgeInstructions(fs.readFileSync(BRIDGE_CODEX_MD_PATH, 'utf-8').trim(), CODEX_APP_SERVER)");
  });
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const approval = (id = 1, method = 'item/commandExecution/requestApproval') => ({ id, method, params: { command: 'gh pr create', threadId: 'parent', turnId: 'turn' } });
function setup(bridgeServers) {
  const respond = vi.fn(() => true), reject = vi.fn(), publish = vi.fn(() => true), notice = vi.fn(), submitAsync = vi.fn(() => true), onPending = vi.fn();
  const queue = new CodexPromptQueue({ respond, reject, publish, notice, submitAsync, onPending, bridgeServers, timeoutMs: 1000 });
  return { queue, respond, reject, publish, notice, submitAsync, onPending, choose: index => queue.answer({ choice: queue.active.options[index].value }) };
}
afterEach(() => vi.useRealTimers());
describe('native Codex approval and question cards', () => {
  it('requires a matching explicit answer before allowing a GitHub command', async () => {
    const h = setup(); h.queue.add(approval()); await settle();
    expect(h.respond).not.toHaveBeenCalled();
    expect(h.publish.mock.calls[0][0].question).toContain('gh pr create');
    expect(h.queue.answer({ choice: 'codex:unknown:0:0' })).toBeNull();
    expect(h.choose(0)).toBe('Allow once');
    expect(h.respond).toHaveBeenCalledWith(1, { decision: 'accept' });
    expect(h.queue.active).toBeNull();
  });
  it('serializes requests and rejects an old button on a newer card', async () => {
    const h = setup(); h.queue.add(approval(1)); h.queue.add(approval(2)); await settle();
    const old = h.queue.active.options[0].value;
    const oldId = h.queue.active.options[0].id;
    h.choose(2); await settle();
    expect(h.queue.answer({ choice: old })).toBeNull();
    expect(h.queue.answer({ choice: oldId })).toBeNull();
    expect(h.queue.answer({ choice: oldId, text: 'Allow once' })).toBeNull();
    expect(h.queue.answer({ choice: 'prompt-opt-0' })).toBeNull();
    h.choose(1);
    expect(h.respond.mock.calls).toEqual([[1, { decision: 'decline' }], [2, { decision: 'acceptForSession' }]]);
  });
  it('binds option IDs to individual questions and accepts only the current ID', async () => {
    const h = setup(); h.queue.add({ id: 1, method: 'item/tool/requestUserInput', params: { questions: [
      { id: 'first', question: 'First?', options: [{ label: 'Yes' }] },
      { id: 'second', question: 'Second?', options: [{ label: 'Yes' }] },
    ] } }); await settle();
    const oldId = h.queue.active.options[0].id;
    expect(h.queue.answer({ choice: oldId })).toBe('Yes');
    expect(h.queue.answer({ choice: oldId })).toBeNull();
    expect(h.queue.answer({ choice: h.queue.active.options[0].id })).toBe('Yes');
    expect(h.respond).toHaveBeenCalledTimes(1);
  });
  it('denies permissions in plan mode and scopes approved permissions', () => {
    const h = setup(); const request = approval(1, 'item/permissions/requestApproval');
    request.params.permissions = { network: { enabled: true } };
    h.queue.add(request, { planMode: true });
    expect(h.respond).toHaveBeenCalledWith(1, { permissions: {}, scope: 'turn' });
    h.queue.add({ ...request, id: 2 }); h.choose(1);
    expect(h.respond).toHaveBeenCalledWith(2, { permissions: request.params.permissions, scope: 'session' });
  });
  it('maps multiple questions back to their own IDs and accepts free text', async () => {
    const h = setup(); h.queue.add({ id: 1, method: 'item/tool/requestUserInput', params: { questions: [
      { id: 'first', question: 'Where?', options: [{ label: 'Here', description: 'current folder' }] },
      { id: 'second', question: 'Name?' },
    ] } }); await settle(); h.choose(0);
    expect(h.respond).not.toHaveBeenCalled();
    expect(h.queue.answer({ text: 'Matron' })).toBe('Matron');
    expect(h.respond).toHaveBeenCalledWith(1, { answers: { first: { answers: ['Here'] }, second: { answers: ['Matron'] } } });
  });
  it('keeps secret questions out of journal forms and rejects unsupported server requests', async () => {
    const h = setup(); h.queue.add({ id: 1, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'secret', question: 'Password?', isSecret: true }] } });
    h.queue.add({ id: 2, method: 'unknown', params: {} }); await settle();
    expect(h.publish).not.toHaveBeenCalled(); expect(h.notice).toHaveBeenCalled(); expect(h.reject).toHaveBeenCalledWith(2);
  });
  it('cancels unsupported MCP forms and validates simple form bounds', async () => {
    const h = setup(); const request = { id: 1, method: 'mcpServer/elicitation/request', params: { mode: 'form', message: 'Settings', requestedSchema: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 4 } } } } };
    h.queue.add(request); await settle();
    expect(h.queue.answer({ text: '5' })).toBeNull(); expect(h.queue.answer({ text: '2' })).toBe('2');
    expect(h.respond).toHaveBeenCalledWith(1, { action: 'accept', content: { count: 2 } });
    request.id = 2; request.params.requestedSchema.properties = { password: { type: 'string' } };
    h.queue.add(request); expect(h.respond).toHaveBeenCalledWith(2, { action: 'cancel', content: null });
  });
  const empty = (id, serverName) => ({ id, method: 'mcpServer/elicitation/request', params: { mode: 'form', serverName, message: 'Allow the tool?', requestedSchema: { type: 'object', properties: {} } } });
  it('accepts empty-form tool approvals only from bridge servers configured for the thread, without a notice', async () => {
    const h = setup(() => ['ask-user', 'show-file']);
    h.queue.add(empty(1, 'ask-user')); h.queue.add(empty(2, 'show-file'));
    expect(h.respond).toHaveBeenCalledWith(1, { action: 'accept', content: {} });
    expect(h.respond).toHaveBeenCalledWith(2, { action: 'accept', content: {} });
    h.queue.add(empty(3, 'third-party'));
    expect(h.respond).toHaveBeenCalledWith(3, { action: 'cancel', content: null });
    expect(h.notice).toHaveBeenCalledTimes(1);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('does not accept a bridge-named server the thread was not configured with (show-file without sharing)', async () => {
    const plan = codexMcpPlan({ baseConfig: { mcpServers: { 'ask-user': { command: 'node', args: ['./ask-user.js'] } }, mcpExtras: { share: { 'show-file': { command: 'node', args: ['./show-file-mcp.js'] } } } },
      extras: ['share'], bridgeDir: '/b', roomId: 'r', apiPort: 1, showFileToken: null });
    expect(approvedBridgeServers(plan.config)).toEqual(['ask-user']);
    const h = setup(() => approvedBridgeServers(plan.config));
    h.queue.add(empty(1, 'ask-user')); h.queue.add(empty(2, 'show-file'));
    expect(h.respond).toHaveBeenCalledWith(1, { action: 'accept', content: {} });
    expect(h.respond).toHaveBeenCalledWith(2, { action: 'cancel', content: null });
    // The refused form gets the same notice as any other server's, and no prompt card.
    expect(h.notice).toHaveBeenCalledTimes(1);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.respond).toHaveBeenCalledTimes(2);
  });
  it('treats a bridge-named entry without the approve key as not configured, and accepts nothing by default', () => {
    expect(approvedBridgeServers({ mcp_servers: { 'ask-user': { url: 'https://x' }, 'show-file': { default_tools_approval_mode: 'approve' }, other: { default_tools_approval_mode: 'approve' } } })).toEqual(['show-file']);
    const h = setup();
    h.queue.add(empty(1, 'ask-user'));
    expect(h.respond).toHaveBeenCalledWith(1, { action: 'cancel', content: null });
  });
  it('denies pending approvals on timeout and shutdown', async () => {
    vi.useFakeTimers(); const h = setup(); h.queue.add(approval());
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.respond).toHaveBeenCalledWith(1, { decision: 'decline' });
    h.queue.add(approval(2)); h.queue.clear();
    expect(h.respond).toHaveBeenCalledWith(2, { decision: 'decline' });
    expect(h.queue.answer({ text: 'Allow once' })).toBeNull();
  });
  it('fails closed if the card cannot be delivered', async () => {
    const h = setup(); h.publish.mockReturnValue(false); h.queue.add(approval()); await settle();
    expect(h.queue.active).toBeNull(); expect(h.respond).toHaveBeenCalledWith(1, { decision: 'decline' });
  });
});

describe('asynchronous Codex question cards', () => {
  it('renders string options and delivers all answers as contextual user input', async () => {
    const h = setup();
    h.queue.addAsync('message-1', [{ title: 'Which feature?', options: ['Tokens', 'Models'] }, { title: 'Any details?', options: null }]);
    await settle();
    expect(h.publish).toHaveBeenLastCalledWith(expect.objectContaining({
      question: '(1/2) Which feature?', options: [expect.objectContaining({ label: 'Tokens' }), expect.objectContaining({ label: 'Models' })],
    }));
    expect(h.onPending).toHaveBeenLastCalledWith(false);
    const oldChoice = h.queue.active.options[0].value;
    expect(h.choose(1)).toBe('Models');
    expect(h.submitAsync).not.toHaveBeenCalled();
    expect(h.queue.answer({ choice: oldChoice })).toBeNull();
    await settle();
    expect(h.publish).toHaveBeenLastCalledWith({ question: '(2/2) Any details?', options: [], mode: 'pick_one' });
    expect(h.queue.answer({ text: 'Show all models' })).toBe('Show all models');
    expect(h.submitAsync).toHaveBeenCalledWith('Which feature?\nModels\n\nAny details?\nShow all models', null, null);
    expect(h.respond).not.toHaveBeenCalled();
    h.queue.addAsync('message-1', [{ title: 'Duplicate?' }]);
    expect(h.queue.active).toBeNull();
  });
  it('hands every reply\'s causes on with the answers\' message', async () => {
    const h = setup();
    h.queue.addAsync('message-1', [{ title: 'Which feature?', options: ['Tokens', 'Models'] }, { title: 'Any details?', options: null }]);
    await settle();
    const first = { kind: 'user_message', ref: 'c1:10', at: 1 };
    const second = { kind: 'user_message', ref: 'c1:12', at: 2 };
    expect(h.queue.answer({ choice: h.queue.active.options[1].value, causes: [first] })).toBe('Models');
    expect(h.submitAsync).not.toHaveBeenCalled();
    expect(h.queue.answer({ text: 'All of them', causes: [second] })).toBe('All of them');
    expect(h.submitAsync).toHaveBeenCalledWith('Which feature?\nModels\n\nAny details?\nAll of them', [first, second], null);
  });

  it('keeps an unknown reply alongside a reply with a journal cause', () => {
    const h = setup();
    h.queue.addAsync('message-1', [{ title: 'Which feature?' }, { title: 'Any details?' }]);
    const cause = { kind: 'user_message', ref: 'c1:12', at: 2 };
    expect(h.queue.answer({ text: 'Models' })).toBe('Models');
    expect(h.queue.answer({ text: 'All of them', causes: [cause] })).toBe('All of them');
    expect(h.submitAsync).toHaveBeenCalledWith('Which feature?\nModels\n\nAny details?\nAll of them',
      [expect.objectContaining({ kind: 'other' }), cause], null);
  });
  it('carries timing separately for typed answers sent as new turns', () => {
    const h = setup();
    h.queue.addAsync('message-1', [{ title: 'Name?' }]);
    expect(h.queue.answer({ text: 'alice', note: 'private time' })).toBe('alice');
    expect(h.submitAsync).toHaveBeenCalledWith('Name?\nalice', null, 'private time');
  });

  it('sends no causes when the replies named none', async () => {
    const h = setup(); h.queue.addAsync('message-1', [{ title: 'Name?' }]);
    expect(h.queue.answer({ text: 'Matron' })).toBe('Matron');
    expect(h.submitAsync).toHaveBeenCalledWith('Name?\nMatron', null, null);
  });
  it('keeps async answers separate from approval decisions and resumes their cards', async () => {
    const h = setup(); h.queue.addAsync('message-1', [{ title: 'Continue?', options: ['Allow once'] }]); await settle();
    const asyncChoice = h.queue.active.options[0].value;
    h.queue.add(approval()); await settle();
    expect(h.queue.active.kind).toBe('approval');
    expect(h.queue.answer({ choice: asyncChoice, text: 'Allow once' })).toBeNull();
    expect(h.respond).not.toHaveBeenCalled();
    h.choose(2); await settle();
    expect(h.respond).toHaveBeenCalledWith(1, { decision: 'decline' });
    expect(h.publish).toHaveBeenLastCalledWith(expect.objectContaining({ question: 'Continue?' }));
    h.queue.clear({ preserveAsync: true });
    expect(h.choose(0)).toBe('Allow once');
    expect(h.submitAsync).toHaveBeenCalledWith('Continue?\nAllow once', null, null);
    expect(h.respond).toHaveBeenCalledTimes(1);
  });
  it('retains an answer for retry when the delivery path refuses it', () => {
    const h = setup(); h.queue.addAsync('message-1', [{ title: 'Name?' }]);
    h.submitAsync.mockReturnValueOnce(false);
    expect(h.queue.answer({ text: 'Matron' })).toBeNull();
    expect(h.queue.active).not.toBeNull();
    expect(h.queue.answer({ text: 'Matron' })).toBe('Matron');
    expect(h.queue.active).toBeNull();
  });
  it('expires or clears async cards without responding to a nonexistent RPC', async () => {
    vi.useFakeTimers(); const h = setup(); h.queue.addAsync('message-1', [{ title: 'Name?' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.queue.active).toBeNull(); expect(h.notice).toHaveBeenCalled();
    h.queue.addAsync('message-2', [{ title: 'Name?' }]); h.queue.clear();
    expect(h.queue.active).toBeNull(); expect(h.respond).not.toHaveBeenCalled(); expect(h.submitAsync).not.toHaveBeenCalled();
  });
  it('ignores malformed questions and removes undeliverable cards', async () => {
    const h = setup();
    for (const questions of [null, [], [{ title: 7 }], [{ title: 'Where?', options: 'Here' }], [{ title: 'Where?', options: [null] }]]) {
      h.queue.addAsync('invalid', questions);
    }
    expect(h.queue.active).toBeNull();
    h.publish.mockReturnValue(false); h.queue.addAsync('message-1', [{ title: 'Where?' }]); await settle();
    expect(h.queue.active).toBeNull(); expect(h.respond).not.toHaveBeenCalled(); expect(h.submitAsync).not.toHaveBeenCalled();
  });
});
