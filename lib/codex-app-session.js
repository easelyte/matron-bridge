import { EventEmitter } from 'node:events';
import { CodexRpcClient } from './codex-rpc.js';
import { normalizeCodexSandbox, normalizeCodexNetworkAccess, codexDocFallbacks } from './codex-session.js';
import { codexProviderId, codexProviderOverrides, restrictedModelRefusal } from './codex-providers.js';

export function codexInput(blocks = []) {
  return blocks.flatMap(block => {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      return [{ type: 'text', text: block.text }];
    }
    if (block?.type === 'image' && block.source?.type === 'base64'
        && /^image\/(png|jpeg|webp|gif)$/.test(block.source.media_type)
        && typeof block.source.data === 'string') {
      return [{ type: 'image', url: `data:${block.source.media_type};base64,${block.source.data}` }];
    }
    return [];
  });
}

// What came with the words but isn't them: Codex takes no skill or app from it.
// `own`: the bridge wrote it, with nothing of anybody else in it.
const codexContext = blocks => {
  const found = blocks.filter(block => block?.type === 'context');
  return found.length ? { additionalContext: Object.fromEntries(found.map(({ name, text, own }) => [name, { value: text, kind: own ? 'application' : 'untrusted' }])) } : {};
};

export function codexItem(item = {}) {
  const types = { agentMessage: 'agent_message', commandExecution: 'command_execution',
    fileChange: 'file_change', mcpToolCall: 'mcp_tool_call', webSearch: 'web_search' };
  return { ...item, type: types[item.type] || item.type,
    ...(item.aggregatedOutput != null ? { aggregated_output: item.aggregatedOutput } : {}),
    ...(item.exitCode != null ? { exit_code: item.exitCode } : {}) };
}

const PLAN_INSTRUCTIONS = '\n\nMatron plan mode is active. Investigate and produce an implementation plan. Do not change files or perform external writes. End with the proposed plan and wait for the user to choose Build in Matron.';
const count = value => Number.isFinite(value) && value >= 0 ? value : 0;

export function codexPlanConfig(config = {}, defaults = {}) {
  const browser = { ...defaults.browser_use, ...config.browser_use };
  const computer = { ...defaults.computer_use, ...config.computer_use };
  return { ...config,
    mcp_servers: Object.fromEntries(Object.entries({ ...defaults.mcp_servers, ...config.mcp_servers })
      .map(([name, server]) => [name, { ...server, enabled: false }])),
    plugins: Object.fromEntries(Object.entries({ ...defaults.plugins, ...config.plugins })
      .map(([name, plugin]) => [name, { ...plugin, enabled: false }])),
    'features.apps': false, 'features.hooks': false,
    browser_use: { ...browser, default_origin_policy: { access: 'deny', uploads: 'deny', downloads: 'deny', full_cdp_access: 'deny' },
      origins: Object.fromEntries(Object.entries(browser.origins || {}).map(([origin, policy]) => [origin,
        { ...policy, access: 'deny', uploads: 'deny', downloads: 'deny', full_cdp_access: 'deny' }])) },
    computer_use: { ...computer, default_app_access: 'deny', macos: { ...computer.macos,
      bundle_ids: Object.fromEntries(Object.keys(computer.macos?.bundle_ids || {}).map(id => [id, 'deny'])) } },
  };
}

// Thrown by ensureThread when the resolved model may not run this session or
// turn (lib/codex-providers.js restrictedModelRefusal).
export class RestrictedModelError extends Error {}

const WRITER_WAIT_MS = 500;

// Thrown by a profile's config() when no turn may start now.
export class TurnRefusedError extends Error {}

