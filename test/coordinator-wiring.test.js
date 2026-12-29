import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// index.js cannot be imported in-process (top-level journal/express side
// effects), so the coordinator wiring is pinned by source inspection — same
// approach as test/start-model-flag-wiring.test.js. The decisions themselves
// are unit-tested in test/coordinator.test.js.
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

function body(startMarker, endMarker) {
  const start = index.indexOf(startMarker);
  const end = index.indexOf(endMarker, start + startMarker.length);
  expect(start, `${startMarker} not found`).toBeGreaterThan(-1);
  expect(end, `${endMarker} not found after ${startMarker}`).toBeGreaterThan(start);
  return index.slice(start, end);
}

describe('coordinator spawn wiring (source inspection)', () => {
  it('loads BRIDGE_COORDINATOR.md with an env override, like the other prompt files', () => {
    expect(index).toContain("const DEFAULT_BRIDGE_COORDINATOR_MD_PATH = path.join(__dirname, 'BRIDGE_COORDINATOR.md');");
    expect(index).toContain('const BRIDGE_COORDINATOR_MD_PATH = process.env.BRIDGE_COORDINATOR_MD_PATH || DEFAULT_BRIDGE_COORDINATOR_MD_PATH;');
    expect(index).toMatch(/const COORDINATOR_BLOCK = loadCoordinatorBlock\(\{/);
    expect(index).toContain("const DEFAULT_BRIDGE_COORDINATOR_DIR = path.join(__dirname, 'coordinator');");
    expect(index).toContain('const BRIDGE_COORDINATOR_DIR = process.env.BRIDGE_COORDINATOR_DIR || DEFAULT_BRIDGE_COORDINATOR_DIR;');
    expect(index).toContain('const BRIDGE_COORDINATOR_OVERLAY_DIR = process.env.BRIDGE_COORDINATOR_OVERLAY_DIR || null;');
    expect(index).toMatch(/dir: BRIDGE_COORDINATOR_DIR,\s*overlayDir: BRIDGE_COORDINATOR_OVERLAY_DIR,\s*readDir: \(d\) => fs\.readdirSync\(d\),/);
  });

  it('builds one lookup on the journal HTTP base and refreshes it at boot and on every hello_ok', () => {
    expect(index).toMatch(/const coordinatorLookup = createCoordinatorLookup\(\{\s*baseUrl: journalHttpBase,\s*token: _journalToken,/);
    const reconnect = body('function handleJournalReconnect()', '\nfunction ');
    expect(reconnect).toContain('void coordinatorLookup.refresh({ force: true }).then(reconcileLiveCoordinator);');
    const boot = body('if (JOURNAL_ENABLED) {', '\nfunction expandHome(');
    expect(boot).toContain('coordinatorLookup.refresh({ force: true });');
  });

  it('createSession resolves the role before any agent branch and hands it to all three builders', () => {
    const cs = body('function createSession(roomId, workdir, resumeSessionId, options = {}) {', 'if (agent === AGENT_CODEX) {');
    expect(cs).toContain('const coordinator = coordinatorRoleAtSpawn(roomId, resumeSessionId, options, persistedMode);');
    expect(cs).toContain('options = { ...options, coordinator };');
  });

  it('an unknown role spawns an ordinary session and logs it — never a failed spawn', () => {
    const fn = body('function coordinatorRoleAtSpawn(', '\nfunction ');
    expect(fn).toContain('coordinatorLookup.roleFor(candidates)');
    expect(fn).toContain('if (role.known) coordinatorLookup.refresh();');
    expect(fn).toContain('else void coordinatorLookup.refresh({ force: true }).then(reconcileLiveCoordinator);');
    expect(fn).toMatch(/starting as an ordinary session/);
    expect(fn).not.toMatch(/throw /);
  });

  it('a Coordinator that spawned before the role was known gets it through the assigned-event path', () => {
    const fn = body('async function reconcileLiveCoordinator(truth) {', '\nasync function journalOnCoordinator(');
    expect(fn).toContain('coordinatorNeedsAssigning({ truth, live: !!(session && session.alive), sessionCoordinator: session?.coordinator, pendingRole: session?._coordinatorPending ?? null })');
    expect(fn).toContain("await journalOnCoordinator(truth.convoId, { role: 'assigned' });");
    expect(fn).toMatch(/catch \(e\)/);
  });

  it('session control accepts the journal\'s current role holder, like the consent tools', () => {
    const sc = body('sessionControlHandlers = createSessionControlHandlers({', '\n});');
    expect(sc).toContain('isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),');
  });

  it('print mode: prompt and disallowed tools come from claudeCoordinatorArgs', () => {
    const cs = body('function createSession(roomId, workdir, resumeSessionId, options = {}) {', '\nfunction ');
    expect(cs).toMatch(/const printCoord = claudeCoordinatorArgs\(\{ coordinator: !!options\.coordinator, basePrompt: trackerLinksNow\(BRIDGE_SYSTEM_PROMPT\), block: trackerLinksNow\(COORDINATOR_BLOCK\), baseDisallowed: \['AskUserQuestion'\], memoryBlock: memoryBlockNow\(\{ coordinator: !!options\.coordinator, workdir: cwd \}\), noticesBlock: noticesBlockNow\(\{ coordinator: !!options\.coordinator \}\), matronMdBlock: matronMd\.block \}\);/);
    expect(cs).toContain("'--disallowed-tools', ...printCoord.disallowedTools,");
    expect(cs).toContain('launch: configuredEnv => launchWithClaudePromptFile({');
    expect(cs).toContain('prompt: printCoord.appendSystemPrompt,');
    expect(cs).toContain('onError: failedSpawnProcess,');
    expect(cs).toContain('runDir: ensureHeaderRunDir,');
    expect(cs).toContain("launch: promptArgs => spawn('claude', promptArgs, {");
  });

  it('interactive mode: same helper, --disallowed-tools only when there is something to disallow', () => {
    const iv = body('function createInteractiveSessionForRoom(', '\nfunction ');
    expect(iv).toMatch(/const ivCoord = claudeCoordinatorArgs\(\{ coordinator: !!options\.coordinator, basePrompt: trackerLinksNow\(BRIDGE_SYSTEM_PROMPT\), block: trackerLinksNow\(COORDINATOR_BLOCK\), memoryBlock: memoryBlockNow\(\{ coordinator: !!options\.coordinator, workdir: cwd \}\), noticesBlock: noticesBlockNow\(\{ coordinator: !!options\.coordinator \}\), matronMdBlock: matronMd\.block \}\);/);
    expect(iv).toContain("...(ivCoord.disallowedTools.length ? ['--disallowed-tools', ...ivCoord.disallowedTools] : []),");
    expect(iv).toContain('launch: configuredEnv => launchWithClaudePromptFile({');
    expect(iv).toContain('prompt: ivCoord.appendSystemPrompt,');
    expect(iv).toContain('runDir: ensureHeaderRunDir,');
    expect(iv).toContain("exitEvent: 'exit',");
    expect(iv).toContain('claudeArgs: promptArgs,');
  });

  it('no spawn site appends the bare BRIDGE_SYSTEM_PROMPT any more', () => {
    expect(index).not.toContain("'--append-system-prompt',");
  });

  it('Codex: developer instructions and sandbox come from codexCoordinatorOptions', () => {
    const cx = body('function createCodexSessionForRoom(', '\nfunction ');
    expect(cx).toMatch(/const codexCoord = codexCoordinatorOptions\(\{ coordinator: !!options\.coordinator, baseInstructions: trackerLinksNow\(CODEX_BRIDGE_PROMPT\), block: trackerLinksNow\(COORDINATOR_BLOCK\), baseSandbox: CODEX_SANDBOX_MODE, memoryBlock: memoryBlockNow\(\{ coordinator: !!options\.coordinator, workdir: cwd \}\), noticesBlock: noticesBlockNow\(\{ coordinator: !!options\.coordinator \}\), matronMdBlock: matronMd\.block \}\);/);
    expect(cx).toContain('sandbox: codexCoord.sandbox,');
    expect(cx).toContain('developerInstructions: codexCoord.developerInstructions + (CODEX_APP_SERVER');
    expect(cx).not.toContain('sandbox: CODEX_SANDBOX_MODE,');
  });

  it('every session records whether it was spawned as the Coordinator', () => {
    expect(index.match(/^\s+coordinator: !!options\.coordinator,$/gm)).toHaveLength(3);
  });
});

describe('explicit model picks are persisted as such (source inspection)', () => {
  it('imports explicitModelFlag', () => {
    expect(index).toMatch(/import \{[^}]*\bexplicitModelFlag\b[^}]*\} from '\.\/lib\/coordinator\.js'/);
  });

  it('RPC start, !start, !restart, !resume and !workdir mark the picked model explicit', () => {
    const rpc = body('function journalStartSessionForRpc(', '\nfunction ');
    expect(rpc).toContain('model ? { model, ...explicitModelFlag(model) } : undefined');
    expect(index).toContain('startModel ? { model: startModel, ...explicitModelFlag(startModel) } : undefined');
    expect(index).toContain('{ model: restartModelFlag.model, ...explicitModelFlag(restartModelFlag.model) }');
    expect(index).toContain('workdirModel ? { model: workdirModel, ...explicitModelFlag(workdirModel) } : undefined');
  });

  it('!resume with no --model carries the previous room\'s modelExplicit flag across the new room id (not explicitModelFlag\'s ternary, which would drop it)', () => {
    expect(index).toContain('...explicitModelFlagForResume(resumeModelFlag.model, resumePersisted),');
    expect(index).not.toContain('...(resumeModelFlag.model ? explicitModelFlag(resumeModelFlag.model) : {}),');
  });

  it('applyModelSwitch takes an explicit option; implicit switches persist modelExplicit:false and park with --implicit', () => {
    const fn = body('function applyModelSwitch(', '\nfunction ');
    expect(fn).toContain('function applyModelSwitch(roomId, session, arg, { sendReply, explicit = true, offer = false }) {');
    expect(fn).toContain("session._deferredCommandText = `!model ${decision.normalized}${explicit ? '' : ' --implicit'}${explicit && !offer ? ' --no-offer' : ''}`;");
    expect(fn.match(/explicit \? explicitModelFlag\([^)]*\) : \{ modelExplicit: false \}/g)).toHaveLength(3);
  });

  it('!model reads --implicit (the parked coordinator switch) and passes explicit through', () => {
    const block = body("case '!model': {", "case '!mode': {");
    expect(block).toContain("const implicit = parts.slice(2).includes('--implicit');");
    expect(block).toContain("const offer = !implicit && !parts.slice(2).includes('--no-offer');");
    expect(block).toContain('applyModelSwitch(roomId, session, arg, { sendReply, explicit: !implicit, offer });');
  });
});

describe('live coordinator events (source inspection)', () => {
  it('the router seam is wired to journalOnCoordinator with a catch', () => {
    expect(index).toMatch(/onCoordinatorEvent: \(convoId, ev\) => \{\s*journalOnCoordinator\(convoId, ev\)\.catch\(/);
  });

  it('journalOnCoordinator applies the event, re-reads the journal, then decides', () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    const applyAt = fn.indexOf('coordinatorLookup.apply(convoId, role);');
    const refreshAt = fn.indexOf('await coordinatorLookup.refresh({ force: true });');
    const decideAt = fn.indexOf('decideCoordinatorEvent({');
    expect(applyAt).toBeGreaterThan(-1);
    expect(refreshAt).toBeGreaterThan(applyAt);
    expect(decideAt).toBeGreaterThan(refreshAt);
  });

  it('respawns idle sessions via recreateSession, switches a busy one via applyModelSwitch explicit:false, then delivers the turn', () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    expect(fn).toContain('planCoordinatorTransition({');
    expect(fn).toContain("recreateSession(roomId, plan.model ? { model: plan.model } : {}, ctx)");
    expect(fn).toContain('{ model: plan.model, modelExplicit: false }');
    expect(fn).toContain('applyModelSwitch(roomId, session, plan.model, { ...ctx, explicit: false });');
    expect(fn).toContain('const target = sessions.get(roomId) || session;');
    expect(fn).toContain("await deliverCoordinatorTurn(target, coordinatorTurnText(role, trackerLinksNow(COORDINATOR_BLOCK), memoryBlockNow({ coordinator: role === 'assigned', workdir: target?.workdir }), noticesBlockNow({ coordinator: role === 'assigned', coordinatorOnly: true })), bridgeCause('coordinator_role'));");
  });

  it("a user's parked /model pick is handed to the plan, so the implicit switch never overwrites it", () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    expect(fn).toContain('parkedCommand: session._deferredCommandText,');
  });

  it('a busy session gets the turn queued, an idle one injected, neither mirrored to the journal', () => {
    const fn = body('async function deliverCoordinatorTurn(', '\nfunction ');
    expect(fn).toContain('sessionOccupiedForRoomDelivery(session)');
    expect(fn).toContain('mirrorToJournal: false');
    expect(fn).toContain('sendTextToSession(session, text, { skipJournalMirror: true, causes: cause ? [cause] : null })');
  });
});