export class CodexAppServerSession extends EventEmitter {
  // `profile`: the ways of a session of its own kind
  // (lib/people-chat-session-codex.js). Before every turn of its own person,
  // `config({rpc, limited, config})` answers what the thread is built with
  // (another answer builds it again), and `verify({rpc, threadId, limited})` a
  // problem, or null: then no turn starts, and `turn-refused` says why.
  // `limited`: what send() was given. `limitedWords`: what a limited turn is
  // told after its own words. `command()`: the CLI to run.
  // `writerWaits`: how often to try again while another Codex has the thread.
  constructor({ cwd, threadId = null, threadProvider = undefined, model = null, effort = null, sandbox = 'workspace-write',
    networkAccess = null, developerInstructions = '', config = {}, env = process.env,
    clientFactory = options => new CodexRpcClient(options),
    command = 'codex', spawnImpl, approvalPolicy = null, coordinator = false, profile = null } = {}) {
    super();
    Object.assign(this, { cwd, threadId, model, effort, developerInstructions, config, env, clientFactory,
      command, spawnImpl, approvalPolicy, coordinator: coordinator === true, profile });
    // The provider a resumed thread was built with: a thread is bound to it, so
    // a model switch that changes provider before the first turn (e.g. after a
    // restart) must start fresh rather than resume across providers. The bridge
    // persists it per thread and passes it back on resume, so a switch-then-
    // restart (new model persisted against the old thread) still starts fresh.
    // Legacy records predating the stored field have no provider to pass: fall
    // back to inferring it from the resumed model. Undefined for a brand-new
    // session (no thread yet).
    this.threadProvider = threadProvider !== undefined
      ? threadProvider
      : (threadId ? codexProviderId(model) : undefined);
    this.sandbox = normalizeCodexSandbox(sandbox);
    this.approvalPolicy = approvalPolicy ?? (this.sandbox === 'danger-full-access' ? 'never' : 'on-request');
    this.networkAccess = normalizeCodexNetworkAccess(networkAccess);
    this.transport = 'app-server';
    this.alive = true;
    this.busy = false;
    this.lastError = null;
    this.client = null;
    this.turnId = null;
    this.operation = null;
    this.planMode = false;
    this.threadReady = null;
    this.threadSignature = null;
    this.usage = null;
    this.childThreads = new Set();
    this.finishedTurns = new Set();
    // A turn another person started runs in a thread of its own (send() with
    // a guest, lib/codex-foreign-gate.js). While it does, threadId is that
    // thread's and the user's thread is kept here until the turn ends.
    this.userThread = null;
    this.guestGate = null;
    this.guestSeq = 0;
  }

  // True while a turn another person started is running.
  get guestActive() { return !!this.userThread; }

  get child() { return this.client?.child || null; }

  connection() {
    if (!this.alive) throw new Error('Codex session is stopped.');
    if (this.client && !this.client.closed) return this.client;
    const client = this.clientFactory({ cwd: this.cwd, env: this.env, command: this.profile?.command?.() ?? this.command, spawnImpl: this.spawnImpl });
    this.client = client;
    this.finishedTurns.clear();
    this.threadSignature = null;
    this.threadReady = null;
    client.on('spawn', child => { if (this.client === client) this.emit('server-spawn', child); });
    client.on('notification', event => { if (this.client === client && this.alive) this.notification(event); });
    client.on('request', request => {
      if (this.client === client && this.alive) this.emit('request', request);
    });
    client.on('disconnect', error => {
      if (this.client !== client) return;
      this.threadSignature = null;
      this.threadReady = null;
      this.emit('requests-cleared');
      this.emit('connection-reset');
      if (this.operation) this.finish({ error });
      else if (this.alive) this.emit('notice', error.message);
    });
    return client;
  }

  async rpc(method, params = {}, options) {
    const client = this.connection();
    await client.connect();
    return client.request(method, params, options);
  }

  async ensureThread(settings = { model: this.model, effort: this.effort, planMode: this.planMode }) {
    const extra = this.profile && !settings.guest ? await this.profile.config({ rpc: (method, params) => this.rpc(method, params), limited: settings.limited === true, config: this.config }) : null;
    this.connection(); // invalidate cached thread state after a disconnect
    while (this.threadReady) await this.threadReady;
    // A guest turn always gets a new thread (and so a new connection), and
    // the next ordinary turn rebuilds the user's: never a shared signature.
    const signature = JSON.stringify([settings.model, settings.effort, settings.planMode, this.approvalPolicy,
      this.sandbox, this.networkAccess, settings.guest ? `guest:${++this.guestSeq}` : null, extra, ...(settings.limited ? ['limited'] : [])]);
    if (this.threadSignature === signature) return;
    if (this.threadSignature) {
      // Some CLI releases rejoin an already loaded thread without rebuilding
      // its MCP runtime. Reconnect on settings changes so Plan/Build really
      // reconfigures tools and permissions. Ordinary turns reuse the server.
      const previous = this.client;
      this.client = null;
      previous?.close();
      this.emit('requests-cleared');
      this.emit('connection-reset');
      this.connection();
    }
    const work = async () => {
      // Live threads remember turn overrides: omission cannot reset a pick.
      const { config: defaults = {} } = await this.rpc('config/read', { cwd: this.cwd, includeLayers: false });
      let model = settings.model || defaults.model;
      let effort = settings.effort || defaults.model_reasoning_effort;
      if (!model || !effort) {
        const { data = [] } = await this.rpc('model/list', { limit: 100, includeHidden: false });
        model ||= data.find(m => m.isDefault)?.model;
        effort ||= data.find(m => m.model === model)?.defaultReasoningEffort;
      }
      // A Codex thread is bound to the provider it was created with. When a model
      // switch changes the provider mid-session, resuming the old thread would
      // cross providers (rejected, or history sent to the wrong endpoint), so
      // start a fresh thread instead. threadProvider carries the resumed thread's
      // real provider (persisted per thread, restored at construction), so a
      // switch-then-restart — the new model persisted against the old thread —
      // still rebuilds on the new provider. It is undefined only for a brand-new
      // session with no thread yet, where there is nothing to cross.
      // A model with its refusals removed never runs the Coordinator or a turn
      // another person started. Checked on the resolved model, so a config
      // default is covered as well as a pick (lib/codex-providers.js).
      const refusal = restrictedModelRefusal(model, { coordinator: this.coordinator, guest: !!settings.guest });
      if (refusal) throw new RestrictedModelError(refusal);
      const provider = codexProviderId(model);
      if (this.threadId && this.threadProvider !== undefined && this.threadProvider !== provider) {
        this.threadId = null;
        // A fresh thread has no prior totals: drop the baseline so the next
        // turn's usage is not diffed against the old thread's numbers.
        this.usage = null;
        // begin() captured the old thread's totals as this turn's baseline
        // before we got here, and start()'s re-sync only fires while usage is
        // still set. Reset the in-flight turn to a known-zero baseline so the
        // first turn on the fresh thread reports its real usage, not zero.
        if (this.operation) { this.operation.baseline = {}; this.operation.baselineKnown = true; }
      }
      const guest = settings.guest ? settings.guest.build({ config: this.config, defaults }) : null;
      this.guestGate = guest ? settings.guest.gate : null;
      const params = guest ? { cwd: this.cwd, sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: 'user',
        // Nothing of the user's: no history, no memories, no project docs,
        // and no rollout left behind.
        ephemeral: true, developerInstructions: guest.developerInstructions,
        config: { ...guest.config, ...(effort ? { model_reasoning_effort: effort } : {}), ...codexProviderOverrides(model) },
        ...(model ? { model } : {}) } : { cwd: this.cwd, sandbox: settings.planMode || settings.limited ? 'read-only' : this.sandbox,
        approvalPolicy: settings.planMode || settings.limited ? 'never' : this.approvalPolicy,
        approvalsReviewer: 'user',
        developerInstructions: [defaults.developer_instructions, this.developerInstructions, settings.planMode ? PLAN_INSTRUCTIONS : ''].filter(Boolean).join('\n\n'),
        // MCP, apps, plugins, hooks and desktop tools are outside the shell
        // sandbox. Plan mode must restrict those surfaces as well.
        config: { ...(settings.limited ? {} : settings.planMode ? codexPlanConfig(this.config, defaults) : this.config),
          ...(!settings.planMode && this.sandbox === 'workspace-write' && this.networkAccess !== null
            ? { 'sandbox_workspace_write.network_access': this.networkAccess } : {}),
          ...(effort ? { model_reasoning_effort: effort } : {}),
          // Select the custom provider for a model that needs one, from the
          // model this thread is (re)built with — so switching onto such a
          // model routes to its provider and switching off drops back to the
          // default. {} for any other model (lib/codex-providers.js).
          ...codexProviderOverrides(model),
          // Let Codex read a repository's CLAUDE.md where it has no AGENTS.md.
          project_doc_fallback_filenames: codexDocFallbacks(defaults.project_doc_fallback_filenames),
          ...extra },
        ...(model ? { model } : {}) };
      const open = () => this.rpc(this.threadId ? 'thread/resume' : 'thread/start',
        { ...params, ...(this.threadId ? { threadId: this.threadId } : {}) }, { timeoutMs: 120_000 });
      let result;
      // After a restart the Codex before this one may hold the thread for a
      // moment longer.
      for (let left = this.profile?.writerWaits ?? 0; ; left--) {
        try { result = await open(); break; } catch (error) {
          if (left <= 0 || !/already has an active writer/.test(error.message)) throw error;
          await new Promise(resolve => setTimeout(resolve, WRITER_WAIT_MS));
        }
      }
      if (!this.alive) return;
      if (!result?.thread?.id) throw new Error('Codex did not return a thread ID.');
      // Never take over a thread with a turn already running in another client.
      if (result.thread.status?.type === 'active' || result.thread.turns?.some(turn => turn.status === 'inProgress')) {
        throw new Error('This Codex thread is already running. Finish its turn before resuming it in Matron.');
      }
      this.threadId = result.thread.id;
      this.threadSignature = signature;
      this.threadProvider = provider;
      // The bridge keeps the user's thread id; a guest thread is not announced.
      if (guest) return;
      this.emit('event', { type: 'thread.started', thread_id: this.threadId });
      this.emit('metadata', result);
    };
    const pending = work();
    this.threadReady = pending;
    try { await pending; } finally { if (this.threadReady === pending) this.threadReady = null; }
  }