describe('live coordinator events — busy session (fix round 1)', () => {
  it('a busy session records the pending role, the decision reads it, and a restart is parked when the slot is free', () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    expect(fn).toContain('pendingRole: session?._coordinatorPending ?? null,');
    expect(fn).toContain('session._coordinatorPending = role;');
    expect(fn).toContain("if (session.busy && !session._deferredCommandText) session._deferredCommandText = '!restart --force';");
  });

  it('recreateSession does not carry the pending role onto the replacement (the spawn applies it)', () => {
    const fn = body('function recreateSession(', '\nfunction ');
    expect(fn).not.toContain('_coordinatorPending');
  });
});

describe('live coordinator events — occupied but not busy (fix round 2)', () => {
  it('the plan is told whether the session is busy, not just occupied', () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    expect(fn).toContain('busy: !!session.busy,');
  });

  it('a restart is parked only on a busy session (a hold/prompt flush would strand the queue behind it)', () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    expect(fn).toContain("if (session.busy && !session._deferredCommandText) session._deferredCommandText = '!restart --force';");
    expect(fn).not.toContain("if (!session._deferredCommandText) session._deferredCommandText = '!restart --force';");
  });

  it('the queue flush applies a pending role before it detaches the batch, and sends nothing once it has respawned', () => {
    const fn = body('function flushPendingSessionQueue(session) {', '\nfunction ');
    const applyAt = fn.indexOf('if (applyPendingCoordinatorRole(session)) return true;');
    expect(applyAt).toBeGreaterThan(fn.indexOf('if (batchSize === 0) return false;'));
    expect(applyAt).toBeLessThan(fn.indexOf('session.queuedMessages = deferred.length ? deferred : null;'));
  });

  it('a pending role respawns only a free session with no turn running and nothing parked', () => {
    const due = body('function coordinatorRoleRespawnDue(session) {', '\nfunction ');
    expect(due).toContain('if (sessionOccupiedForRoomDelivery(session) || session.currentTurn || mediaGateActive(session)) return false;');
    expect(due).toContain('if (session._deferredCommandText) return false;');
    expect(due).toContain('if (!session.alive || sessions.get(session.roomId) !== session) return false;');
    const fn = body('function applyPendingCoordinatorRole(session) {', '\nfunction ');
    expect(fn).toContain('if (!coordinatorRoleRespawnDue(session)) return false;');
    expect(fn).toContain('recreateSession(roomId, {}, ctx)');
  });

  it('a send that skips the turn-end flush defers to it while a role is due, before anything is typed', () => {
    const fn = body('function flushQueue(session, queued, releaseSnapshot = null) {', '\nfunction ');
    const dueAt = fn.indexOf('if (session._coordinatorPending && coordinatorRoleRespawnDue(session)) {');
    expect(dueAt).toBeGreaterThan(-1);
    expect(dueAt).toBeLessThan(fn.indexOf('session.codex.steer(blocks)'));
    expect(dueAt).toBeLessThan(fn.indexOf('dispatchMergedFlush(session, queued)'));
  });

  it('the Coordinator turn is queued whenever a role is pending, and an attachment that ends flushes it', () => {
    const fn = body('async function deliverCoordinatorTurn(', '\nfunction ');
    expect(fn).toContain('if (sessionOccupiedForRoomDelivery(session) || session._coordinatorPending) {');
    expect(fn).toContain('if (!sessionOccupiedForRoomDelivery(session) && !session.currentTurn && !mediaGateActive(session)) queueEditHoldReleased(session);');
    const idle = body('function flushAfterMediaIdle(session) {', '\nfunction ');
    expect(idle).toContain('if (current?._coordinatorPending && !current.currentTurn && !mediaGateActive(current)) queueEditHoldReleased(current);');
    expect(body('const journalMediaRouter = createJournalMediaRouter({', '\n});')).toContain('onIdle: flushAfterMediaIdle,');
  });

  it("a /model typed over the Coordinator's parked restart does not claim to replace a /restart the user never asked for", () => {
    const fn = body('function applyModelSwitch(', '\nfunction ');
    expect(fn).toContain("const parkedByCoordinator = !!session._coordinatorPending && previousParked === '!restart --force';");
    expect(fn).toMatch(/else if \(previousParked && !parkedByCoordinator\)/);
  });
});