  // `guest`: a turn another person started (lib/codex-foreign-gate.js
  // createGuest). It runs in a fresh thread and is refused, before it starts,
  // unless guest.verify finds the gate in place. `limited`: a turn that may do
  // less, in the same thread, which its profile builds again for it; or what
  // answers that once the turn starts.
  send(blocks, { guest = null, limited = false } = {}) {
    const input = codexInput(blocks);
    if (!this.alive || this.busy || !input.length) return false;
    this.begin('turn', guest, limited);
    const operation = this.operation;
    this.start({ input, ...codexContext(blocks) }, operation).catch(error => this.failOperation(operation, error));
    return true;
  }

  begin(kind, guest = null, limited = false) {
    if (guest) {
      this.userThread = { threadId: this.threadId, threadProvider: this.threadProvider, usage: this.usage };
      this.threadId = null;
      this.threadProvider = undefined;
      this.usage = null;
    }
    this.busy = true;
    this.lastError = null;
    this.turnId = null;
    this.operation = { kind, baseline: this.usage?.total || {}, baselineKnown: !!this.usage || !this.threadId, cancelled: false,
      settings: { model: this.model, effort: this.effort, planMode: this.planMode, guest, ...(limited ? { limited } : {}) } };
    // Match the exec adapter's logical turn-start event. The actual server is
    // long-lived; process is published separately once its connection opens.
    this.emit('spawn', { child: this.child, args: ['app-server'] });
  }