describe('agent_session_start mission (source inspection)', () => {
  const askUser = readFileSync(new URL('../ask-user.js', import.meta.url), 'utf8');
  const tool = askUser.slice(askUser.indexOf("'agent_session_start',"), askUser.indexOf("'restart_session',"));
  it('exposes an optional positive-integer mission and forwards it', () => {
    expect(tool).toMatch(/mission: z\.number\(\)\.int\(\)\.min\(1\)\.optional\(\)/);
    expect(tool).toContain('async ({ device_id, workdir, task, topic, agent, model, effort, link, mission }) => {');
    expect(tool).toContain('...(mission ? { mission } : {})');
  });
  it('the ack says the new session joins the mission', () => {
    expect(tool).toContain('` The new session joins mission #${mission} from its first turn.`');
  });
});

describe('spawn mission join (source inspection)', () => {
  it('index wires the RPC start join to the existing missions join handler', () => {
    const cfg = body('const journalRpcHandler = createRpcRequestHandler({', '\n});');
    expect(cfg).toContain('joinMission: (session, num) => missionsHandlers.join({ roomId: session.roomId, num }),');
  });
});

describe('pending Coordinator model (final review #1/#2)', () => {
  it('recreateSession prefers the pending Coordinator model over the observed live model, and overrides still win', () => {
    const fn = body('function recreateSession(', '\nfunction ');
    const modelAt = fn.indexOf('model: recreateSpawnModel({ agent: existing.agent, currentModel: existing._modelAlias || existing.currentModel, pendingModel: existing._coordinatorModel }),');
    expect(modelAt).toBeGreaterThan(-1);
    expect(fn.indexOf('...overrides,', modelAt)).toBeGreaterThan(modelAt);
    expect(fn).not.toContain('? existing.currentModel');
  });

  it('a live assignment that cannot respawn holds the model pending on the session and persists it implicit', () => {
    const fn = body('async function journalOnCoordinator(', '\nfunction ');
    const elseAt = fn.indexOf("if (plan.action === 'switch-model-live')");
    expect(elseAt).toBeGreaterThan(-1);
    const tail = fn.slice(fn.lastIndexOf('} else {', elseAt));
    expect(tail).toContain('session._coordinatorModel = plan.model;');
    expect(tail).toContain('persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId, { model: plan.model, modelExplicit: false });');
  });

  it("a person's interactive /model clears the pending Coordinator model (their pick is what a restart must carry)", () => {
    const fn = body('function applyModelSwitch(', '\nfunction ');
    const iv = fn.slice(fn.indexOf('if (session.iv) {'), fn.indexOf('const decision = planPrintModelSwitch(session, arg);'));
    expect(iv).toContain('if (explicit) session._coordinatorModel = null;');
  });
});