  async start(words, operation) {
    try {
      if (typeof operation.settings.limited === 'function') operation.settings.limited = await operation.settings.limited() !== false;
      await this.ensureThread(operation.settings);
    } catch (error) {
      // A guest turn on a restricted model is refused like a failed gate
      // check: the other person's message stays where it is, nothing runs.
      const refused = error instanceof TurnRefusedError ? 'turn-refused'
        : error instanceof RestrictedModelError && operation.settings.guest ? 'guest-refused' : null;
      if (!refused) throw error;
      if (this.operation !== operation || !this.alive) return;
      this.emit(refused, error.message);
      this.finish({ interrupted: true });
      return;
    }
    if (this.operation !== operation || !this.alive) return;
    this.emit('process', this.child);
    if (operation.cancelled) { this.finish({ interrupted: true }); return; }
    const checked = operation.settings.guest ?? this.profile;
    if (checked?.verify) {
      let problem;
      try {
        problem = await checked.verify({ rpc: (method, params) => this.rpc(method, params),
          initResult: this.client?.initResult, threadId: this.threadId, limited: operation.settings.limited === true });
      } catch (error) { problem = `the gate could not be checked (${error?.message || error})`; }
      if (this.operation !== operation || !this.alive) return;
      if (problem) { this.emit(operation.settings.guest ? 'guest-refused' : 'turn-refused', problem); this.finish({ interrupted: true }); return; }
      // An interrupt that came in while the gate was being checked had no turn to stop yet.
      if (operation.cancelled) { this.finish({ interrupted: true }); return; }
    }
    if (this.usage) { operation.baseline = this.usage.total; operation.baselineKnown = true; }
    const { limited } = operation.settings;
    const result = await this.rpc('turn/start', { threadId: this.threadId, ...words,
      // Without an environment there is no file or command to reach: Codex
      // goes on listing its patch tool, whatever the settings say.
      ...(limited ? { environments: [], input: [...words.input, ...(this.profile?.limitedWords ? [{ type: 'text', text: this.profile.limitedWords }] : [])] } : {}),
      ...(operation.settings.model ? { model: operation.settings.model } : {}),
      ...(operation.settings.effort ? { effort: operation.settings.effort } : {}) }, { timeoutMs: 120_000 });
    if (this.operation !== operation) return;
    this.turnId = result?.turn?.id || this.turnId;
    if (!this.turnId) throw new Error('Codex did not return a turn ID.');
    if (operation.cancelled) await this.rpc('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }

  failOperation(operation, error) {
    if (this.operation !== operation) return;
    // A timed-out turn/start could have been accepted. Close the connection
    // rather than replaying the user's task and possibly executing it twice.
    if (error.code === 'TIMEOUT') this.client?.close();
    this.finish({ error });
  }

  // `id`: the item with these words has it as its `clientId`, once Codex gives
  // them to the model.
  async steer(blocks, id = null) {
    this.steerUncertain = false;
    const input = codexInput(blocks);
    const turnId = this.turnId;
    if (!this.alive || !this.busy || !turnId || !input.length) return false;
    try {
      const result = await this.rpc('turn/steer', { threadId: this.threadId, expectedTurnId: turnId, input, ...codexContext(blocks), ...(id ? { clientUserMessageId: id } : {}) });
      return result?.turnId === turnId;
    } catch (error) {
      this.lastError = error;
      // Protocol rejection is definite; losing the connection/ack is not.
      // Callers must not automatically resend uncertain steering requests.
      this.steerUncertain = typeof error.code !== 'number';
      return false;
    }
  }

  interrupt() {
    if (!this.alive || !this.operation) return false;
    this.operation.cancelled = true;
    this.emit('requests-cleared');
    if (this.turnId) {
      const operation = this.operation;
      this.rpc('turn/interrupt', { threadId: this.threadId, turnId: this.turnId })
        .catch(error => this.failOperation(operation, error));
    }
    return true;
  }

  compact() {
    if (!this.alive || this.busy) return false;
    this.begin('compact');
    const operation = this.operation;
    (async () => {
      await this.ensureThread(operation.settings);
      if (this.operation !== operation) return;
      this.emit('process', this.child);
      if (operation.cancelled) { this.finish({ interrupted: true }); return; }
      await this.rpc('thread/compact/start', { threadId: this.threadId }, { timeoutMs: 120_000 });
    })().catch(error => this.failOperation(operation, error));
    return true;
  }

  notification({ method, params = {} }) {
    if (method === 'serverRequest/resolved') {
      this.client?.serverRequests.delete(params.requestId);
      this.emit('request-resolved', params.requestId);
      return;
    }
    if (method.startsWith('account/')) { this.emit('account', { method, params }); return; }
    // Child thread events belong in child conversations, never the parent.
    if (params.threadId && params.threadId !== this.threadId) {
      if (this.childThreads.has(params.threadId)) this.emit('child-event', { method, params });
      return;
    }
    const eventTurnId = params.turnId || (method.startsWith('turn/') ? params.turn?.id : null);
    if (eventTurnId && this.finishedTurns.has(eventTurnId)) return;
    if (method.startsWith('item/') && !this.operation) return;
    if (eventTurnId && this.turnId && eventTurnId !== this.turnId) return;
    if (method === 'turn/started' && this.operation) this.turnId = params.turn?.id || this.turnId;
    if (method === 'thread/tokenUsage/updated') {
      this.usage = params.tokenUsage;
      // A guest thread's tokens are not the user's context gauge.
      if (!this.userThread) this.emit('usage', params.tokenUsage);
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item || {};
      if (item.type === 'collabAgentToolCall') {
        for (const id of item.receiverThreadIds || []) {
          if (!this.childThreads.has(id)) {
            this.childThreads.add(id);
            this.emit('child-discovered', { id, item });
          }
        }
        this.emit('children-state', item);
      }
      this.emit('event', { type: method.replace('/', '.'), item: codexItem(item) });
      this.emit('item', { method, item, turnId: params.turnId });
    }
    if (method === 'item/agentMessage/delta') this.emit('text-delta', params);
    if (method === 'item/commandExecution/outputDelta') this.emit('output-delta', params);
    if (method === 'turn/plan/updated') this.emit('plan', params);
    if (method === 'turn/diff/updated') this.emit('diff', params);
    if (method === 'error') {
      this.lastError = new Error(params.error?.message || 'Codex turn failed.');
      this.emit('event', { type: 'error', message: this.lastError.message });
    }
    if (method === 'turn/completed' && this.operation) {
      const turn = params.turn || {};
      if (this.turnId && turn.id !== this.turnId) return;
      this.finish({ error: turn.status === 'failed' ? new Error(turn.error?.message || this.lastError?.message || 'Codex turn failed.') : null,
        interrupted: turn.status === 'interrupted' || this.operation.cancelled });
    }
  }

  finish({ error = null, interrupted = false } = {}) {
    if (!this.operation) return;
    const { baseline, baselineKnown } = this.operation;
    const total = this.usage?.total || {};
    const usage = baselineKnown ? {
      input_tokens: Math.max(0, count(total.inputTokens) - count(baseline.inputTokens)),
      output_tokens: Math.max(0, count(total.outputTokens) - count(baseline.outputTokens)),
      cached_input_tokens: Math.max(0, count(total.cachedInputTokens) - count(baseline.cachedInputTokens)),
      cache_write_input_tokens: Math.max(0, count(total.cacheWriteInputTokens) - count(baseline.cacheWriteInputTokens)),
    } : null;
    if (this.turnId) {
      if (this.finishedTurns.size >= 128) this.finishedTurns.delete(this.finishedTurns.values().next().value);
      this.finishedTurns.add(this.turnId);
    }
    this.operation = null;
    this.turnId = null;
    this.busy = false;
    if (this.userThread) {
      ({ threadId: this.threadId, threadProvider: this.threadProvider, usage: this.usage } = this.userThread);
      this.userThread = null;
      this.guestGate = null;
    }
    this.lastError = error;
    this.emit('requests-cleared');
    if (error || interrupted) this.emit('event', { type: 'turn.failed', error: { message: error?.message || 'Codex turn interrupted.' }, usage });
    else this.emit('event', { type: 'turn.completed', usage });
    this.emit('turn-exit', { code: error || interrupted ? 1 : 0, signal: interrupted ? 'SIGINT' : null,
      stderr: error?.message || '', sawTurnCompleted: !error && !interrupted });
  }

  kill() {
    this.alive = false;
    this.emit('requests-cleared');
    this.client?.close();
    this.finish({ interrupted: true });
    this.emit('closed');
    return true;
  }
}