describe('role-not-known spawn warning (final review, Task 4 minor)', () => {
  it('only on a box with a journal, and once per room', () => {
    const fn = body('function coordinatorRoleAtSpawn(', '\nfunction ');
    expect(fn).toMatch(/JOURNAL_ENABLED && !role\.known/);
    expect(fn).toContain('coordinatorUnknownWarned.has(roomId)');
    expect(fn).toContain('coordinatorUnknownWarned.add(roomId);');
  });
});

describe('Codex Coordinator brief on resume (source inspection)', () => {
  it('thread.started briefs a resumed, unbriefed thread and records the marker', () => {
    const fn = body("case 'thread.started': {", "case 'item.started'");
    expect(fn).toContain('codexCoordinatorBriefPlan(');
    expect(fn).toContain('coordinatorBriefedThread');
    expect(fn).toContain("coordinatorTurnText('assigned'");
  });
  it('the live assigned turn records the marker before it is delivered', () => {
    const fn = body('async function journalOnCoordinator(', '\nasync function ');
    expect(fn.indexOf('coordinatorBriefedThread')).toBeGreaterThan(-1);
    expect(fn.indexOf('coordinatorBriefedThread')).toBeLessThan(fn.lastIndexOf('await deliverCoordinatorTurn('));
  });
});
