import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { serviceOverrides } from './lib/code-update-restart.js';
// Deploy preflight. Two modes, both run by lib/code-update-restart.js (and
// module mode by deploy.sh / deploy.ps1) in a child process before a restart:
//   module  every static import in this file has loaded by the time this line
//           runs; exit here, before dotenv, config parsing, timers or
//           connections. Startup code added to this file must stay below it.
//   gate    load .env and validate the configuration the way startup reads it,
//           with no startup effects (no listeners, timers, connections or
//           writes), then exit 0 or 1. A restart onto a checkout whose .env no
//           longer loads would otherwise leave the bridge down.
// The marker line below tells a running bridge that this checkout has a gate
// mode; an older checkout ignores the variable and would boot for real.
export const PREFLIGHT_PROTOCOL = 'gate/1';
// Any other value, empty included, is ignored and the bridge starts normally,
// as before gate mode existed.
const PREFLIGHT_MODE = ['gate', 'module'].includes(process.env.MATRON_BRIDGE_PREFLIGHT)
  ? process.env.MATRON_BRIDGE_PREFLIGHT : undefined;
if (PREFLIGHT_MODE === 'module') process.exit(0);
// The keys .env set at boot, so a restart check can take them out of the
// child's environment and let the new checkout's own .env decide. A key the
// service environment set to a different value keeps that value
// (BOOT_DOTENV_PRIOR), which is what the new checkout boots with if its .env
// no longer sets the key.
const BOOT_DOTENV = dotenv.config({ processEnv: {}, override: true }).parsed || {};
export const BOOT_DOTENV_KEYS = Object.keys(BOOT_DOTENV);
export const BOOT_DOTENV_PRIOR = serviceOverrides(BOOT_DOTENV, process.env);
Object.assign(process.env, BOOT_DOTENV);
if (PREFLIGHT_MODE === 'gate') {
  // dotenv silently skips a line it cannot parse, and so does startup, so this
  // only warns, naming the line number and never echoing content. It uses
  // dotenv's own line pattern, so a value it loads (leading spaces, spaces
  // around '=', quoted multiline values) is not reported.
  let text = null;
  try {
    text = fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8').replace(/\r\n?/g, '\n');
  } catch { /* no readable .env: startup carries on without one too */ }
  if (text !== null) {
    const assignment = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;
    const covered = [];
    for (let match; (match = assignment.exec(text));) {
      if (match[0].length === 0) { assignment.lastIndex++; continue; }
      covered.push([match.index, match.index + match[0].length]);
    }
    let offset = 0;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; offset += lines[i].length + 1, i++) {
      const line = lines[i];
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const start = offset + line.length - line.trimStart().length;
      if (!covered.some(([from, to]) => start >= from && start < to)) {
        console.error(`[preflight] warning: .env line ${i + 1} is not a valid assignment and is skipped at startup`);
      }
    }
  }
}
import { spawn, execFileSync, execFile } from 'child_process';
import {
  createCrashWatch, appendCrashLog, truncateSnapshot, describeExit, recoveryPrompt, burstNoticeText, CRASH_BURST_WINDOW_MS,
} from './lib/crash-recovery.js';
import { transcribeAudio, transcribeAudioSegments, resolveWhisperPrompt, makeWhisperPrompt, localWhisperAvailable } from './lib/transcribe.js';
import { extractVideoFrames, videoFramesMessage } from './lib/video-frames.js';
import { prepareInlineImage, appendInlineImageBlocks } from './lib/inline-image.js';
import { createSendAttachmentHandler, checkLocalUpload, resolveAndUploadLocalFile } from './lib/send-attachment.js';
import { createPageLinkHandler } from './lib/page-link.js';
import { pinSessionRoots } from './lib/session-roots.js';
import v8 from 'node:v8';
import { createHeapGuard, parsePct as parseHeapPct, DEFAULT_SOFT_PCT as HEAP_SOFT_DEFAULT_PCT, DEFAULT_HARD_PCT as HEAP_HARD_DEFAULT_PCT, DEFAULT_SAMPLE_MS as HEAP_SAMPLE_MS } from './lib/heap-guard.js';
import { startStallWatchdog, parseStallMs } from './lib/stall-watchdog.js';
import { keepFetchOnHttp1 } from './lib/fetch-http1.js';
import {
  restartAutoCarryOnEnabled, planRestartAutoCarryOn, loadHistory as loadRestartAutoCarryOnHistory, saveHistory as saveRestartAutoCarryOnHistory,
  restartAutoCarryOnBackgroundEnabled, restartAutoCarryOnText, STAGGER_MS as RESTART_AUTO_CARRY_ON_STAGGER_MS,
  saveWaiting as saveRestartAutoCarryOnWaiting, takeWaiting as takeRestartAutoCarryOnWaiting, mergeWaiting as mergeRestartAutoCarryOnWaiting,
} from './lib/restart-auto-carry-on.js';
import { preferAsOomVictim, parseOomScoreAdj } from './lib/oom-victim.js';
import { writePrivateHeapSnapshot } from './lib/heap-snapshot.js';
import { utf8ChunkDecoder } from './lib/utf8-chunks.js';
import { createShortLinkWriter, shortenViewerUrl, shortLinksEnabled, shortLinksFile } from './lib/short-links.js';
import { createItemsClient } from './lib/items-client.js';
import { readApprovalConfig } from './lib/approval-config.js';
import { createApprovalGate, approvalKindsReport } from './lib/approval-gate.js';
import { createApprovalFiles, defaultApprovalFilesDir } from './lib/approval-files.js';
import { createApprovalPaths } from './lib/approval-paths.js';
import { createBoxLock } from './lib/box-lock.js';
import { createAccountLock, ACCOUNT_LOCKED_LINE } from './lib/account-lock.js';
import { plain } from './lib/plain-copy.js';
import { createTapVerifier } from './lib/items-approval.js';
import { createSensitiveView, viewItemTitle, viewItemBody, sweepViewCards, VIEW_ACTION, VIEW_LABEL } from './lib/sensitive-view.js';
import { createJournalRequester } from './lib/journal-http.js';
import { createTransferClient } from './lib/transfer-client.js';
import { createTransferSender } from './lib/transfer-sender.js';
import { createTransferOutcomeNotify } from './lib/transfer-outcome.js';
import { createTransferReceiver } from './lib/transfer-receiver.js';
import { createItemsHandlers } from './lib/items-tools.js';
import { redactViewerLinkFields } from './lib/viewer-link-redaction.js';
import { createReminderHandlers } from './lib/reminder-tools.js';
import { createRestartNotes, takeNoteDeliveries, restartNoteTurnText } from './lib/restart-notes.js';
import { createNoteDelivery, createHeldNotes } from './lib/restart-note-delivery.js';
import { createMissionsClient } from './lib/missions-client.js';
import { createMissionsHandlers } from './lib/missions-tools.js';
import { createSearchHandlers } from './lib/search-tools.js';
import { createProjectsClient } from './lib/projects-client.js';
import { createProjectsHandlers } from './lib/projects-tools.js';
import { createConsentClient } from './lib/consent-client.js';
import { createConsentHandlers, formatConsentNudge } from './lib/consent-tools.js';
import { createSharingClient } from './lib/sharing-client.js';
import { personOfSender, personLabel, foreignFlagPath, setForeignFlag, clearForeignFlag, foreignHookOutput, claudeSessionFlagKey, claudeSessionFlagDir, parseTrustedPeople } from './lib/foreign-turn.js';
import { foreignGateBlockedReason, managedHookPolicy, managedBypassDisabled } from './lib/claude-managed-settings.js';
import { createForeignSessions } from './lib/foreign-session.js';
import { createSharingHandlers } from './lib/sharing-tools.js';
import { createUnseenClient } from './lib/unseen-client.js';
import { createUnseenHandlers, formatUnseenNudge } from './lib/unseen-tools.js';
import { createRoutinesClient } from './lib/routines-client.js';
import { createRoutineHandlers } from './lib/routines-tools.js';
import { createUsageHistoryHandler } from './lib/usage-history-tool.js';
import { createBriefingsClient } from './lib/briefings-client.js';
import { createBriefingHandlers } from './lib/briefings-tools.js';
import { createTimelineClient } from './lib/timeline-client.js';
import { createTimelineHandlers } from './lib/timeline-tools.js';
import { createDocsClient, createDocsHandlers, isDocsTool } from './lib/docs-tools.js';
import { createMemoryClient } from './lib/memory-client.js';
import { createMemoryHandlers } from './lib/memory-tools.js';
import { memoryRecallEntry } from './lib/memory-recall-hook.js';
import { createMemoryLookup } from './lib/memory-lookup.js';
import { formatProposalOutcome } from './lib/memory-format.js';
import { createUserDefaultsLookup, defaultDeclinedText, defaultOfferFor, defaultSavedText, effectiveDefaultEffort, effectiveDefaultModel } from './lib/user-defaults.js';
import { createBoxDefaultsStore, createBoxDefaultsSetter, resolveDefaultAgent, boxModelFor, boxEffortFor, codexEnvDefaults } from './lib/box-defaults.js';
import { formatTimerFireAt, renderHomeZone, resetTime, resumedZone, sentNote, sessionDate, stripSentNotes, userZone } from './lib/user-time.js';
import { createUserSettings } from './lib/user-settings.js';
import { createJournalIdentity } from './lib/journal-identity.js';
import { trackerUrlBase, renderTrackerLinks } from './lib/tracker-links.js';
import { createTrackerLinkChecker, withTrackerLinkCheck, LINK_CHECK_FIELDS } from './lib/tracker-link-check.js';
import { createRepoNameLookup } from './lib/repo-name.js';
import { createCoordinatorLookup, coordinatorNeedsAssigning, loadCoordinatorBlock, loadNoticesBlock, renderNoticesBlock, claudeCoordinatorArgs, codexCoordinatorOptions, codexCoordinatorBriefPlan, explicitModelFlag, explicitModelFlagForResume, coordinatorTurnText, planCoordinatorTransition, decideCoordinatorEvent, withCoordinatorModel, recreateSpawnModel, renderMemoryBlock } from './lib/coordinator.js';
import { loadMatronMd, matronMdStatusLine } from './lib/matron-md.js';
import { createWorktreeLedger } from './lib/worktree-ledger.js';
import { createConsentStore } from './lib/worktree-setup.js';
import { createSetupFlow } from './lib/worktree-setup-flow.js';
import { createSizeCache } from './lib/worktree-size.js';
import { createWorktreeService, WorktreeRemovedError } from './lib/worktree-service.js';
import { createCleanupService, discardQuestion, verifyDiscardTap } from './lib/worktree-cleanup-service.js';
import { extractWorktreeFlag, worktreeHeaderLine, worktreeNoticeBlock } from './lib/worktree.js';
import { createServer } from 'http';
import { createHmac, randomUUID, randomBytes } from 'crypto';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import os from 'os';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { createLiveOutputStore, sweepOrphanedLogs } from './lib/live-output.js';
import { createToolStreamPump, toolOutputSnippet, decodeByteExact } from './lib/tool-stream-pump.js';
import { computeEditDiff } from './lib/edit-diff.js';
import { resolveShareTarget } from './lib/share-target.js';
import { createInteractiveSession } from './lib/interactive-session.js';
import { projectDirFor, transcriptPathFor, findTranscriptBySessionId } from './lib/transcript-dir.js';
import { isIdleReadyScreen, extractPreamble, preambleMatchesText, compactScreenText, AUTO_ENTER_COMPACT_RE, loginSuccessNearAutoEnterCue, stripAnsi, findInputCue, unwrapScreenUrls, newUrlsAgainst, screenUrlList, isCutOf } from './lib/prompt-detector.js';
import { DESIGN_LOGIN_COMMAND, DESIGN_LOGIN_CODE_REFUSED_MESSAGE, classifyDesignLoginOutput, showsSignInScreen, designLoginCodeRefused, designLoginOutcomeMessage, ownsDesignLoginFinish, signInDialogHoldsInput, designLoginEndsPhantomTurn } from './lib/design-login-flow.js';
import { formatTuiCueMessage } from './lib/tui-cue-message.js';
import {
  buildMcpServers,
  effectiveExtras,
  extractBypassFlag,
  extractMcpExtraFlags,
  knownMcpExtras,
  mergeMcpConfigs,
  parseDefaultExtras,
  resolveDefaultExtras,
} from './lib/mcp-config.js';
import { messageModel, sessionMessageModel, withMessageModel } from './lib/message-model.js';
import { CONNECTORS_EXTRA, CONNECTOR_DISALLOWED_TOOLS, connectorsBlockedReason, connectorSettingsFragment, discoverLocalMcpServerNames, hasEnabledConnectors, parseConnectorPolicy, withAlwaysLoad } from './lib/claudeai-connectors.js';
import { aliasLabel, crashRestartModel, extractModelFlag, isValidModelArg, modelFromEvent, modelOptions, normalizeModelArg, VALID_ALIAS_HINT } from './lib/model-aliases.js';
import { switchModelInSession, modelButtons, planPrintModelSwitch } from './lib/model-command.js';
import { writeSavedMediaFile, makeIdentityAwareCleanup } from './lib/saved-media-file.js';
import { INFLIGHT_MEDIA_REPLACE_REFUSAL } from './lib/session-replace-guard.js';
import {
  resolveInteractive,
  resolveModel,
  normalizeModeArg,
  modeLabel,
  modeButtons,
  planModeSwitch,
  planSessionIdentity,
  eventConfirmsSession,
  shouldRunAccountFlowReturn,
  shouldRunEffortFlowReturn,
  effortFlowHoldsInput,
} from './lib/session-mode.js';
import { resolveClaudeSpawnEffort, switchEffortInSession, planPrintEffortSwitch, effortButtons, effortOptions, effortLabel, VALID_EFFORT_HINT, isSpawnEffortArg, normalizeEffortArg, VALID_SPAWN_EFFORT_HINT } from './lib/effort-command.js';
import {
  seedSpawnEffort,
  noteEffortWrite,
  noteEffortConfirmationPrompt,
  noteEffortConfirmationAnswer,
  noteEffortIdle,
  trackedEffort,
  chosenEffort,
  armEffortAutoConfirm,
  effortAutoConfirmResponse,
} from './lib/effort-tracker.js';
import { createEffortDefaultGuard } from './lib/claude-effort-default.js';
// formatDuration aliased: index.js has its own uptime formatDuration (no
// day unit); timer feedback uses the lib's day-aware one so "/timer 7d"
// reads "7d", not "168h".
import { parseTimerCommand, timerListLine, formatDuration as formatTimerDuration, createTimerStore, timerCancelButton, timerSendNowButton, timerPromptId, keepAwakeMarker } from './lib/timer-command.js';
import { formatRepeat } from './lib/daily-repeat.js';
import { sleepConfig, sleepButtons, sleepCardText, performSleep, runSleepCommand, SLEEP_NOT_CONFIGURED } from './lib/sleep-command.js';
import { promptButtons, promptResponseForButton, resolveInteractivePromptChoice, promptQuestionForDisplay, cancelInteractivePrompt, INCOMPLETE_PROMPT_NOTICE } from './lib/prompt-buttons.js';
import { promptCardQuestion, takesSeveralAnswers, SEVERAL_ANSWERS_TEXT_NOTE, codexModelCardQuestion, codexEffortCardQuestion } from './lib/button-card-text.js';
import { parseOptionReply } from './lib/prompt-reply.js';
import { isTick, isEmptyTextRow, tickedAnswer, tickNotice } from './lib/several-answers.js';
import { sendDelayedPromptAnswer, sendPromptPick, sendPromptSubmit, writePromptAnswer } from './lib/prompt-answer-delivery.js';
import { SubagentWatcher, routeWorkflowStreamEvent } from './lib/subagent-watcher.js';
import {
  setupCodexWatcherForSession,
} from './lib/codex-watcher-setup.js';
import { createClaudeAvailability } from './lib/claude-paths.js';
import { detectCodexBinary, launchWithCodexSinkEnv, pruneStaleCodexSinks, removeCodexSinkForSession } from './lib/codex-paths.js';
import { hookEntry } from './lib/hook-command.js';
import { liveLogDir, liveLogPath as liveLogPathFor, openOwnLiveLog } from './lib/live-log-dir.js';
import { killProcessTree } from './lib/process-kill.js';
import { processTableCommand } from './lib/process-table.js';
import { installShutdownToken, decideShutdown } from './lib/shutdown-endpoint.js';
import { createWakeHandler, wakeTokenOk, WAKE_TOKEN_HEADER, wakeTargetsFromEnv, wakeRouteName } from './lib/wake-route.js';
import {
  createCodeUpdateWatcher, createCommandGate, resolveGitDir, readHeadReflog, defaultPreflight,
  restartEnabled as codeUpdateRestartEnabled, parseMs as parseCodeUpdateMs,
  autoCarryOnEnabled as codeUpdateAutoCarryOnEnabled, writeSelfRestartStamp, takeSelfRestartStamp, selectAutoCarryOn,
  AUTO_CARRY_ON_TEXT as CODE_UPDATE_AUTO_CARRY_ON_TEXT, AUTO_CARRY_ON_DELAY_MS as CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS,
  RESTART_EXIT_CODE as CODE_UPDATE_EXIT_CODE,
  DEFAULT_POLL_MS as CODE_UPDATE_POLL_DEFAULT_MS, DEFAULT_SETTLE_MS as CODE_UPDATE_SETTLE_DEFAULT_MS,
  DEFAULT_WARN_EVERY_MS as CODE_UPDATE_WARN_EVERY_DEFAULT_MS, DEFAULT_FORCE_AFTER_MS as CODE_UPDATE_FORCE_AFTER_DEFAULT_MS,
  parseMsOrOff as parseCodeUpdateMsOrOff,
} from './lib/code-update-restart.js';
import { createSubagentConvoTracker } from './lib/subagent-convos.js';
import { createQueuedReleaseOutbox } from './lib/queued-release-outbox.js';
import { createQueuedReleaseRetry } from './lib/queued-release-retry.js';
import { bridgeCause, beginTurn, beginOrJoinTurn, joinHeldTurn, endTurn, mergeIntoTurn, mergeCauses, causesForAsk, replyTurnCauses, userMessageCause, itemCause, plainCause, noteInputRead, spawnOutcomeCause, carryOnCause, roomFrameCause, queueCauses, tagCauses, isUsersOwn, markOwnTurn, ownTurnMustWait, inTurnNotUsersOwn } from './lib/turn-cause.js';
import { createSubagentRunningStore } from './lib/subagent-running-store.js';
import { selectStrandedChildren, strandedRepairFrames } from './lib/subagent-reconcile.js';
import { journalReemitCodexOutcomes } from './lib/codex-convos.js';
import { createClaudePublishGuard, PENDING_REDACTION_TEXT } from './lib/claude-publish.js';
import { ivUploadDir, ivUploadAnnotation, ivUploadsRoot } from './lib/iv-uploads.js';
import { matronFilesDir, matronFilesRoot, sessionDownloadDir } from './lib/matron-files.js';
import { classifyClaudeAuthText, claudeLoginConfirmed, createLoginTracker, buildLogins, isClaudeSubscriptionBanner, CLAUDE_LOGIN_PROBE_MIN_MS } from './lib/login-health.js';
import { parseUsageLimits, createRateLimitParser, mergeStreamLimits, mergeUsageReading, formatLimits, createUsageMissLogger, usageFetchTimeoutMs, USAGE_PROBE_ARGS } from './lib/usage-limits.js';
import { resolveSpawnCwd, attachSpawnErrorHandler, attachStdinErrorHandler, failedSpawnProcess } from './lib/spawn-guard.js';
import { respondApiError, guardApiListener, installUnhandledRejectionLogger } from './lib/api-guard.js';
import { apiBodyLimit, createApiBodyCap } from './lib/api-body-limit.js';
import { readSessionSummary, listSessionSummaries, listSessionIdsByMtime, pathExists } from './lib/session-summary.js';
import {
  extractForceFlag,
  isIvSlashPassthrough,
  dispatchJournalBridgeCommand,
  dispatchJournalRescueKeystroke,
  dispatchPlanBuild,
  classifyJournalControlCommand,
  JOURNAL_CONTROL_HELP,
  JOURNAL_CONTROL_HELP_NOTE,
} from './lib/command-dispatch.js';
import { stopSessionAndConfirm } from './lib/stop-command.js';
import { sendPrintInterrupt, applyInterruptAck } from './lib/print-interrupt.js';
import { replyBackgroundAfterMs, armReplyBackground, cancelReplyBackground, noteReplyBackgroundResponse } from './lib/reply-background.js';
import {
  checkFileLink,
  validateAndOpen,
  FileLinkDenied,
  pinAllowedRootsSync,
} from './lib/file-link-guard.js';
import {
  denialToStatus,
  parseShowFileUploadTimeoutMs,
  shareAgentMedia,
} from './lib/show-file.js';
import { processShowFile } from './lib/show-file-handler.js';
import { createMediaDedupLedger } from './lib/media-dedup-ledger.js';
import { createPeopleChatBridge, isPeopleChatApiPath, isPeopleChatConversation, isPeopleChatToken, peopleChatRoomFrame, peopleChatRouteError } from './lib/people-chat-bridge.js';
import { createPublishRedactor } from './lib/redact.js';
import { createJournalPublisher, FLUSH_TIMEOUT_MS, deriveMediaHttpBaseUrl } from './lib/journal-publisher.js';
import { createSessionStateLatch } from './lib/journal-session-state.js';
import { createBackgroundScanner, backgroundScanEligible, BACKGROUND_SETTLE_MS } from './lib/background-scan.js';
import { createRpcRequestHandler } from './lib/journal-rpc.js';
import { loadBridgePlugins } from './lib/bridge-plugins.js';
import { createLocalMemories } from './lib/local-memories.js';
import { buildActivity, buildLimits, buildDisk } from './lib/spawn-capacity.js';
import { createAgentSpawnHandlers } from './lib/agent-spawn.js';
import { createSelfRestartHandler } from './lib/self-restart.js';
import { createSelfCompactHandler } from './lib/self-compact.js';
import { createRecentFolders } from './lib/recent-folders.js';
import { atomicWriteFileSync } from './lib/atomic-write.js';
import { ensurePrivateDir } from './lib/private-dir.js';
import { shouldAnnounceOnline, recordOnlineAnnounced } from './lib/announce-once.js';
import { createInflightMarker } from './lib/inflight-marker.js';
import { cancelQueuedItem, countUserQueued, dispatchBusyQueueMagicWord, handleBusyQueueMagicWord, notifyQueuedMessage, resolveQueueReleaseTap, scopedQueueRelease } from './lib/busy-queue.js';
import { DEFAULT_EDIT_HOLD_MS } from './lib/queue-edit-hold.js';
import { handlePickerValue, isResumeConvoId } from './lib/picker-dispatch.js';
import { createPermissionRegistry, renderPermissionCard, permissionInputRefusal, permissionButtons, permissionSpawnArgs, resolveBypassMode, trustedPersistedBypass, PERSISTED_BYPASS_IGNORED_WARNING, resolvePermissionTimeoutMs, isRootOutsideSandbox, guardSpawnBypass, ROOT_BYPASS_WARNING, MANAGED_BYPASS_WARNING, resolvePermissionRequest, resolvePermissionCheck, buildPrintSessionSettings, connectorGateEntry, foreignGateEntry, permissionGateEntry, permissionRequestEntry, INFRA_MCP_ALLOW, listSessionGrants, revokeSessionGrant } from './lib/permission-prompt.js';
import { createPlanApprovalItems } from './lib/plan-approval-items.js';
import { routeInteractivePrompt, screenPermissionPrompt, permissionHookActive, permissionDialogMayBeOnScreen, screenShowsPermissionQuestion, PERMISSION_HOOK_RACE_MS, PERMISSION_HOOK_GRACE_MS, PERMISSION_HOOK_FORGET_MS } from './lib/permission-hook-cover.js';
import { sessionPermissionSnapshot } from './lib/permission-eval.js';
import { createSlowToolNotices, renderSlowToolNotice, slowToolNoticeSummary, resolveSlowToolNoticeMs, resolveSlowToolReminderMs, SLOW_TOOL_DESCRIPTION_MAX, slowToolFilePath } from './lib/slow-tool-notice.js';
import { createJournalInputConsumer, resolvePromptChoice, resolvePromptChoices } from './lib/journal-input-router.js';
import { createAgentRooms, INVITE_TTL_MS } from './lib/agent-rooms.js';
import { createAgentInvites, formatInviteRequestNotice, formatAutoJoinedRequest, selectJoinBacklog, INVITE_WAKE_NOTICE } from './lib/agent-invites.js';
import { resolveInviteTarget } from './lib/invite-target.js';
import { createJoinHold } from './lib/room-join-hold.js';
import { createRoomDelivery, formatRoomMessageNotice, formatRoomDeliveredNotice, formatRoomDeliveryFailedNotice, roomEchoLabel, roomFrameDisposition, ROOM_MESSAGE_QUEUED_NOTICE, ROOM_MUTED_NOT_DELIVERED_NOTICE, ROOM_WAKE_NOTICE, parseMuteAnnouncementDetail, formatUserUnmuteAnnouncement } from './lib/room-delivery.js';
import { parseProcessTable, liveWorkChildren, workHold, keepAwakeUntil, mcpServerSignatures, createTransferHold, WORK_HOLD_LEASE_MS } from './lib/work-hold.js';
import { keepAwakeMode, powerHoldFlags, createPowerHold, POWER_HOLD_TICK_MS } from './lib/power-hold.js';
import { unmuteChoiceValue, ROOM_MUTE_ACTION_ID, ROOM_MUTE_KIND } from './lib/room-mute-cards.js';
import { quotedField, peerField, frameSafeBody, PEER_NAME_MAX } from './lib/peer-text.js';
import { createRoomReplyWaiters } from './lib/room-reply-waiters.js';
import { checkOutboundText } from './lib/outbound-text.js';
import { createAgentChatHandlers, probeJoinedRoom, roomAgentLabel } from './lib/agent-chat.js';
import { createJournalMediaRouter, chooseNarration } from './lib/journal-media.js';
import { beginInflightInput, hasInflightInput } from './lib/inflight-input.js';
import { createItemTurnRouter } from './lib/items-turn.js';
import { INTEGRATION_FEATURE, markerIntegrationSource } from './lib/integration-text.js';
import { createItemAttachmentSaver } from './lib/item-attachments.js';
import { createSecretRequests, isOwnSecretFileName, requestSecretForSession } from './lib/secret-requests.js';
import { buildSecretLinks } from './lib/secret-links.js';
import { agentBlocks, sentNoteOf, tagSentNote, attachQueuedCleanup, runQueuedCleanup, markJournalOrigin, markBridgeOrigin, isBridgeOrigin, planQueueFlush, queuedCleanupOf } from './lib/queue-flush.js';
import { queueFlushNotice } from './lib/queue-flush-notice.js';
import {
  canSteerClaude, canSteerCodex, buildSteerLine, noteSteerWritten, applySteerLifecycle, decideSteerHold, noteSteerTurnOpened,
  beginSteerHold, endSteerHold, steerPendingTurn, takeUnstartedSteers, takeFailedSteer, resetClaudeSteer, claudeSteerEnabled,
  steerableEntryText, claudeItemSteerEnabled, steerCauseKinds, steerOriginFromCauses, STEER_NOTICE, STEER_PROMPT_SUPERSEDED_NOTICE,
} from './lib/claude-steer.js';
import { isCompactCommand, isCompactEntry, compactBatchSize, hasQueuedCompact, batchDeferralReason } from './lib/compact-priority.js';
import { attachPendingMediaMirror, pendingMediaMirror } from './lib/media-mirror.js';
import { seedJournalTitle, applyFallbackTitle, withSessionShort, titleMarkerFor, recordTitleEarned } from './lib/journal-title-seed.js';
import { createSummaryModel, parseSummaryProviders } from './lib/summary-model.js';
import { createSummaryModelNag } from './lib/summary-model-nag.js';
import { createApprovalKeyNotice } from './lib/approval-key-notice.js';
import { createLoginExpiryNotice, isLoginExpiredText, loginExpiredFromAssistantEvent, loginExpiredMessage, loginExpiredCardText, loginButtons } from './lib/login-expiry.js';
import { createTitleSummary } from './lib/title-summary.js';
import { activityStateChanged, truncateActivityDetail, shouldResumeThinkingAfterTool } from './lib/journal-activity.js';
import { streamRefFor, armReplyRef, settleReplyRef } from './lib/journal-stream.js';
import { contextFullToNative, briefContextReport } from './lib/context-command.js';
import { buildSessionStatus, contextTokensFromAssistantEvent, postCompactContextTokens, compactTriggerFrom, contextGaugeText, sessionContextWindow, claudeIdentityFromConfig, isSidechainEvent, hostVitals, boxVitals, boxVitalsDue, startCpuSampler, stopCpuSampler, statusRepaintDue } from './lib/session-status.js';
import { stallFromAssistantEvent, stallResetsAt } from './lib/stall-detector.js';
import { spawnModelFallback, stallModelFallback, isFableModel } from './lib/fable-fallback.js';
import { planSessionControl, validateControlParams, controlNotice, authorizeControl, mergeParkedSlot, JOURNAL_DEVICE_ID, JOURNAL_ONLY_ACTIONS, CONTROL_KINDS, TURN_STARTING_OPS, occupied as controlOccupied } from './lib/session-control.js';
import { noticeMeta, splitLeadingIcon, consentNoticeMeta, unseenNoticeMeta, roomNoticeMeta, controlNoticeKind, createSilentNotices, displayModeNoticesEnabled } from './lib/system-notice.js';
import { createSessionControlHandlers } from './lib/session-control-client.js';
import { armFromCoordinator, armFromStall, carryOnAfterSwitch, carryOnOf, dueResumes, dropResumeSlot, autoResumeDue, shouldCompactBefore, AUTO_RESUME_TEXT, BAD_MODEL_RECOVERY_TEXT, FABLE_SWITCH_TEXT } from './lib/auto-resume.js';
import { handoffConfig, handoffIdleSince, handoffDue, planHandoff, handoffTurnText, handoffNotice, preReapCompactCommand, noteTurnStart as notePreReapTurnStart } from './lib/pre-reap-handoff.js';
import {
  AGENT_CLAUDE,
  AGENT_CODEX,
  agentLabel,
  extractAgentFlag,
  normalizeAgent,
  resolveAgent,
} from './lib/agent-backend.js';
import {
  buildAgentHandoffPrompt,
  canSwitchAgent,
  getPersistedAgentState,
  matchSessionIdPrefix,
  mergeAgentStates,
  normalizeHistoryCursor,
  otherAgent,
  prependHandoffPrompt,
  resolveNativeSessionIdForPersistence,
  snapshotAgentState,
} from './lib/agent-handoff.js';
import { CodexExecSession, contentBlocksToCodexPrompt, normalizeCodexSandbox, normalizeCodexNetworkAccess } from './lib/codex-session.js';
import { CodexAppServerSession, codexInput } from './lib/codex-app-session.js';
import { codexForeignEnabled, codexForeignStaticBlock, createGuest } from './lib/codex-foreign-gate.js';
import { wireCodexAppSession } from './lib/codex-app-wiring.js';
import { stripJournalCreds, setBridgeConfigKeys } from './lib/journal-cred-scope.js';
import { buildClaudeSpawnEnv, buildCodexSpawnEnv, readClaudeVersion } from './lib/spawn-env.js';
import { createJournalReadProxy } from './lib/journal-read-proxy.js';
import { loopbackRefusal } from './lib/loopback-guard.js';
import { bridgeRestartResponse } from './lib/bridge-restart.js';
import { createApiAuth, viewerApiKey, apiAuthRefusal, namedSessionRoom, operatorHeaderPath } from './lib/api-auth.js';
import { createRunDir, headerRunRoot, healHeaderFile, writeHeaderFile } from './lib/header-files.js';
import { launchWithClaudePromptFile } from './lib/claude-prompt-file.js';
import { trimChatHistory, compactIdleRecords } from './lib/chat-history-cap.js';
import { codexBridgeInstructions, codexMcpPlan } from './lib/codex-mcp.js';
import { createMcpSecretStore, referencedSecretNames, skippedExtraNotice, validateMcpExtras } from './lib/mcp-secrets.js';
import { toolRoleFor } from './lib/tool-roles.js';
import { handleCodexControl, isCodexAuthError, offerCodexBuild, listCodexThreads, mergeCodexThreads } from './lib/codex-controls.js';
import { createCodexAccountReader, codexSessionOptions } from './lib/codex-account.js';
import { withCodexProviderKeys, restrictedModelRefusal, startableCodexModel } from './lib/codex-providers.js';
import { createCodexLimitsRefresher, createStreamStatusDebouncer, codexStreamFresh, BOX_STATUS_REPUBLISH_MS, accountKey, reconcileLimitsIdentity, claudeLimitsHeartbeatDue, shutdownLimitsWaitMs } from './lib/box-status.js';
import { noteAssistantUsage, takeTurnUsage, codexModelUsage } from './lib/usage-tokens.js';
import { CodexTelemetryReader, codexUsageFor } from './lib/codex-telemetry.js';

// Child processes get the .env keys only by allowlist (lib/journal-cred-scope.js).
setBridgeConfigKeys(BOOT_DOTENV_KEYS);

const DEFAULT_BRIDGE_CLAUDE_MD_PATH = path.join(__dirname, 'BRIDGE_CLAUDE.md');
const DEFAULT_BRIDGE_CODEX_MD_PATH = path.join(__dirname, 'BRIDGE_CODEX.md');
const DEFAULT_BRIDGE_COORDINATOR_MD_PATH = path.join(__dirname, 'BRIDGE_COORDINATOR.md');
const DEFAULT_BRIDGE_COORDINATOR_DIR = path.join(__dirname, 'coordinator');
const DEFAULT_BRIDGE_NOTICES_MD_PATH = path.join(__dirname, 'BRIDGE_NOTICES.md');
const FALLBACK_BRIDGE_PROMPT = 'You are running through a remote Matron bridge. The user interacts through chat, not a terminal.';
const FALLBACK_CODEX_BRIDGE_PROMPT = 'You are running through Matron chat. Work within the configured sandbox. Use native approval requests for actions requiring extra permission. Never post secrets in chat.';

// --- Config ---

const API_PORT = parseInt(process.env.MATRON_BRIDGE_API_PORT || '9802', 10);

// Gate mode refuses only what startup itself fails on. A value startup warns
// about and replaces is reported on stderr (key name only, never the value) and
// still passes.
if (PREFLIGHT_MODE === 'gate') {
  try {
    const env = process.env;
    const warnInvalid = (name, check) => {
      if (env[name] !== undefined && !check(env[name])) console.error(`[preflight] warning: ${name} is invalid and is replaced at startup`);
    };
    const port = parseInt(env.MATRON_BRIDGE_API_PORT || '9802', 10);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid MATRON_BRIDGE_API_PORT');
    warnInvalid('MATRON_DEFAULT_AGENT', value => !value || !!normalizeAgent(value));
    warnInvalid('MATRON_DEFAULT_MODEL', value => !value.trim() || isValidModelArg(value));
    warnInvalid('MATRON_DEFAULT_EFFORT', value => !value.trim() || isSpawnEffortArg(value));
    warnInvalid('MATRON_PERMISSION_MODE', value => !value || ['bypass', 'auto'].includes(value));
    warnInvalid('CODEX_SANDBOX_MODE', value => !value.trim() || ['read-only', 'workspace-write', 'danger-full-access'].includes(value.trim().toLowerCase()));
    // CODEX_NETWORK_ACCESS and the MATRON_CODE_UPDATE_* values fall back
    // silently at startup, so there is nothing to refuse or report.
    // Startup throws on this one.
    try { parseSummaryProviders(env.SUMMARY_PROVIDERS || undefined); } catch { throw new Error('invalid SUMMARY_PROVIDERS'); }
    warnInvalid('SHOW_FILE_UPLOAD_TIMEOUT_MS', value => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 300000);
  } catch (error) {
    console.error(`[preflight] ${error.message}`);
    process.exit(1);
  }
}

const ALLOWED_USER_IDS = (process.env.ALLOWED_USER_IDS || '')
  .split(',')
  .map(id => id.trim())
  .filter(Boolean);

const DEFAULT_WORKDIR = path.resolve(expandHome(process.env.DEFAULT_WORKDIR || process.cwd()));
// MATRON_DEFAULT_AGENT: the fallback under this box's journal-side default
// (Settings ▸ Devices, lib/box-defaults.js). Read the live default through
// defaultAgentNow(); this constant alone only decides legacy resumes.
const ENV_DEFAULT_AGENT = resolveAgent({ fallback: process.env.MATRON_DEFAULT_AGENT || AGENT_CLAUDE });
if (process.env.MATRON_DEFAULT_AGENT && !normalizeAgent(process.env.MATRON_DEFAULT_AGENT)) {
  console.warn(`[agent] Unknown MATRON_DEFAULT_AGENT=${JSON.stringify(process.env.MATRON_DEFAULT_AGENT)}; defaulting to claude.`);
}
// Box-wide default Claude model for FRESH starts (New Chat picker with no
// pick, /start without --model). A resumed room keeps the model it last ran
// on. Claude-only: Codex takes its model from its own config. Unset means
// fable; an unknown alias falls back to fable with a warning so a typo here
// can't make every spawn fail on a bogus --model.
const FALLBACK_DEFAULT_MODEL = 'fable';
const DEFAULT_MODEL = (() => {
  const raw = process.env.MATRON_DEFAULT_MODEL;
  if (!raw || !raw.trim()) return FALLBACK_DEFAULT_MODEL;
  if (!isValidModelArg(raw)) {
    console.warn(`[model] Unknown MATRON_DEFAULT_MODEL=${JSON.stringify(raw)}; using ${FALLBACK_DEFAULT_MODEL}. Try: ${VALID_ALIAS_HINT} (or a full claude-* name).`);
    return FALLBACK_DEFAULT_MODEL;
  }
  return normalizeModelArg(raw);
})();
// Box-wide default Claude effort for FRESH starts, passed as `--effort`
// exactly the way DEFAULT_MODEL is passed as `--model` (resolveEffort).
// Unset or empty means no flag: Claude Code's own default applies. An
// unknown level is dropped with a warning rather than handed to the CLI,
// which would warn and ignore it on every spawn.
const DEFAULT_EFFORT = (() => {
  const raw = process.env.MATRON_DEFAULT_EFFORT;
  if (!raw || !raw.trim()) return null;
  if (!isSpawnEffortArg(raw)) {
    console.warn(`[effort] Unknown MATRON_DEFAULT_EFFORT=${JSON.stringify(raw)}; using Claude Code's own default. Try: ${VALID_SPAWN_EFFORT_HINT}.`);
    return null;
  }
  return normalizeEffortArg(raw);
})();
const effortDefaultGuard = createEffortDefaultGuard();

// The `--effort` for a Claude spawn: the explicit option (a spawn's or the
// Coordinator's pick, or the live level a recreate carries), else the
// room's persisted level, else the user's default effort, else
// DEFAULT_EFFORT on a fresh start (defaultEffortNow), else xhigh when
// `model` (the spawn's --model) is an Opus-family model and nothing chose a
// level (resolveClaudeSpawnEffort). null as the option means "no flag"
// outright, like options.model === null. Returns { level, implied }.
function spawnEffortFor({ option, persisted, resumed, model }) {
  return resolveClaudeSpawnEffort({ option, persisted: persisted?.claudeEffort, fallback: defaultEffortNow(), resumed, model });
}
const CODEX_SANDBOX_MODE = normalizeCodexSandbox(process.env.CODEX_SANDBOX_MODE || 'danger-full-access');
const CODEX_NETWORK_ACCESS = normalizeCodexNetworkAccess(process.env.CODEX_NETWORK_ACCESS);
// Explicit rollback; never silently replay a failed app-server turn via exec.
const CODEX_APP_SERVER = process.env.MATRON_CODEX_TRANSPORT !== 'exec';
// Opt-in: Codex sessions take turns another person started, each in a thread
// of its own behind a gate hook the bridge verifies first (docs/codex.md).
const CODEX_FOREIGN_TURNS = codexForeignEnabled();
const codexThreadLists = new Map();
// Box-wide default for print-mode Claude sessions: 'bypass' spawns with
// --dangerously-skip-permissions, 'auto' with Claude Code's auto permission
// mode + the Matron permission-card prompt tool. Bypass is the default —
// auto mode blocks too much routine work to impose on every session — so
// auto is opt-in, per box here or per session via --auto.
const MATRON_PERMISSION_MODE = process.env.MATRON_PERMISSION_MODE || 'bypass';
if (!['bypass', 'auto'].includes(MATRON_PERMISSION_MODE)) {
  console.warn(`[permissions] Unknown MATRON_PERMISSION_MODE=${JSON.stringify(process.env.MATRON_PERMISSION_MODE)}; defaulting to bypass.`);
}
const DEFAULT_BYPASS_MODE = MATRON_PERMISSION_MODE !== 'auto';
// Claude Code exits 1 on --dangerously-skip-permissions under root unless
// IS_SANDBOX=1 (lib/permission-prompt.js isRootOutsideSandbox). Say so once
// at boot; each affected spawn also downgrades to auto and warns the room.
if (isRootOutsideSandbox()) {
  console.warn(`[permissions] ${ROOT_BYPASS_WARNING}`);
} else if (managedBypassDisabled()) {
  console.warn(`[permissions] ${MANAGED_BYPASS_WARNING}`);
}
// Idle reaping: a session is killed if no activity (incoming user message OR
// outgoing assistant text posted to the chat) is observed within this window.
// Sessions are resumable, so the next user message will respawn claude with
// --resume. Set to 0 to disable.
// Default 1h. Reaping is silent and the next user message auto-resumes the
// session via the existing path, so the only cost is a few-second resume on
// re-entry — well worth it on memory-constrained hosts where idle sessions
// previously piled up for a full day (~1G each with default extras). Override
// via SESSION_IDLE_TIMEOUT_MS (set to 86400000 to restore the old 24h
// behaviour, or 0 to disable the reaper entirely).
const SESSION_IDLE_TIMEOUT_MS = parseInt(process.env.SESSION_IDLE_TIMEOUT_MS || '3600000', 10);
const SESSION_IDLE_CHECK_MS = parseInt(process.env.SESSION_IDLE_CHECK_MS || '300000', 10);
// Host CPU/RAM on box_status: sampled every HOST_VITALS_SAMPLE_MS (CPU is the
// busy share over that whole interval), sent when either reading has moved by
// HOST_VITALS_DELTA_PCT points since the last send, and at least every
// HOST_VITALS_HEARTBEAT_MS (the web client greys out a reading older than 60 s,
// see HOST_VITALS_STALE_MS in matron-web). The heartbeat is only checked after
// a sample, so the sample interval is capped at the heartbeat.
const HOST_VITALS_HEARTBEAT_MS = Math.max(5000, parseInt(process.env.HOST_VITALS_HEARTBEAT_MS || '45000', 10) || 45000);
const HOST_VITALS_SAMPLE_MS = Math.min(
  HOST_VITALS_HEARTBEAT_MS,
  Math.max(5000, parseInt(process.env.HOST_VITALS_SAMPLE_MS || '10000', 10) || 10000),
);
const HOST_VITALS_DELTA_PCT = parseInt(process.env.HOST_VITALS_DELTA_PCT || '8', 10);
let lastBoxVitalsSent = null; // { cpu_pct, ram_pct, at } of the last send that went out
// Pre-reap handoff (lib/pre-reap-handoff.js): shortly before the reap, while
// the prompt cache is still warm, an idle session is asked to refresh its
// mission status and is compacted when its context is large. Off when the
// reaper is off, or when MATRON_PRE_REAP_HANDOFF_IDLE_MS is not shorter
// than the reap timeout (the handoff would never run first).
const PRE_REAP_HANDOFF = handoffConfig(process.env, { reapTimeoutMs: SESSION_IDLE_TIMEOUT_MS });

// Restart carry-on window. A turn interrupted by a bridge restart is offered
// a "Carry on" card at the next boot, but only if the conversation was active
// within this window — measured from the marker's last touch, so a long turn
// that was still working right before the crash still qualifies. Deliberately
// NOT reusing SESSION_IDLE_TIMEOUT_MS: that answers a different question (how
// long to hold memory for an idle session), and 1h would mean restarting the
// bridge before a long meeting silently loses the card.
const RESTART_CARRY_ON_MAX_AGE_MS = parseInt(process.env.MATRON_RESTART_CARRY_ON_MAX_AGE_MS || '21600000', 10);
// Restart onto new code by itself (lib/code-update-restart.js): poll the
// checkout's HEAD reflog, let a landed update settle, then exit for the
// supervisor at the first poll with no session mid-turn — never while a
// turn runs (a production deploy shell was once killed by the old 30 min
// cap), unless MATRON_CODE_UPDATE_FORCE_AFTER_MS opts a box in.
// MATRON_CODE_UPDATE_RESTART=0 switches it off.
const CODE_UPDATE_RESTART = codeUpdateRestartEnabled(process.env.MATRON_CODE_UPDATE_RESTART);
const CODE_UPDATE_POLL_MS = parseCodeUpdateMs(process.env.MATRON_CODE_UPDATE_POLL_MS, CODE_UPDATE_POLL_DEFAULT_MS);
const CODE_UPDATE_SETTLE_MS = parseCodeUpdateMs(process.env.MATRON_CODE_UPDATE_SETTLE_MS, CODE_UPDATE_SETTLE_DEFAULT_MS);
const CODE_UPDATE_WARN_EVERY_MS = parseCodeUpdateMs(process.env.MATRON_CODE_UPDATE_WARN_EVERY_MS, CODE_UPDATE_WARN_EVERY_DEFAULT_MS);
const CODE_UPDATE_FORCE_AFTER_MS = parseCodeUpdateMsOrOff(process.env.MATRON_CODE_UPDATE_FORCE_AFTER_MS, CODE_UPDATE_FORCE_AFTER_DEFAULT_MS);
// A self-restart that had to cut turns off (FORCE_AFTER, opt-in) leaves this
// stamp; the next boot resumes those chats by itself instead of carding
// them. MATRON_CODE_UPDATE_AUTO_CARRY_ON=0 keeps the tap.
const CODE_UPDATE_AUTO_CARRY_ON = codeUpdateAutoCarryOnEnabled(process.env.MATRON_CODE_UPDATE_AUTO_CARRY_ON);
const SELF_RESTART_STAMP_FILE = path.join(os.homedir(), '.matron-bridge-self-restart.json');
// A restart nobody planned (the bridge was killed, crashed, or was restarted
// under running turns) resumes the chats it cut off by itself too
// (lib/restart-auto-carry-on.js): staggered, only recent turns, and back to
// cards when the bridge keeps dying. MATRON_RESTART_AUTO_CARRY_ON=0 keeps
// the tap.
const RESTART_AUTO_CARRY_ON = restartAutoCarryOnEnabled(process.env.MATRON_RESTART_AUTO_CARRY_ON);
// Chats with only background work running keep the card unless this is on.
const RESTART_AUTO_CARRY_ON_BACKGROUND = restartAutoCarryOnBackgroundEnabled(process.env.MATRON_RESTART_AUTO_CARRY_ON_BACKGROUND);
const RESTART_AUTO_CARRY_ON_FILE = path.join(os.homedir(), '.matron-bridge-restart-auto-carry-on.json');
// Chats waiting for their staggered resume, by conversation id. Anything
// else that resumes one first (the user writing to it, a reminder) takes it
// out, and its turn in the stagger then does nothing.
const pendingRestartAutoCarryOn = new Map();
// The same chats on disk, so a bridge that dies again while they wait finds
// them at its next boot (lib/restart-auto-carry-on.js takeWaiting).
const RESTART_AUTO_CARRY_ON_WAITING_FILE = path.join(os.homedir(), '.matron-bridge-restart-auto-carry-on-waiting.json');
const waitingRestartAutoCarryOn = new Map();
// A write that failed leaves the file naming a chat that no longer waits:
// it is tried again at every later way out of the wait.
let restartAutoCarryOnWaitingUnsaved = false;
function saveRestartAutoCarryOnWaitingNow() {
  const saved = saveRestartAutoCarryOnWaiting(RESTART_AUTO_CARRY_ON_WAITING_FILE, [...waitingRestartAutoCarryOn.values()]);
  restartAutoCarryOnWaitingUnsaved = !saved;
  if (!saved) {
    try { console.warn(`[inflight] could not write ${RESTART_AUTO_CARRY_ON_WAITING_FILE}`); } catch { /* logging must never throw */ }
  }
  return saved;
}
// Chats that came back before this boot had read the previous boot's waiting
// list (a message can arrive first): the list must not bring them back.
let restartAutoCarryOnBackEarly = new Set();
// The restart note a waiting chat carried, when something else brought the
// chat back: shown in it, never sent as a turn.
function showRestartAutoCarryOnNote(rec) {
  if (!rec?.note) return;
  journalPublishNotice(rec.convoId, `📝 This chat was resumed another way, so the note it left before the restart was not sent to it: "${rec.note}"`);
  heldRestartNotes.sent(heldRestartNotes.peek(rec.convoId));
}
// Take a chat out of the wait, in memory and on disk. Every way out goes
// through here, so the file never names a chat that is no longer waiting.
// `ownTurn`: its staggered turn has come and deals with the note itself.
function dropRestartAutoCarryOn(convoId, { ownTurn = false } = {}) {
  if (restartAutoCarryOnBackEarly) restartAutoCarryOnBackEarly.add(convoId);
  pendingRestartAutoCarryOn.delete(convoId);
  const rec = waitingRestartAutoCarryOn.get(convoId);
  if (waitingRestartAutoCarryOn.delete(convoId) || restartAutoCarryOnWaitingUnsaved) saveRestartAutoCarryOnWaitingNow();
  if (!ownTurn) showRestartAutoCarryOnNote(rec);
}
// Every way a chat comes back registers its session (SessionMap.set), which
// takes it out the moment anything else brings it back.
function supersedeRestartAutoCarryOn(session) {
  for (const id of [session?.journalConvoId, session?.claudeSessionId]) if (id) dropRestartAutoCarryOn(id);
}
// Restart before the heap runs out (lib/heap-guard.js): over
// MATRON_HEAP_RESTART_PCT of the V8 heap limit for five minutes, restart at
// the first moment no session holds work; over MATRON_HEAP_FORCE_PCT for a
// minute, restart at once. MATRON_HEAP_GUARD=0 switches it off.
const HEAP_GUARD = !/^(0|false|off|no)$/i.test(String(process.env.MATRON_HEAP_GUARD ?? '').trim());
const HEAP_SOFT_PCT = parseHeapPct(process.env.MATRON_HEAP_RESTART_PCT, HEAP_SOFT_DEFAULT_PCT);
const HEAP_HARD_PCT = parseHeapPct(process.env.MATRON_HEAP_FORCE_PCT, HEAP_HARD_DEFAULT_PCT);
// Kill a bridge whose main thread has run no JavaScript for this long
// (lib/stall-watchdog.js); 0 switches it off.
const STALL_EXIT_MS = parseStallMs(process.env.MATRON_STALL_EXIT_MS);
// The out-of-memory score adjustment given to every agent process the bridge
// starts (Linux; its children inherit it), so a machine that runs out of
// memory loses one session's runaway command and not the bridge
// (lib/oom-victim.js); 0 leaves the processes as they are.
const SESSION_OOM_SCORE_ADJ = parseOomScoreAdj(process.env.MATRON_SESSION_OOM_SCORE_ADJ);
function markSessionProcess(pid) {
  if (SESSION_OOM_SCORE_ADJ > 0) preferAsOomVictim(pid, { adj: SESSION_OOM_SCORE_ADJ });
}
// Notice kinds published as silent events: shown in the chat, but no push
// and never counted unread. MATRON_SILENT_NOTICE_KINDS, when set, decides.
// Otherwise, only with MATRON_DISPLAY_MODE_NOTICES=1, the user's display mode
// (hello_ok's settings and live settings frames, wired in the publisher's
// onSettings) picks them. With neither, nothing is silent.
// Applied in one place, noticeSilent(). See lib/system-notice.js.
const silentNotices = createSilentNotices({
  envValue: process.env.MATRON_SILENT_NOTICE_KINDS,
  displayModeNotices: displayModeNoticesEnabled(process.env.MATRON_DISPLAY_MODE_NOTICES),
  warn: (m) => console.warn(`[notice] ${m}`),
});
// Notes a session left itself with reminder_create restart_note (lib/restart-notes.js).
const restartNotes = createRestartNotes({ file: path.join(os.homedir(), '.matron-bridge-restart-notes.json') });
// The notes of chats whose background work a restart cut off: each stays in
// the file until that chat's "Carry on" card is published, then waits here
// for the tap, which sends the whole note (carryOnFromButton).
const heldRestartNotes = createHeldNotes({
  discard: (entries) => restartNotes.discard(entries),
  log: (m) => { try { console.warn(m); } catch { /* logging must never throw */ } },
});

// Resume-readiness gate (iv-mode). A freshly-spawned `claude --resume` takes
// several seconds to load the transcript — and longer if it auto-compacts —
// far longer than the 500ms paste→Enter window in sendText. Typing the first
// message in immediately drops it (the paste lands in a not-ready input box and
// the Enter is swallowed). So we HOLD post-resume messages and only flush them
// once the TUI goes idle-and-ready: PTY output quiesces for QUIET_MS AND the
// screen shows the idle input box (no "esc to interrupt"). HARDCAP_MS is the
// backstop so a message is never lost if readiness is never detected.
const RESUME_READY_QUIET_MS = parseInt(process.env.RESUME_READY_QUIET_MS || '800', 10);
const RESUME_READY_HARDCAP_MS = parseInt(process.env.RESUME_READY_HARDCAP_MS || '120000', 10);
const MAX_MSG_LENGTH = 32768;  // practical size limit for one chat message
const DEBUG = process.env.DEBUG === '1';
const INTERACTIVE_MODE = process.env.MATRON_INTERACTIVE_MODE === '1';
// Mid-turn steering (lib/claude-steer.js): a message that arrives while a turn
// runs is written into the running turn through flushQueue instead of
// waiting in the busy queue. Covers print-mode Claude (written to stdin) and,
// for typed messages, Codex sessions on the app-server transport (native
// turn/steer, the same path a Send tap takes); codex exec sessions keep
// queueing. Two switches, one per kind of message:
//   - typed in a conversation: off by default, messages queue in Matron unless
//     MATRON_CLAUDE_QUEUE_IN_MATRON=0|false|off;
//   - a reply or tap on a tracker item: on by default, unless
//     MATRON_CLAUDE_QUEUE_ITEM_REPLIES=1|true|on.
// CLAUDE_STEER_ENABLED is true when either is on: it turns on the stdin
// bookkeeping every steered write needs (lifecycle uuids, steer holds).
const CLAUDE_CHAT_STEER_ENABLED = claudeSteerEnabled(process.env);
const CLAUDE_ITEM_STEER_ENABLED = claudeItemSteerEnabled(process.env);
// How long a steered message may wait unread before the running step is moved
// to the background (lib/reply-background.js). 0 turns that off.
const REPLY_BACKGROUND_AFTER_MS = replyBackgroundAfterMs(process.env);
const CLAUDE_STEER_ENABLED = CLAUDE_CHAT_STEER_ENABLED || CLAUDE_ITEM_STEER_ENABLED;
const CLAUDE_STEER_CAUSE_KINDS = steerCauseKinds({ chat: CLAUDE_CHAT_STEER_ENABLED, items: CLAUDE_ITEM_STEER_ENABLED });
// Both switches also cover a running Codex app-server turn, which takes input
// mid-turn too (tryCodexSteerEntry).
// The ~/.claude-matrix-* state file names below are historical; renaming them
// would need a migration.
const SESSIONS_FILE = path.join(os.homedir(), '.claude-matrix-sessions.json');
// Size of the sessions file at its last read or write, for the [heap] log
// lines. Declared up here: the file is first read during module load.
let sessionsFileStats = null;
// One-time "Bridge online" marker — see lib/announce-once.js.
const ANNOUNCE_MARKER_FILE = path.join(os.homedir(), '.claude-matrix-announced.json');
// Durable folder history for the picker (`recent_folders` RPC) — outlives
// the session records above, which stale-resume cleanup deletes.
const RECENT_FOLDERS_FILE = path.join(os.homedir(), '.matron-bridge-folders.json');
// /timer scheduled messages — persisted separately from the session store so
// a pending timer outlives the idle reaper, session restarts, and full
// bridge restarts (re-armed in main() via timerStore.init()).
const TIMERS_FILE = path.join(os.homedir(), '.matron-bridge-timers.json');
// Guest-side keep-awake marker, derived from TIMERS_FILE on every save (see
// writeKeepAwakeMarker): {until: epoch-ms} while any reminder was set with
// hold_awake, absent otherwise. The dev host's vm-idle-stop probe reads it
// next to the timers file and treats an unexpired `until` as activity, so a
// box carrying such a reminder is not wound down before it fires.
const KEEPAWAKE_FILE = path.join(os.homedir(), '.matron-bridge-keepawake.json');
// In-flight turn markers for restart carry-on — written at turn start, removed
// at turn end, reconciled at the next boot (see lib/inflight-marker.js).
const INFLIGHT_FILE = path.join(os.homedir(), '.matron-bridge-inflight.json');
// Outgoing room-file transfers (lib/transfer-sender.js): one job per file
// still going up or awaiting its outcome, so a restart resumes the upload.
const TRANSFERS_FILE = path.join(os.homedir(), '.matron-bridge-transfers.json');
// Built next to the send_attachment handler; a `let` so the journal frame
// and reconnect callbacks, which can fire before that point, see null
// rather than a temporal-dead-zone throw.
let transferSender = null;
// Incoming room files (lib/transfer-receiver.js): downloads still in flight
// or awaiting their receipt, and every file saved, for the inbox sweep.
const TRANSFER_INBOX_FILE = path.join(os.homedir(), '.matron-bridge-inbox.json');
let transferReceiver = null;

// Generate MCP config with resolved paths (--mcp-config requires a file, not inline JSON).
// The on-disk baseline assumes Linux (xvfb-run wraps the browser MCP); on macOS we
// strip that wrapper before writing the generated file so the server actually starts
// instead of failing with `spawn xvfb-run ENOENT`.
//
// mcp-config.json has two sections:
//   `mcpServers` — always-on (ask-user) — every session gets these
//   `mcpExtras`  — opt-in groups keyed by name (e.g. `browser`) — selected per
//                  session via flags on /start, /resume, /workdir
// Per opt-in combination we write a separate generated file (`.mcp-config-
// generated[.<extras>].json`) and pass its path to claude. Each browser stack
// is ~400M resident, so defaulting to none keeps lightweight sessions lean.
// `share` is likewise opt-in: OFF unless SHOW_FILE_DEFAULT_ON=1 is set in the
// bridge's environment (the operator launch path sets it so operator sessions
// keep show_file), or a session passes `--share`.
// A gitignored mcp-config.local.json overlays the committed config: extra
// servers or whole `mcpExtras` groups for this machine only (e.g. circleci).
// Edits need a bridge restart — the merge happens once, here.
function loadLocalMcpOverlay() {
  const p = path.join(__dirname, 'mcp-config.local.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    if (PREFLIGHT_MODE === 'gate') console.error('[preflight] warning: mcp-config.local.json is malformed and is ignored at startup');
    console.warn(`[mcp-config] Ignoring malformed mcp-config.local.json: ${e.message}`);
    return null;
  }
}
const RAW_MCP_CONFIG = mergeMcpConfigs(
  JSON.parse(fs.readFileSync(path.join(__dirname, 'mcp-config.json'), 'utf-8')),
  loadLocalMcpOverlay(),
);
// The flags /start, /resume, /restart and /workdir accept: one per mcpExtras
// block in the merged config.
// claude.ai connectors (lib/claudeai-connectors.js): off unless the config
// lists connector tools. The `--connectors` flag exists only when it can do
// something, and BRIDGE_CLAUDEAI_CONNECTORS=1 turns it on for every session.
// `connectors` is the name of the flag, so an mcpExtras group of that name is
// ignored rather than letting one flag mean two things.
if (Object.prototype.hasOwnProperty.call(RAW_MCP_CONFIG.mcpExtras || {}, CONNECTORS_EXTRA)) {
  console.warn(`[connectors] "${CONNECTORS_EXTRA}" is reserved for claude.ai connectors; ignoring the mcpExtras group of that name. Rename it to keep using it.`);
  delete RAW_MCP_CONFIG.mcpExtras[CONNECTORS_EXTRA];
}
const CONNECTOR_POLICY = parseConnectorPolicy(RAW_MCP_CONFIG.connectors);
for (const w of CONNECTOR_POLICY.warnings) console.warn(`[connectors] ${w}`);
const CONNECTORS_AVAILABLE = hasEnabledConnectors(CONNECTOR_POLICY);
const KNOWN_MCP_EXTRAS = [...knownMcpExtras(RAW_MCP_CONFIG), ...(CONNECTORS_AVAILABLE ? [CONNECTORS_EXTRA] : [])];
if (process.env.BRIDGE_CLAUDEAI_CONNECTORS === '1' && !CONNECTORS_AVAILABLE) {
  console.warn('[connectors] BRIDGE_CLAUDEAI_CONNECTORS=1 but no connector lists any tool in mcp-config(.local).json "connectors"; connectors stay off.');
}
// Per-machine baseline of extras applied to every session: the names in
// MCP_DEFAULT_EXTRAS (e.g. "circleci") plus share's own opt-in above.
const DEFAULT_MCP_EXTRAS_RAW = effectiveExtras(
  parseDefaultExtras(process.env.MCP_DEFAULT_EXTRAS),
  [...resolveDefaultExtras(process.env.SHOW_FILE_DEFAULT_ON), ...(process.env.BRIDGE_CLAUDEAI_CONNECTORS === '1' ? [CONNECTORS_EXTRA] : [])],
);
const mcpConfigPathCache = new Map(); // sorted-extras-key -> generated file path

// Secrets for extras (lib/mcp-secrets.js): one 0600 file per name, outside the
// repo. The generated config below holds file paths and variable names only.
const MCP_SECRET_STORE = createMcpSecretStore({ dir: path.join(os.homedir(), '.secrets', 'mcp-extras') });
for (const problem of validateMcpExtras(RAW_MCP_CONFIG)) console.warn(`[mcp-config] ${problem}`);

// The generated config for one session's extras and the extras left out because a secret they name
// has not been stored yet. `connectors`: the session uses claude.ai connectors. Its generated file
// keeps the bridge's own servers fully loaded under tool search (`alwaysLoad`) and lives beside the
// ordinary one.
function mcpForSpawn(extras = [], { connectors = false } = {}) {
  const { config, extras: active, skipped } = buildMcpServers({
    baseConfig: RAW_MCP_CONFIG,
    extras,
    askUserBaseDir: __dirname,
    secrets: MCP_SECRET_STORE,
  });
  const key = [active.join(','), ...skipped.map((s) => s.extra)].join('|') + (connectors ? '|connectors' : '');
  let p = mcpConfigPathCache.get(key);
  if (!p) {
    // Connector files start `.mcp-config-generated-connectors`; ordinary ones
    // never have a `-` straight after `generated`, so no extras name collides.
    const suffix = active.length ? '.' + active.join('-') : '';
    p = path.join(__dirname, `.mcp-config-generated${connectors ? '-connectors' : ''}${suffix}.json`);
    fs.writeFileSync(p, JSON.stringify(connectors ? withAlwaysLoad(config, INFRA_ALWAYS_LOAD_SERVERS) : config, null, 2));
    mcpConfigPathCache.set(key, p);
  }
  return { path: p, skipped };
}

function mcpConfigPathFor(extras = [], opts = {}) {
  return mcpForSpawn(extras, opts).path;
}

// Said in chat once the session exists (sendToRoom journals only for a
// registered session), for each extra that was left out.
function postSkippedExtrasNotice(roomId, skipped) {
  for (const entry of skipped || []) {
    Promise.resolve(sendToRoom(roomId, skippedExtraNotice(entry))).catch(() => {});
  }
}

// Servers kept fully loaded when tool search is forced on for connector sessions.
const INFRA_ALWAYS_LOAD_SERVERS = ['ask-user', 'show-file'];

// Whether this session really uses connectors: the extra is on AND the gate
// that enforces the allow list can run (managed settings may stop the bridge's
// inline hooks). When it cannot, the session stays strict and says why.
// `claude --version` for the binary a session would launch, read on every
// connectors launch (no cache: a later install or PATH change must be seen).
// With the PATH a session gets (node's bin first), not the bridge's own, and
// the session's workdir, which Windows searches before PATH.
function installedClaudeVersion(cwd) {
  return readClaudeVersion({ cwd, exec: execFileSync });
}

function connectorsEnabledFor(extras, cwd) {
  if (!CONNECTORS_AVAILABLE || !extras.includes(CONNECTORS_EXTRA)) return { on: false, refusal: null };
  const refusal = connectorsBlockedReason(managedHookPolicy(), installedClaudeVersion(cwd));
  if (refusal) console.warn(`[connectors] ${refusal}`);
  return { on: !refusal, refusal };
}

// Said in chat once the session exists (sendToRoom journals only for a
// registered session), like postSkippedExtrasNotice.
function postConnectorsRefusal(roomId, refusal) {
  if (refusal) Promise.resolve(sendToRoom(roomId, refusal)).catch(() => {});
}

// What a connectors session adds to its inline --settings: local servers kept
// from loading, plus the allow-list gate's policy (lib/claudeai-connectors.js).
function connectorFenceFor(cwd, extras) {
  const own = Object.keys(buildMcpServers({ baseConfig: RAW_MCP_CONFIG, extras, askUserBaseDir: __dirname, secrets: MCP_SECRET_STORE }).config.mcpServers);
  const { deniedMcpServers, gatePolicy, warnings } = connectorSettingsFragment({
    own, policy: CONNECTOR_POLICY.servers, localNames: discoverLocalMcpServerNames({ cwd }),
  });
  for (const w of warnings) console.warn(`[connectors] ${w}`);
  return { deniedMcpServers, gatePolicy };
}

// Eagerly materialise the default (no-extras) config so the file exists on
// disk by the time any session spawns. Per-extras variants are generated
// lazily on first use.
if (!PREFLIGHT_MODE) mcpConfigPathFor([]);
// Every server a session of this bridge can be running — the always-on set
// and each extras group, local overlay included — resolved exactly as the
// spawn resolves them (absolute paths, macify). The idle reaper uses these
// to tell claude's own MCP servers from work in flight (lib/work-hold.js).
const MCP_SERVER_SIGNATURES = mcpServerSignatures(
  [[], ...KNOWN_MCP_EXTRAS.map((ex) => [ex])].flatMap((extras) =>
    Object.values(buildMcpServers({ baseConfig: RAW_MCP_CONFIG, extras, askUserBaseDir: __dirname,
      // Whether or not a secret is stored yet, so a later one is still recognised.
      secrets: { has: () => true, fileFor: (n) => MCP_SECRET_STORE.fileFor(n) } }).config.mcpServers)),
);
// Drop (and warn about) any machine default that names an extra no config block
// defines. buildMcpServers would silently ignore it at spawn time, so filtering
// here keeps /start and /restart from advertising an extra that never loads.
const DEFAULT_MCP_EXTRAS = DEFAULT_MCP_EXTRAS_RAW.filter((ex) => {
  if (KNOWN_MCP_EXTRAS.includes(ex)) return true;
  if (PREFLIGHT_MODE === 'gate') console.error('[preflight] warning: MCP_DEFAULT_EXTRAS names an unknown extra, ignored at startup');
  console.warn(`[mcp-config] MCP_DEFAULT_EXTRAS lists "${ex}" but no mcpExtras["${ex}"] block exists (in mcp-config.json or mcp-config.local.json); it will be ignored.`);
  return false;
});

// Plugin MCP servers (context7, serena, …) load from this dir. Default: a
// bridge-owned EMPTY dir so sessions are lean (no plugin MCPs) while ~/.claude
// — creds, transcripts, --resume — stays untouched. Point BRIDGE_PLUGIN_CACHE_DIR
// at the real cache (~/.claude/plugins) or a curated subset to re-enable plugins.
const PLUGIN_CACHE_DIR = process.env.BRIDGE_PLUGIN_CACHE_DIR
  ? expandHome(process.env.BRIDGE_PLUGIN_CACHE_DIR)
  : path.join(os.homedir(), '.claude-matrix-bridge', 'empty-plugin-cache');
try {
  if (!PREFLIGHT_MODE) fs.mkdirSync(PLUGIN_CACHE_DIR, { recursive: true });
} catch (e) {
  console.warn(`[plugin-cache] Could not create ${PLUGIN_CACHE_DIR}: ${e.message}`);
}
const WHISPER_MODEL_PATH = process.env.WHISPER_MODEL_PATH || path.join(os.homedir(), '.local/share/whisper-cpp/models/ggml-small.bin');
const WHISPER_LANGUAGE = process.env.WHISPER_LANGUAGE || 'en';
const WHISPER_PROMPT = resolveWhisperPrompt();
// Resolved per note: the vocabulary above plus the fleet's box names from the
// journal roster (lib/transcribe.js makeWhisperPrompt), once journalPublisher
// exists below.
let whisperPrompt = async () => WHISPER_PROMPT;

// Server label for room names: "box-3" → "3", fallback to SERVER_LABEL env var
const SERVER_LABEL = process.env.SERVER_LABEL || (() => {
  const hostname = os.hostname();
  const match = hostname.match(/^(\w+)-(\d+)/);
  if (match) return match[2]; // Just the number
  return hostname.slice(0, 4).toUpperCase();
})();
const HMAC_SECRET = process.env.HMAC_SECRET || '';
const VIEWER_BASE_URL = process.env.VIEWER_BASE_URL || '';
const LINK_EXPIRY_MS = parseInt(process.env.LINK_EXPIRY_MS || String(15 * 60 * 1000), 10);
// Short share links (lib/short-links.js): the links handed to people (pages,
// sensitive data, secret requests) go out as <viewer>/l/<code> unless
// MATRON_SHORT_LINKS=off. A store write failure falls back to the long link.
// File links in diff cards stay long: they are minted on every edit and read
// by the apps, never typed or pasted.
const shortLinkWriter = shortLinksEnabled() ? createShortLinkWriter({ file: shortLinksFile() }) : null;
const shortenLink = (url) => (url ? shortenViewerUrl(shortLinkWriter, url) : url);
const SHOW_FILE_MAX_BYTES = 50 * 1024 * 1024;
const SHOW_FILE_MAX_IN_FLIGHT = 2;
const SHOW_FILE_MAX_IN_FLIGHT_PER_SESSION = 1;
const SHOW_FILE_GLOBAL_BYTE_BUDGET = SHOW_FILE_MAX_IN_FLIGHT * SHOW_FILE_MAX_BYTES;
// Mutable global concurrency/byte budget, shared with processShowFile (which
// reserves before an upload and releases in its finally). An object so the
// extracted handler can mutate it by reference.
const showFileBudget = { inFlight: 0, reservedBytes: 0 };
// Retry dedup for show_file (lib/media-dedup-ledger.js). In-memory, TTL + size bounded.
const showFileDedupLedger = createMediaDedupLedger();
const SHOW_FILE_UPLOAD_TIMEOUT_MS = parseShowFileUploadTimeoutMs(
  process.env.SHOW_FILE_UPLOAD_TIMEOUT_MS,
);
const SHOW_FILE_ARTIFACT_ROOTS = (process.env.SHOW_FILE_ARTIFACT_ROOTS || '')
  .split(':')
  .filter(Boolean);
for (const artifactRoot of SHOW_FILE_ARTIFACT_ROOTS) {
  // Must be an absolute path to an existing DIRECTORY. A regular file passes
  // isAbsolute+exists but is later rejected by session pinning, which would leave
  // show_file advertised with no token supplied (fail-loud config convention).
  let artifactRootStat;
  try {
    artifactRootStat = fs.statSync(artifactRoot);
  } catch {
    artifactRootStat = null;
  }
  if (!path.isAbsolute(artifactRoot) || !artifactRootStat || !artifactRootStat.isDirectory()) {
    throw new Error(
      `Invalid SHOW_FILE_ARTIFACT_ROOTS entry (must be an absolute path to an existing directory): ${JSON.stringify(artifactRoot)}`,
    );
  }
}
const SECRETS_DIR = path.join(os.homedir(), '.secrets');
const SECRET_TTL_MS = 3600000; // 1 hour — how long a SUBMITTED value stays on disk after its turn is delivered (capped at 24 h from submission)
// Open secure-input requests, persisted like TIMERS_FILE / INFLIGHT_FILE above:
// a request now lives 24 h (SECRET_REQUEST_TTL_MS in lib/secret-requests.js),
// far longer than any bridge uptime guarantee, so the expiry timer is re-armed
// from this file at startup.
// It holds NO secret value and NO file path — see lib/secret-requests.js.
const SECRET_REQUESTS_FILE = path.join(os.homedir(), '.matron-bridge-secrets.json');
const BRIDGE_CLAUDE_MD_PATH = process.env.BRIDGE_CLAUDE_MD_PATH || DEFAULT_BRIDGE_CLAUDE_MD_PATH;
const BRIDGE_CODEX_MD_PATH = process.env.BRIDGE_CODEX_MD_PATH || DEFAULT_BRIDGE_CODEX_MD_PATH;
const BRIDGE_COORDINATOR_MD_PATH = process.env.BRIDGE_COORDINATOR_MD_PATH || DEFAULT_BRIDGE_COORDINATOR_MD_PATH;
// The playbook directory (spec 2026-10-01 coordinator routines): one file
// per procedure and per routine, appended to BRIDGE_COORDINATOR.md at boot.
const BRIDGE_COORDINATOR_DIR = process.env.BRIDGE_COORDINATOR_DIR || DEFAULT_BRIDGE_COORDINATOR_DIR;
// Optional second playbook directory, outside this checkout: a file there
// replaces the built-in file of the same name, and others are added.
const BRIDGE_COORDINATOR_OVERLAY_DIR = process.env.BRIDGE_COORDINATOR_OVERLAY_DIR || null;
// The notices block: how to file what the user needs to read as notices,
// appended at spawn while the user's `notices` setting is on.
const BRIDGE_NOTICES_MD_PATH = process.env.BRIDGE_NOTICES_MD_PATH || DEFAULT_BRIDGE_NOTICES_MD_PATH;

// Gemini client for room topic summarization
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

function loadBridgeSystemPrompt() {
  try {
    return fs.readFileSync(BRIDGE_CLAUDE_MD_PATH, 'utf-8').trim();
  } catch (e) {
    console.warn(`Could not read bridge Claude instructions from ${BRIDGE_CLAUDE_MD_PATH}: ${e.message}`);
    return FALLBACK_BRIDGE_PROMPT;
  }
}

const BRIDGE_SYSTEM_PROMPT = loadBridgeSystemPrompt();

function loadCodexBridgePrompt() {
  try {
    return codexBridgeInstructions(fs.readFileSync(BRIDGE_CODEX_MD_PATH, 'utf-8').trim(), CODEX_APP_SERVER);
  } catch (e) {
    console.warn(`Could not read Codex bridge instructions from ${BRIDGE_CODEX_MD_PATH}: ${e.message}`);
    return FALLBACK_CODEX_BRIDGE_PROMPT;
  }
}

const CODEX_BRIDGE_PROMPT = loadCodexBridgePrompt();

// The Coordinator's instruction block (spec 2026-09-23 §2b), appended to the
// system prompt / Codex developer instructions of the one room that holds
// the role. Read once at boot like the two prompt files above.
const COORDINATOR_BLOCK = loadCoordinatorBlock({
  readFile: (p) => fs.readFileSync(p, 'utf-8'),
  path: BRIDGE_COORDINATOR_MD_PATH,
  dir: BRIDGE_COORDINATOR_DIR,
  overlayDir: BRIDGE_COORDINATOR_OVERLAY_DIR,
  readDir: (d) => fs.readdirSync(d),
  log: console,
});

// BRIDGE_NOTICES.md, split into its every-session and Coordinator parts
// (lib/coordinator.js loadNoticesBlock). Read once at boot; whether it is
// appended is decided per spawn by the user's `notices` setting.
const NOTICES_BLOCKS = loadNoticesBlock({
  readFile: (p) => fs.readFileSync(p, 'utf-8'),
  path: BRIDGE_NOTICES_MD_PATH,
  log: console,
});

// Live-bash-output store (per-process). Tracks active matron-tee'd Bash commands
// so that tool_result events can write the corresponding .done sentinel.
const _rawLiveOutputTtl = parseInt(process.env.MATRON_LIVE_OUTPUT_TTL || '86400', 10);
const LIVE_OUTPUT_TTL = Number.isFinite(_rawLiveOutputTtl) && _rawLiveOutputTtl > 0 ? _rawLiveOutputTtl : 86400;
const liveOutputStore = createLiveOutputStore({ ttlSeconds: LIVE_OUTPUT_TTL });
if (!PREFLIGHT_MODE) {
  sweepOrphanedLogs(liveLogDir(), LIVE_OUTPUT_TTL);
  setInterval(() => liveOutputStore.gcExpired(), 60_000).unref();
}
if (!HMAC_SECRET || !VIEWER_BASE_URL) {
  console.warn('[viewer] HMAC_SECRET or VIEWER_BASE_URL unset — file links and secure secret/sensitive-data links disabled');
}

// Journal connection (see matron-journal's protocol design doc).
// JOURNAL_TOKEN_FILE takes precedence over JOURNAL_TOKEN when both are set;
// the file is read once at boot. Disabled (safe no-op) unless
// both the URL and a token resolve to non-empty strings — see
// createJournalPublisher's own warning for the disabled case.
const JOURNAL_WS_URL = process.env.JOURNAL_WS_URL || '';
function resolveJournalToken() {
  const file = process.env.JOURNAL_TOKEN_FILE || '';
  if (file) {
    try {
      return fs.readFileSync(file, 'utf-8').trim();
    } catch (e) {
      if (PREFLIGHT_MODE === 'gate') console.error('[preflight] warning: JOURNAL_TOKEN_FILE cannot be read');
      // The gate's output is relayed, so it never carries the path or the error text.
      else console.warn(`[journal] Could not read JOURNAL_TOKEN_FILE ${file}: ${e.message}`);
      return '';
    }
  }
  return (process.env.JOURNAL_TOKEN || '').trim();
}
const _journalToken = resolveJournalToken();
// Gate mode ends here: everything above is configuration; below is startup.
if (PREFLIGHT_MODE === 'gate') {
  if (!JOURNAL_WS_URL || !_journalToken) {
    console.error('[preflight] JOURNAL_WS_URL and journal token required');
    process.exit(1);
  }
  // The approval checks startup runs below: MATRON_LOCKED=1 needs a keys file,
  // and a set keys file must be usable. No nonce ledger, so nothing is read or
  // written beyond the keys file itself.
  try {
    const approval = readApprovalConfig(process.env, { journalWsUrl: JOURNAL_WS_URL });
    createApprovalGate({ keysFile: approval.keysFile, maxAgeMs: approval.maxAgeMs, noncesFile: null,
      journalHost: approval.journalHost, user: () => null, log: console });
  } catch {
    console.error('[preflight] invalid approval keys configuration');
    process.exit(1);
  }
  console.error('[preflight] ok');
  process.exit(0);
}
// Task & decision tracker (spec 2026-09-08). One client for the item_* tools
// and the inbound item-turn router — HTTP
// against the same host the media routes use, with the same bearer token.
// Built here rather than next to the handlers so the later wirings can share
// it; JOURNAL_ENABLED is not declared yet, hence the inline equivalent. With
// no journal configured the base URL is empty and every call resolves status
// 0, which the handlers turn into a 502 "journal unreachable" — a tool that
// says so beats one that throws.
const journalHttpBase = JOURNAL_WS_URL && _journalToken ? deriveMediaHttpBaseUrl(JOURNAL_WS_URL) : '';
const itemsClient = createItemsClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
// Agent-to-agent file transfers (/transfers routes): same base URL and token.
const transferClient = createTransferClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Titles and rolling summaries (lib/summary-model.js). The journal is the
// default summariser, reached with the same base URL and bearer token as the
// clients here; local provider keys are optional fallbacks.
const summaryModel = createSummaryModel({
  providers: process.env.SUMMARY_PROVIDERS || undefined,
  journalBaseUrl: journalHttpBase,
  journalToken: _journalToken,
  anthropicApiKey: process.env.SUMMARY_ANTHROPIC_API_KEY || '',
  anthropicModel: process.env.SUMMARY_ANTHROPIC_MODEL || undefined,
  onFallback: ({ provider, fallbackModel }) => console.warn(`Summariser ${provider} failed; falling back to ${fallbackModel}`),
  onUsage: (usage) => debug(`summary usage: ${JSON.stringify(usage)}`),
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  geminiClient: genAI,
  modelOverride: process.env.SUMMARY_MODEL || '',
});

// Missions & milestones (spec 2026-09-10): same base URL and token as the
// items client; a missing journal resolves status 0 → 502 in the handlers.
const missionsClient = createMissionsClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Projects (spec 2026-09-30 projects): same base URL and token; the
// project_* tools.
const projectsClient = createProjectsClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Coordinator consent approval (spec 2026-09-29 coordinator consent): same
// base URL and token; the consent_list / consent_decide tools.
const consentClient = createConsentClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Contacts and grants (spec: matron-journal 2026-10-02 matron-to-matron
// sharing, phase 1): same base URL and token; the contact_* and
// mission_share tools and the shared reads of mission_list / mission_get.
const sharingClient = createSharingClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Read state (spec: matron-journal 2026-09-30 read state): same base URL and
// token; the unseen_list / unseen_mine / unseen_flag tools.
const unseenClient = createUnseenClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
// Coordinator routines (spec: matron-journal 2026-10-01 coordinator
// routines): the routine_* tools' journal client.
const routinesClient = createRoutinesClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
// Coordinator briefings (spec: matron-journal 2026-10-04 latest briefing):
// the briefing_publish tool's journal client.
const briefingsClient = createBriefingsClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
// The Projects timeline's weekly stories: the timeline_week_read /
// timeline_week_write tools' journal client.
const timelineClient = createTimelineClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Memories (spec 2026-09-27): same base URL and token; the memory_* tools.
const memoryClient = createMemoryClient({
  baseUrl: journalHttpBase,
  token: _journalToken,
});

// Journal READ proxy (lib/journal-read-proxy.js): the loopback API forwards
// the journal search routes under the bridge's own token, so no session is
// spawned with JOURNAL_TOKEN / JOURNAL_TOKEN_FILE (lib/spawn-env.js).
//
// The loopback port is open to every local user, so the proxy is gated by a
// per-boot capability token. Children get it as a 0600 header FILE, never as
// an env value or argv: `curl -H @"$MATRON_JOURNAL_PROXY_HEADER_FILE"` reads
// the header from the file, whereas a token on curl's command line would be
// visible to other users in the process table. The file is `<Header>: <token>`
// in this process's private run directory (lib/header-files.js: under the
// state directory, not the temp folder, whose cleaners delete by age),
// removed on exit and rewritten by the heal timer below if it goes missing.
//
// The run directory holds the session API header files too.
let HEADER_RUN_DIR = null;
function ensureHeaderRunDir() {
  if (!HEADER_RUN_DIR) {
    HEADER_RUN_DIR = createRunDir(headerRunRoot());
    process.once('exit', () => { try { fs.rmSync(HEADER_RUN_DIR, { recursive: true, force: true }); } catch { /* best effort */ } });
  }
  return HEADER_RUN_DIR;
}
try {
  ensureHeaderRunDir();
} catch (e) {
  console.warn(`[api] could not create the header file directory under ${headerRunRoot()}: ${e.message}`);
}
const JOURNAL_PROXY_CAP_TOKEN = randomBytes(32).toString('hex');
const JOURNAL_PROXY_CAP_HEADER = 'x-matron-journal-proxy-token';
const JOURNAL_PROXY_HEADER_LINE = `X-Matron-Journal-Proxy-Token: ${JOURNAL_PROXY_CAP_TOKEN}`;
let JOURNAL_PROXY_HEADER_FILE = '';
if (journalHttpBase && HEADER_RUN_DIR) {
  try {
    JOURNAL_PROXY_HEADER_FILE = writeHeaderFile(path.join(HEADER_RUN_DIR, 'journal-proxy.header'), JOURNAL_PROXY_HEADER_LINE);
  } catch (e) {
    console.warn(`[journal] could not write the read-proxy header file; journal search is unavailable to sessions: ${e.message}`);
  }
} else if (journalHttpBase) {
  console.warn('[journal] no header file directory; journal search is unavailable to sessions');
}
// Windows: the per-boot token that gates POST /shutdown, written where
// restart.ps1 reads it (%LOCALAPPDATA%\matron-bridge\shutdown.token).
const SHUTDOWN_TOKEN = process.platform === 'win32' ? installShutdownToken() : null;
if (SHUTDOWN_TOKEN) {
  process.once('exit', () => { try { fs.rmSync(SHUTDOWN_TOKEN.file, { force: true }); } catch { /* best effort */ } });
}

const journalReadProxy = createJournalReadProxy({
  baseUrl: journalHttpBase,
  token: _journalToken,
  capabilityToken: JOURNAL_PROXY_CAP_TOKEN,
});

// Per-session tokens for the loopback API (lib/api-auth.js): each session's
// children get a 0600 header file in the private run directory above.
// MATRON_BRIDGE_API_AUTH=off turns the check off (the tokens are still
// issued), for a rollback without a code change.
const API_AUTH_ENFORCED = process.env.MATRON_BRIDGE_API_AUTH !== 'off';
const API_AUTH_DIR = HEADER_RUN_DIR;
const apiAuth = createApiAuth({ dir: API_AUTH_DIR, viewerKey: viewerApiKey(process.env.HMAC_SECRET || '') });
if (!API_AUTH_ENFORCED) console.warn('[api] MATRON_BRIDGE_API_AUTH=off: loopback API session tokens are not checked');
// Rewrite any header file that has gone missing, so a live session whose
// file something deleted gets it back without a restart (a respawn heals it
// at once: ensure() rewrites a missing file).
const HEADER_HEAL_INTERVAL_MS = 10 * 60 * 1000;
function healHeaderFiles() {
  const rooms = apiAuth.heal();
  if (rooms.length) console.warn(`[api] rewrote ${rooms.length} missing session token file(s): ${rooms.join(', ')}`);
  try {
    if (healHeaderFile(JOURNAL_PROXY_HEADER_FILE, JOURNAL_PROXY_HEADER_LINE)) console.warn('[journal] rewrote the missing read-proxy header file');
  } catch (e) {
    console.warn(`[journal] could not rewrite the read-proxy header file: ${e.message}`);
  }
}
setInterval(healHeaderFiles, HEADER_HEAL_INTERVAL_MS).unref();
// The operator token, for the owner's own scripts outside any session
// (lib/api-auth.js). Written once this process holds the API port (a second
// start that cannot bind must not replace the live bridge's file), and
// removed on exit only while it is still this process's.
function publishOperatorToken() {
  const file = operatorHeaderPath();
  try {
    apiAuth.writeOperatorFile(file);
    process.once('exit', () => { try { apiAuth.removeOperatorFile(file); } catch { /* best effort */ } });
  } catch (e) {
    console.warn(`[api] could not write the operator token file: ${e.message}`);
  }
}
// The session's header file path, '' when it could not be written.
function apiHeaderFileFor(roomId) {
  try { return apiAuth.ensure(roomId); } catch (e) {
    console.warn(`[api] could not write the session token file for ${roomId}: ${e.message}`);
    return '';
  }
}

// Which conversation is the user's Coordinator (spec 2026-09-23 §2a):
// GET /coordinator on the same host and token as the items/missions
// clients, cached (lib/coordinator.js). No journal configured → the base URL
// is empty, the role stays unknown, and every session spawns ordinary.
const coordinatorLookup = createCoordinatorLookup({
  baseUrl: journalHttpBase,
  token: _journalToken,
  log: console,
});

// The user's memories, cached for every session's spawn (spec 2026-09-27
// memories, "The index at spawn"; every session, not only the Coordinator,
// since 2026-09-29): lib/memory-lookup.js, refreshed on every hello_ok, on
// every `memory` event, on every `coordinator` event with role `assigned`,
// and throttled behind every spawn.
// memoryBlockNow({ coordinator, workdir }) renders whatever the cache holds
// for the three spawn builders (a resume goes through the same builders)
// and the live `assigned` turn — the memories in that session's audience
// (spec 2026-10-01 memory scopes): the global ones, its repo's (the repo
// name of its workdir, lib/repo-name.js), and every one for the
// Coordinator. One user per bridge token, so this is the session owner's
// memories only.
const memoryLookup = createMemoryLookup({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
const repoNames = createRepoNameLookup();
// The user's default model and effort for new chats (Settings in the apps,
// journal GET /defaults), over this box's MATRON_DEFAULT_MODEL /
// MATRON_DEFAULT_EFFORT. Same refresh points as memoryLookup, plus the
// journal's live `defaults` frame (onDefaultsFrame).
const userDefaults = createUserDefaultsLookup({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
// This box's own defaults for new sessions (journal PUT
// /devices/:id/defaults; spec docs/specs/box-defaults.md): the default
// agent, and a model and effort for that agent, over MATRON_DEFAULT_AGENT /
// _MODEL / _EFFORT. Filled from hello_ok and the live `box_defaults` frame
// (onBoxDefaultsFrame); empty against an older journal, so the env applies.
const boxDefaults = createBoxDefaultsStore({ identity: () => journalPublisher.identity() });
// Is a `claude` CLI on PATH? Resolved once; gates the Claude usage-limit reads
// (a Codex-only box has none, and each read would log `spawn claude ENOENT`).
const claudeSpawnable = createClaudeAvailability();
const codexSpawnable = () => process.platform !== 'win32' && detectCodexBinary();
let warnedBoxCodexUnavailable = false;
function defaultAgentInfo() {
  const info = resolveDefaultAgent({ box: boxDefaults.snapshot(), envAgent: ENV_DEFAULT_AGENT, codexAvailable: codexSpawnable });
  if (info.codexUnavailable && !warnedBoxCodexUnavailable) {
    warnedBoxCodexUnavailable = true;
    console.warn('[box-defaults] this box defaults to Codex but cannot spawn it; new sessions start as Claude');
  }
  return info;
}
// The agent a session started with no explicit choice runs as.
function defaultAgentNow() {
  return defaultAgentInfo().agent;
}
// Claude model and effort for a fresh start: the box's own (when Claude is
// its default agent), else the user's default, else the env.
// The box_defaults_set tool: a change to any of the user's boxes.
const boxDefaultsSetter = createBoxDefaultsSetter({ baseUrl: journalHttpBase, token: _journalToken });
function defaultModelNow() {
  return boxModelFor(AGENT_CLAUDE, { box: boxDefaults.snapshot(), defaultAgent: defaultAgentInfo().configured })
    ?? effectiveDefaultModel(userDefaults.snapshot().model, DEFAULT_MODEL);
}
function defaultEffortNow() {
  return boxEffortFor(AGENT_CLAUDE, { box: boxDefaults.snapshot(), defaultAgent: defaultAgentInfo().configured })
    ?? effectiveDefaultEffort(userDefaults.snapshot().effort, DEFAULT_EFFORT);
}
// Codex model and effort for a fresh start: the box's own when Codex is its
// default agent, else MATRON_CODEX_DEFAULT_MODEL / _EFFORT, else xhigh effort
// and Codex's own config for the model.
const CODEX_ENV_DEFAULTS = codexEnvDefaults(process.env);
function codexDefaultModelNow() {
  return boxModelFor(AGENT_CODEX, { box: boxDefaults.snapshot(), defaultAgent: defaultAgentInfo().configured })
    ?? CODEX_ENV_DEFAULTS.model;
}
function codexDefaultEffortNow() {
  return boxEffortFor(AGENT_CODEX, { box: boxDefaults.snapshot(), defaultAgent: defaultAgentInfo().configured })
    ?? CODEX_ENV_DEFAULTS.effort;
}
const memoryBlockNow = ({ coordinator, workdir }) => renderMemoryBlock(memoryLookup.snapshot(), { coordinator: coordinator === true, repo: repoNames.nameFor(workdir), box: journalPublisher.identity()?.name ?? null });

// The user's journal settings (lib/user-settings.js), pushed by the journal
// on hello_ok and on every change (the publisher's onSettings). `notices`
// decides whether the notices block rides in a session's instructions; it
// reads true until the journal says otherwise. A live session keeps the
// block it spawned with — the next spawn or resume picks up a change.
const userSettings = createUserSettings({
  baseUrl: journalHttpBase,
  token: _journalToken,
});
const zoneFor = session => userZone(session, userSettings.timeZone());

// The "MATRON.md: …" line (lib/matron-md.js) for the messages that say what
// a session started with; empty when the spawn found no MATRON.md.
const matronMdNote = (session) => {
  const line = matronMdStatusLine(session?.matronMd);
  return line ? `\n${line}` : '';
};

const noticesBlockNow = ({ coordinator, coordinatorOnly = false }) => trackerLinksNow(renderNoticesBlock(NOTICES_BLOCKS, { enabled: userSettings.notices(), coordinator: coordinator === true, coordinatorOnly }));

// Tracker links in what agents write (lib/tracker-links.js): the journal's
// shareable https form, `<journal>/u/<user>/<num>`, once the user's journal
// name is known (GET /me, refreshed with the lookups above) and the journal
// URL is https; the old matron://item form until then. Rendered into each
// session's instructions when it spawns, like the memory block.
const JOURNAL_IDENTITY_FILE = path.join(os.homedir(), '.matron-bridge-journal-identity.json');
const journalIdentity = createJournalIdentity({
  baseUrl: journalHttpBase,
  token: _journalToken,
  load: () => (fs.existsSync(JOURNAL_IDENTITY_FILE) ? JSON.parse(fs.readFileSync(JOURNAL_IDENTITY_FILE, 'utf-8')) : null),
  save: (data) => atomicWriteFileSync(JOURNAL_IDENTITY_FILE, JSON.stringify(data, null, 2), { mode: 0o600 }),
});
// Every refresh that brings the owner's name in also releases the user
// messages the input router held while it was unknown
// (lib/journal-input-router.js holdUntilOwnerKnown).
function refreshJournalIdentity(opts) {
  return journalIdentity.refresh(opts).then((name) => {
    if (name) {
      try { journalInputConsumer.replayHeldOwnerFrames(); } catch { /* not wired yet */ }
    }
    return name;
  });
}
// The account lock (lib/account-lock.js): the journal's `panic` broadcast.
// While it holds, running turns are interrupted and nothing new starts on
// this box, from any source, until the journal clears it. Persisted, so a
// bridge that restarts while disconnected stays locked until its next hello.
const ACCOUNT_LOCK_FILE = path.join(os.homedir(), '.matron-bridge-account-lock.json');
const accountLock = createAccountLock({
  stateFile: ACCOUNT_LOCK_FILE,
  onLock: () => stopTurnsForAccountLock(),
  onClear: (held) => releaseAfterAccountLock(held),
  log: console,
});
if (accountLock.isLocked()) console.warn('account lock: this account was locked when the bridge last ran; nothing starts until the journal clears it');

// One line per conversation per lock, in the bridge's own voice.
function noticeAccountLocked(convoId) {
  if (accountLock.shouldNotify(convoId)) journalPublishNotice(convoId, `🔒 ${ACCOUNT_LOCKED_LINE}`);
}

// Interrupt every running turn, the same way the user's own interrupt does
// (Esc for an interactive session, the interrupt control request or signal
// otherwise), and say why in each conversation that was stopped.
function stopTurnsForAccountLock() {
  if (peopleChatEnabled) void peopleChats.suspend();
  for (const session of sessions.values()) {
    try {
      if (!session?.alive || !session.busy) continue;
      if (session.iv && session.iv.alive) {
        session.iv.sendKeystroke('esc');
        session.pendingUnclassifiedPrompt = false;
        session.busy = false;
        inflightMarker.noteTurnEnd(journalConvoIdFor(session));
        endTurn(session);
      } else {
        printModeInterrupt(session, () => {}).catch(() => {});
      }
      noticeAccountLocked(journalConvoIdFor(session));
    } catch (e) {
      try { console.warn(`[account-lock] could not interrupt a session: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
    }
  }
}

// After the clear: what fell due while locked is delivered now, and every
// idle session gets the turn-end seam it missed, so messages that waited in
// its queue or its room inbox go in.
function releaseAfterAccountLock(held) {
  for (const session of sessions.values()) {
    try {
      if (!session?.alive || session.busy) continue;
      if (!flushPendingSessionQueue(session)) maybeFlushRoomDelivery(session);
    } catch (e) {
      try { console.warn(`[account-lock] could not flush a session after the clear: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
    }
  }
  for (const item of Array.isArray(held) ? held : []) {
    if (item && item.kind === 'timer' && item.record && typeof item.record === 'object') {
      fireTimer(item.record).catch((e) => {
        try { console.warn(`[account-lock] a held reminder could not be delivered: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
      });
    }
  }
}

// Approval keys (journal protocol "Approval keys (step-up)"). With
// MATRON_APPROVAL_KEYS_FILE set this box verifies the user's signed approval
// itself before it starts a session, joins a chat or takes a file
// (lib/approval-gate.js, lib/approval-paths.js). Unset, nothing changes. A
// keys file that cannot be trusted stops the bridge here rather than letting
// it run ungated.
const APPROVAL_NONCES_FILE = path.join(os.homedir(), '.matron-bridge-approval-nonces.json');
let APPROVAL_CONFIG;
let approvalGate;
try {
  APPROVAL_CONFIG = readApprovalConfig(process.env, { journalWsUrl: JOURNAL_WS_URL });
  approvalGate = createApprovalGate({
    keysFile: APPROVAL_CONFIG.keysFile,
    maxAgeMs: APPROVAL_CONFIG.maxAgeMs,
    noncesFile: APPROVAL_NONCES_FILE,
    journalHost: APPROVAL_CONFIG.journalHost,
    user: () => journalIdentity.name(),
    log: console,
  });
} catch (e) {
  console.error(`[approval-gate] ${e.message}`);
  process.exit(1);
}
console.log(approvalGate.enabled ? `approval gate: on, ${approvalGate.keyCount()} keys` : 'approval gate: off');
// Locked mode and lockdown (lib/box-lock.js): only on a box with pinned
// keys. MATRON_LOCKED=1 makes it take outside input only during a signed
// unlock window; lockdown after repeated forged approvals applies either way.
const BOX_LOCK_FILE = path.join(os.homedir(), '.matron-bridge-box-lock.json');
const boxLock = approvalGate.enabled ? createBoxLock({
  homeZone: userSettings.timeZone,
  gate: approvalGate,
  locked: APPROVAL_CONFIG.locked,
  maxMinutes: APPROVAL_CONFIG.unlockMaxMinutes,
  stateFile: BOX_LOCK_FILE,
  boxName: () => journalPublisher.identity()?.name ?? null,
  fileNotice: ({ title, body, labels }) => itemsClient.create({ kind: 'notice', title, body, labels, convo_id: JOURNAL_CONTROL_CONVO_ID }),
  // Tell the journal at once: the apps show the lock from its copy.
  onChange: () => {
    try { journalPublisher.sendRoomOp({ op: 'box_status', locked: boxLock.report() }); } catch { /* the next hello carries it */ }
    // An unlock lets the room messages that were held in their inboxes go.
    try { drainHeldRoomDeliveries(); } catch (e) { try { console.warn(`[box-lock] draining held room messages failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ } }
  },
  log: console,
}) : null;
if (boxLock && APPROVAL_CONFIG.locked) console.log(`locked mode: on (unlock windows of at most ${APPROVAL_CONFIG.unlockMaxMinutes} minutes)`);
const approvalPaths = createApprovalPaths({ gate: approvalGate, identity: () => journalPublisher.identity(), lockdown: () => !!boxLock && boxLock.inLockdown(), peersAllowed: () => !boxLock || boxLock.allowsPeer(), log: console });
// Work from outside this box (another session, the journal's own nudges) is
// refused while the account is locked, or the box is in locked mode with no
// unlock window open.
function outsideWorkRefused() {
  return accountLock.isLocked() || (!!boxLock && !boxLock.allowsPeer());
}
// A signed tap on a tracker item, checked against the pinned keys so the
// agent is told whether it verified on this box. null with the gate off.
const approvalFiles = createApprovalFiles({ dir: process.env.MATRON_APPROVAL_FILES_DIR || defaultApprovalFilesDir(), log: console });
const tapVerifier = createTapVerifier({ gate: approvalGate, getItem: (id) => itemsClient.getAsStored(id) });
// Face ID to view a shared secret (lib/sensitive-view.js): the value waits
// for the user's signed tap on its View card, checked here.
const approvalKeysRequest = createJournalRequester({ baseUrl: journalHttpBase, token: _journalToken });
const sensitiveView = createSensitiveView({
  gate: approvalGate,
  fetchApprovalKeys: () => approvalKeysRequest('GET', '/approval-keys'),
  getItem: (id) => itemsClient.getAsStored(id),
  journalHost: APPROVAL_CONFIG.journalHost,
  user: () => journalIdentity.name(),
  log: console,
});
// A secret that went out as a plain link because the account has no approval
// key gets one tracker notice (labelled `approval-key-setup`, which the apps
// answer with a "Set Up Approval Key" button), at most once a week per
// account on this box (lib/approval-key-notice.js).
const approvalKeyNotice = createApprovalKeyNotice({
  client: itemsClient,
  file: path.join(os.homedir(), '.matron-bridge-approval-key-notice.json'),
  account: () => journalIdentity.name(),
  log: (m) => console.log(m),
});

const trackerUrlBaseNow = () => trackerUrlBase({ httpBase: journalHttpBase, userName: journalIdentity.name() });
function trackerLinksNow(text) {
  return renderHomeZone(renderTrackerLinks(text, trackerUrlBaseNow()), userSettings.timeZone());
}

// With no summary model this box silently loses written titles, its roster
// summary and its summary events (lib/summary-model-nag.js). Nothing said so
// until now — a 2026-09-10 fleet survey found ten of eleven boxes in that
// state — so file one tracker notice per box (a task on an older journal)
// instead of a log line nobody reads. Built unconditionally: with a model
// configured it only speaks up once every provider has failed for an hour.
const summaryModelNag = createSummaryModelNag({
  client: itemsClient,
  // The hostname, not SERVER_LABEL: that one is a room-name abbreviation
  // ("pinewood" -> "PINE") and this title is meant to name a box the way the
  // user and `agent_boxes` do.
  box: os.hostname(),
  log: (m) => console.log(m),
});

// An expired Claude login posts a raw authentication error into every
// session on the box (lib/login-expiry.js). Each one is replaced by a line
// with the login step, and one notice per box per day goes to the tracker.
// The box is named as agent_boxes names it: the journal identity, read when
// the error happens because it can arrive after boot.
function loginBoxName() {
  try { return journalPublisher.identity?.()?.name || os.hostname(); } catch { return os.hostname(); }
}
const loginExpiryNotice = createLoginExpiryNotice({
  client: itemsClient,
  box: loginBoxName,
  log: (m) => console.log(m),
});

// Posts the line as a card with a one-tap Log in button and returns '' so the
// caller drops the raw error; when the card is not accepted for publishing,
// the text line comes back instead. The card is `blocking: false` like the
// timer cards: nothing waits on it, so a user who types /login instead of
// tapping is not left with an "unanswered" prompt. Print mode reports the error twice in one turn (the
// error record, then the result repeating it), so the assistant case passes
// the record's message id as `key` and the result passes nothing: one card
// per turn.
function noteLoginExpired(session, key = null) {
  console.log(`Claude login expired (room ${session.roomId})`);
  void loginExpiryNotice.maybeFile(journalConvoIdFor(session));
  if (key == null && session._loginCardKey != null) {
    session._loginCardKey = null;
    return '';
  }
  if (key != null && session._loginCardKey === key) return '';
  const box = loginBoxName();
  const card = { question: loginExpiredCardText(box), options: loginButtons(), mode: 'pick_one', blocking: false };
  if (!journalPublish(session, 'publishPrompt', card)) return loginExpiredMessage(box);
  session._loginCardKey = key;
  return '';
}
// Return path (Matron -> bridge input, this PR): where the inbound cursor is
// persisted (survives a bridge restart — see lib/journal-publisher.js) and
// the stable conversation Matron sends session-start/list/help commands
// into. Both are wired regardless of JOURNAL_ENABLED; they're inert when the
// publisher is disabled (onEvent never fires on a noop publisher).
const JOURNAL_CURSOR_FILE = process.env.JOURNAL_CURSOR_FILE
  ? path.resolve(expandHome(process.env.JOURNAL_CURSOR_FILE))
  : path.join(__dirname, 'journal-cursor.json');
const JOURNAL_CONTROL_CONVO_ID = process.env.JOURNAL_CONTROL_CONVO_ID || `bridge-${os.hostname()}`;
// Bridge-side coalescing floor for in-progress assistant-text stream frames
// (per convo+message). Defaults to the server hub's own ~5/s fan-out window;
// a non-positive or unparseable value falls back to the publisher default.
const JOURNAL_STREAM_INTERVAL_MS = (() => {
  const raw = parseInt(process.env.JOURNAL_STREAM_INTERVAL_MS || '', 10);
  return Number.isInteger(raw) && raw > 0 ? raw : undefined;
})();
// Active tool-output stream pumps, keyed `${convoId}\0${messageRef}` — the
// same key the server buffers under. Registered by the Bash tool_use seam,
// drained by stopAndFinalizeToolStream (tool_result) and killSession.
// Module-level rather than per-session so the single onStreamResync
// dispatcher below can route a server resync to its pump directly.
const toolStreamPumps = new Map();
const claudePublish = createClaudePublishGuard();
function toolStreamKey(convoId, messageRef) {
  return `${convoId}\0${messageRef}`;
}
// Agent-chat invite manager (lib/agent-invites.js). Declared before the
// publisher so its options can reference it as thunks; constructed much
// later (next to the journal input consumer, where its own deps —
// journalPublisher, agentRooms, the inject glue — all exist). The thunks
// only ever fire once the socket is live, long after the assignment.
let agentInvites = null;
// Agent-spawn handlers (lib/agent-spawn.js) — same forward-declared-thunk
// pattern as agentInvites above; constructed next to agentChatHandlers, well
// after journalPublisher and agentRooms exist.
let agentSpawnHandlers = null;
// Coordinator session control, calling side (lib/session-control-client.js);
// constructed beside agentSpawnHandlers.
let sessionControlHandlers = null;
// onEvent is wired to journalHandleInboundEvent, defined later in this file
// (function declarations are fully hoisted, so the forward reference is
// safe — onEvent is only ever CALLED once the socket is live, long after the
// whole module, including `sessions` and the routing functions below, has
// finished evaluating).
// Fires on every hello_ok — the FIRST connect (bridge startup, live sessions
// map still empty → all persisted running children reconcile) and every later
// reconnect (only children whose parent is no longer live). Named (not inlined
// into the createJournalPublisher options) so the reconcile + reemit block does
// not read as part of the publisher's option object. `journalPublisher` is
// referenced lazily — the handler only ever fires once the socket is live, long
// after the const below is assigned.
function handleJournalReconnect() {
  // Union of the two reconnect wirings (#207 + #536). Stranded-subagent reconcile
  // first, then journalOnReconnect — which reemits codex outcomes, republishes
  // overflow-evicted releases, and arms the deferred boot reconcile. The codex
  // reemit lives in journalOnReconnect, so it is NOT duplicated here.
  reconcileStrandedSubagents('reconnect');
  journalOnReconnect();
  // Every hello_ok is a fresh epoch for the journal's copy of this box's
  // status too (a box that just woke reports itself before anyone asks).
  publishBoxStatus('reconnect');
  // Codex quotas are account-scoped and need no session, so a box that just
  // woke can report them without waiting for a turn to end (throttled).
  refreshCodexLimits();
  // A fresh epoch may follow a gap in which the Coordinator moved; the
  // replayed `coordinator` events cover a live bridge, this covers a cursor
  // reset (snapshot_required) that skipped them. The answer also catches a
  // Coordinator session that spawned while the role was unknown.
  void coordinatorLookup.refresh({ force: true }).then(reconcileLiveCoordinator);
  memoryLookup.refresh({ force: true });
  userDefaults.refresh({ force: true });
  refreshJournalIdentity({ force: true });
  // Outgoing room files: carry on any upload a restart or a dropped socket
  // interrupted, and settle jobs whose outcome frame was missed.
  transferSender?.resumeAll().catch((e) => console.warn(`[transfer] resume failed: ${e.message}`));
  // Incoming room files released while this box was away or asleep, and any
  // download a restart interrupted.
  transferReceiver?.catchUp().catch((e) => console.warn(`[transfer] catch-up failed: ${e.message}`));
}

// kind:'transfer' frames from the journal. `ready` (a file released to this
// device as a recipient) goes to the receiver; the sender's outcomes go to
// the transfer sender.
function journalHandleTransferFrame(frame) {
  switch (frame.event) {
    case 'ready':
      transferReceiver?.onReady(frame.transfer);
      return;
    case 'declined':
    case 'failed':
    case 'expired':
    case 'delivered':
      transferSender?.onFrame(frame);
      return;
    default:
      debug(`transfer frame ${frame.event} for ${frame.transfer_id} not handled`);
  }
}

// Log every rejected convo_upsert. The journal drops the whole frame (title,
// summary, agent_kind and session_state with it), and the publisher's own
// op_error logging warns once per code per connection, so a recurring
// rejection goes silent after the first. This should never fire, so a repeat
// is signal, not noise. Observational only: it never consumes the ref.
function warnRejectedConvoUpsert(e) {
  if (e?.code !== 'bad_request' || e?.ref !== 'convo_upsert') return;
  console.warn('[journal] convo_upsert rejected, frame dropped (title/summary/state lost)', {
    detail: e.detail ?? null, roomId: e.roomId ?? null,
  });
}

// Box status lives in the journal (matron-journal #82): this box's activity,
// usage limits, disk and account, sent as a `box_status` op so every client
// sees them from /devices — including one that has never talked to this
// box, and while this box is asleep. Same payload the recent_folders RPC
// reply carries (lib/journal-rpc.js), built from the same thunks, so the
// two never disagree. Fired on every hello_ok, after each usage-limits
// refresh (the numbers changed), and at shutdown (the last report before
// the host idle-stops the VM is the one clients will see all night).
// Fails open like every other journal send: a dropped report is replaced
// by the next one.
function publishBoxStatus(reason) {
  if (!JOURNAL_ENABLED) return false;
  let activity = null;
  let limits = null;
  let disk = null;
  let accountEmail = null;
  let accountOrg = null;
  let vitals = null;
  // Identity first: a re-login since the last read drops the old account's
  // Claude lines before they could be reported under the new login.
  try {
    syncClaudeIdentity();
    const identity = getAccountIdentity();
    accountEmail = identity?.email || null;
    accountOrg = identity?.org_id || null;
  } catch { /* best-effort */ }
  try { activity = buildActivity({ sessions, persisted: loadPersistedSessions() }); } catch { /* best-effort */ }
  try { limits = buildLimits(usageLimitsCache, codexLimits.cache); } catch { /* best-effort */ }
  try { disk = buildDisk({ path: DEFAULT_WORKDIR }); } catch { /* best-effort */ }
  // The Codex login its lines were read under ({id?, email?, plan?}).
  const codexAccount = limits?.codex && codexLimits.cache.account ? codexLimits.cache.account : null;
  try { vitals = boxVitals(); } catch { /* best-effort */ }
  // What a start with no explicit choice runs as here, so agent_boxes and
  // the spawn consent card can say so (null model/effort: the agent's own
  // default).
  let defaults = null;
  try {
    const { agent, source } = defaultAgentInfo();
    defaults = agent === AGENT_CODEX
      ? { agent, model: codexDefaultModelNow(), effort: codexDefaultEffortNow(), source }
      : { agent, model: defaultModelNow(), effort: defaultEffortNow(), source };
  } catch { /* best-effort */ }
  // Count and (cached) size of the worktrees this box made; omitted when none.
  let worktreeSummary = null;
  try { worktreeSummary = worktreeCleanup.summary(); } catch { /* best-effort */ }
  if (!detectCodexBinary()) codexLogin.clear();
  const logins = buildLogins({ claude: claudeLogin, codex: codexLogin });
  if (!activity && !limits && !disk && !accountEmail && !vitals && !defaults && !logins) return false;
  const sent = journalPublisher.sendRoomOp({
    op: 'box_status',
    ...(logins ? { logins } : {}),
    ...(activity ? { activity } : {}),
    ...(limits ? { limits } : {}),
    ...(disk ? { disk } : {}),
    ...(accountEmail ? { account: { email: accountEmail, ...(accountOrg ? { org_id: accountOrg } : {}) } } : {}),
    ...(codexAccount ? { codex_account: codexAccount } : {}),
    ...(vitals ? { vitals } : {}),
    ...(defaults ? { defaults } : {}),
    ...(worktreeSummary ? { worktrees: worktreeSummary } : {}),
    ...(boxLock ? { locked: boxLock.report() } : {}),
    ...pluginsReport(),
  });
  debug(`box_status (${reason}) ${sent ? 'sent' : 'not sent (journal not connected)'}`);
  if (sent) streamLimitsStatus.acknowledge();
  if (sent && vitals) lastBoxVitalsSent = { cpu_pct: vitals.cpu_pct, ram_pct: vitals.ram_pct, at: Date.now() };
  return sent;
}

// A box_status carrying only `vitals`: the journal merges it into the box's
// stored report, so this small frame never replaces the usage and activity
// blocks. Called after each CPU sample; sends only when boxVitalsDue.
function publishBoxVitals() {
  if (!JOURNAL_ENABLED) return false;
  const vitals = boxVitals();
  const now = Date.now();
  if (!boxVitalsDue(lastBoxVitalsSent, vitals, now, { deltaPct: HOST_VITALS_DELTA_PCT, heartbeatMs: HOST_VITALS_HEARTBEAT_MS })) return false;
  const sent = journalPublisher.sendRoomOp({ op: 'box_status', vitals });
  if (sent) lastBoxVitalsSent = { cpu_pct: vitals.cpu_pct, ram_pct: vitals.ram_pct, at: now };
  return sent;
}

// Before the first request, a plugin's included: Node 26's HTTP/2 can hang the
// bridge for good (lib/fetch-http1.js).
try {
  if (keepFetchOnHttp1() === 'set') console.log('[fetch] using HTTP/1.1 (HTTP/2 switched off)');
} catch (e) {
  try { console.warn(`[fetch] could not switch HTTP/2 off: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
}

// Operator plugins (MATRON_BRIDGE_PLUGINS, off unless set; see docs/plugins.md).
// Loaded before the journal connects, so no callback can run half-initialized. Never loaded from the default folder or a session folder.
const bridgePlugins = await loadBridgePlugins({
  forbiddenDirs: [DEFAULT_WORKDIR, ...Object.values(loadPersistedSessions()).map((r) => r?.workdir).filter(Boolean)],
});

const peopleChatEnabled = process.env.MATRON_PEOPLE_CHAT_AGENT === '1';
let peopleChatCapability = false;
const peopleChats = createPeopleChatBridge({
  apiPort: API_PORT,
  idleMs: SESSION_IDLE_TIMEOUT_MS,
  checkAllowed: () => !shuttingDown && !outsideWorkRefused(),
  fetchMessages: (...args) => journalPublisher.fetchPeopleChatMessages(...args),
  op: (frame) => journalPublisher.requestPeopleChat(frame),
  redact: createPublishRedactor({ throwOnOversize: true }),
  onCapabilityChange: enabled => {
    peopleChatCapability = enabled;
    journalPublisher.refreshFeatures();
  },
});

function peopleChatHelloFeatures() {
  peopleChatCapability = peopleChats.cachedCapability();
  return peopleChatCapability ? ['people_chat'] : [];
}

function onPeopleChatFrame(frame) {
  const binding = peopleChats.binding(frame.link_id);
  if (binding) deliverRoomFrameTo(binding, frame);
  else deliverPeopleChatFrame(frame);
}

function deliverPeopleChatFrame(frame) {
  void peopleChats.frame(frame).catch(() => console.warn('Could not apply a people chat frame.'));
}

async function startPeopleChatForRpc(request) {
  let ok = false;
  try {
    if (request.from_device_id === 0 && request.method === 'start') {
      ok = await peopleChats.start(request.params.people_chat);
    }
  } catch {
    console.warn('Could not bind the people chat agent.');
  }
  journalPublisher.respondRpc({
    requestId: request.request_id, toDeviceId: request.from_device_id, ok,
    ...(ok ? { result: {} } : { error: { code: 'unavailable', detail: 'Your agent could not start safely.' } }),
  });
}

const journalPublisher = createJournalPublisher({
  url: JOURNAL_WS_URL,
  token: _journalToken,
  log: console,
  cursorFile: JOURNAL_CURSOR_FILE,
  onEvent: peopleChatEnabled ? (frame) => {
    if (frame.type === 'text' && frame.sender?.startsWith('user:')) peopleChats.retryOnActivity();
    journalHandleInboundEvent(frame);
  } : journalHandleInboundEvent,
  onStreamResync: (convoId, messageRef, have) => {
    toolStreamPumps.get(toolStreamKey(convoId, messageRef))?.pump.resync(have);
  },
  // Union of both reconnect wirings: handleJournalReconnect runs #207's stranded-
  // subagent reconcile AND (via journalOnReconnect) #536's release retry + deferred
  // boot reconcile. See handleJournalReconnect below.
  onReconnect: handleJournalReconnect,
  onPanic: (panic, { hello }) => (hello ? accountLock.onHello(panic) : accountLock.onFrame(panic)),
  // The box's lock, said on every hello: a hello without it reads as "not
  // locked". A box without approval keys sends nothing.
  // features: this bridge frames integration text (lib/integration-text.js),
  // so the journal may send it here. A journal that predates the field
  // ignores it.
  // approval_kinds: said only by a box whose keys file pins at least one
  // browser passkey. The journal then hands this box a passkey's signed tap
  // to check (lib/approval-gate.js); to every other box it never does.
  helloExtras: () => ({ ...(boxLock ? { locked: boxLock.report() } : {}), ...pluginsReport(), features: [INTEGRATION_FEATURE, ...peopleChatHelloFeatures()], ...approvalKindsReport(approvalGate) }),
  // The user's settings: hello_ok's (or GET /settings when it carries none)
  // and every pushed change.
  // The display mode in them can pick the silent notice kinds (noticeSilent).
  onSettings: (settings, { hello }) => {
    if (hello) userSettings.onHello(settings); else userSettings.apply(settings);
    if (silentNotices.onSettings(settings, { hello })) {
      console.log(`[notice] display mode: ${silentNotices.mode()}${silentNotices.overridden() ? ' (MATRON_SILENT_NOTICE_KINDS overrides it)' : ''}`);
    }
  },
  // Send-completion retry trigger (the mandatory one): re-publishes an
  // overflow-evicted release frame on a healthy socket that never reconnects.
  onSendCapacity: () => { republishPendingReleases(); sessionStateLatch.onCapacity(); },
  // Agent-RPC dispatch. Arrow + late-bound const (journalRpcHandler is
  // defined below): safe for the same reason onEvent's forward reference
  // is — the callback only ever fires once the socket is live, long after
  // module evaluation.
  onRpcRequest: (request) => request.params?.people_chat != null
    ? void startPeopleChatForRpc(request) : journalRpcHandler(request),
  ...(peopleChatEnabled ? {
    onHelloSent: () => { if (!peopleChatCapability) return peopleChats.capability(); },
    onPeopleChatHello: peopleChats.hello,
    onPeopleChatFrame,
  } : {}),
  // Agent-chat invite lifecycle (kind:'invite' ephemerals and room-op error
  // frames) — thunked because agentInvites is constructed later (above).
  onInviteFrame: (frame) => agentInvites?.onInviteFrame(frame),
  // Agent-spawn ephemeral frames (kind:'spawn') — thunked for the same
  // reason as onInviteFrame: agentSpawnHandlers is constructed later.
  onSpawnFrame: (frame) => agentSpawnHandlers?.onSpawnFrame(frame),
  // Coordinator session-control relay frames (kind:'session_control').
  onSessionControlFrame: (frame) => sessionControlHandlers?.onSessionControlFrame(frame),
  // Coordinator consent nudges (kind:'consent'): another agent's ask parked.
  onConsentFrame: (frame) => journalHandleConsentFrame(frame),
  // Unseen nudges (kind:'unseen'): important things the user hasn't seen.
  onUnseenFrame: (frame) => journalHandleUnseenFrame(frame),
  // File-transfer frames (kind:'transfer'), see journalHandleTransferFrame.
  onTransferFrame: (frame) => journalHandleTransferFrame(frame),
  onDefaultsFrame: (frame) => { userDefaults.apply(frame); },
  // This box's own defaults. A live change is re-reported in box_status at
  // once; hello_ok's copy lands before onReconnect, whose box_status
  // carries it anyway.
  onBoxDefaultsFrame: (frame, opts) => {
    if (boxDefaults.apply(frame, opts) && !opts?.fromHello) publishBoxStatus('box defaults');
  },
  // Each bridge handler can consume the op errors it correlates. Invites
  // get the errors the publish, session-control and spawn handlers leave.
  onOpError: (e) => {
    warnRejectedConvoUpsert(e);
    if (agentChatHandlers.onOpError(e)) return;
    if (sessionControlHandlers?.onOpError?.(e)) return;
    if (agentSpawnHandlers?.onOpError?.(e)) return;
    agentInvites?.onOpError(e);
  },
  ...(JOURNAL_STREAM_INTERVAL_MS ? { streamIntervalMs: JOURNAL_STREAM_INTERVAL_MS } : {}),
});
// Voice-note vocabulary: the built-in words (or WHISPER_PROMPT) plus this
// user's box names from the journal roster, cached ten minutes at a time.
whisperPrompt = makeWhisperPrompt({
  base: WHISPER_PROMPT,
  fetchNames: async () => {
    const r = await journalPublisher.fetchRoster();
    return (r?.agents || []).map((a) => a?.name);
  },
});
// Used to skip the per-session buffering/bookkeeping entirely when the
// publisher is a disabled no-op (its methods are already safe no-ops; this
// just avoids pointless buffers and spurious overflow warnings).
const JOURNAL_ENABLED = !!(JOURNAL_WS_URL && _journalToken);

if (JOURNAL_ENABLED) {
  // Warm the Coordinator cache before the first resume can ask for it.
  coordinatorLookup.refresh({ force: true });
  memoryLookup.refresh({ force: true });
  userDefaults.refresh({ force: true });
  refreshJournalIdentity({ force: true });
  // Boot the control convo eagerly — safe even before the WS is connected
  // (journalPublisher queues FIFO and flushes on connect, same as every
  // other publish here). This convo has no session, only a journal conversation.
  journalPublisher.upsertConvo(JOURNAL_CONTROL_CONVO_ID, { title: `${os.hostname()} bridge`, sessionState: 'running' });
  // First boot for this control convo only — idle-stopped boxes wake several
  // times a day, and a fresh message here on every boot bumps the control
  // convo to the top of the chat list each time. `help` prints the same text.
  if (shouldAnnounceOnline(ANNOUNCE_MARKER_FILE, JOURNAL_CONTROL_CONVO_ID)) {
    // publishText reports whether the frame was accepted onto the outgoing
    // queue (evicted-on-overflow → false), not delivery. Only an accepted
    // publish records the marker: a refused one would otherwise silence
    // every later boot for a message nobody ever received.
    const accepted = journalPublisher.publishText(JOURNAL_CONTROL_CONVO_ID, {
      body: 'Bridge online. Commands: "new [directory]" — start a session; "list" — active sessions; "help" — this text.',
      from: 'assistant',
    });
    if (accepted) recordOnlineAnnounced(ANNOUNCE_MARKER_FILE, JOURNAL_CONTROL_CONVO_ID);
  }
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function generateFileLink(filePath, workdir, pinnedRoots = null) {
  if (!HMAC_SECRET || !VIEWER_BASE_URL) return null;
  // Normalize BEFORE gating and signing: a relative session.workdir (or
  // target) would otherwise resolve against the wrong process cwd in the
  // viewer, or trip the guard's relative-path check and kill the link.
  const absTarget = path.resolve(filePath);
  const absWorkdir = workdir ? path.resolve(workdir) : null;
  // Generation-time gate (UX — the viewer re-validates at serve time with
  // the fd-pinned checks): sensitive names and out-of-workdir targets never
  // get a link; callers render plain text on null.
  const gate = checkFileLink(absTarget, absWorkdir);
  if (!gate.ok) {
    console.log(`file-link denied (${gate.reason}): ${absTarget}`);
    return null;
  }
  const exp = Math.floor((Date.now() + LINK_EXPIRY_MS) / 1000);
  // Sign the workdir's pinned identity, not just its pathname, so a workdir
  // renamed and replaced after the link is minted is rejected at serve time.
  // Prefer the root pinned at session creation; otherwise pin now (a failure to
  // resolve means no link, the caller renders plain text).
  let roots;
  if (absWorkdir) {
    try {
      const pinned = pinnedRoots?.roots?.[0] || pinAllowedRootsSync([absWorkdir]).roots[0];
      roots = [{ realPath: pinned.realPath, dev: pinned.dev, ino: pinned.ino }];
    } catch (err) {
      console.log(`file-link denied (${err.reason || 'bad-workdir'}): ${absTarget}`);
      return null;
    }
  }
  const payload = Buffer.from(JSON.stringify(roots
    ? { path: absTarget, exp, workdir: absWorkdir, roots }
    : { path: absTarget, exp, workdir: absWorkdir })).toString('base64url');
  const sig = createHmac('sha256', HMAC_SECRET).update(payload).digest('base64url');
  return `${VIEWER_BASE_URL}/view?token=${payload}.${sig}`;
}

// The secure-input link. Its ttl is the REQUEST's lifetime (24 h), not
// LINK_EXPIRY_MS: a file link is a glance at something the user is looking at
// right now, whereas a secret request is a chore they may only get to
// tomorrow, and a link that died first would strand a live request. `multiline`
// rides in the signed payload so the viewer renders a textarea rather than a
// masked one-line field — signed, so the holder cannot flip it.
function generateSecretLink(secretId, label, roomId, { ttlMs = LINK_EXPIRY_MS, multiline = false, context, convoId } = {}) {
  if (!HMAC_SECRET || !VIEWER_BASE_URL) return null;
  const exp = Math.floor((Date.now() + ttlMs) / 1000);
  const payloadObj = { secretId, label, roomId, exp };
  if (context) payloadObj.context = context;
  if (convoId) payloadObj.convoId = convoId;
  if (multiline) payloadObj.multiline = true;
  return buildSecretLinks({ baseUrl: VIEWER_BASE_URL, hmacSecret: HMAC_SECRET, payload: payloadObj, shorten: shortenLink });
}


function generateSensitiveLink(sensitiveId, label, ttl, { download = false, oneTime = true, approval = false, both = false } = {}) {
  if (!HMAC_SECRET || !VIEWER_BASE_URL) return null;
  const exp = Math.floor((Date.now() + ttl * 1000) / 1000);
  // dl discriminates the direct-download route (viewer /sensitive-download)
  // from the page route, mirroring the /view vs /download token scheme.
  const payloadObj = download
    ? { sensitiveId, label, dl: true, exp }
    : { sensitiveId, label, exp };
  // The shell page has to warn the user what kind of link they hold, and it
  // knows nothing but the token — so the token has to say. Present only for
  // multi-use shares: absent means one-time, matching both the creation
  // default and any token already in flight. Signed like everything else in
  // the payload, so it cannot be flipped by the holder.
  if (oneTime === false) payloadObj.ot = false;
  // ap: the value waits for a signed View tap (lib/sensitive-view.js). The
  // bridge enforces that on its own record; the flag lets the viewer's page
  // say "open it in the Matron app" instead of offering a button that would
  // only be refused.
  if (approval === true) payloadObj.ap = true;
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = createHmac('sha256', HMAC_SECRET).update(payload).digest('base64url');
  const route = download ? 'sensitive-download' : 'sensitive';
  const long = `${VIEWER_BASE_URL}/${route}?token=${payload}.${sig}`;
  const link = shortenLink(long);
  // both: the long link too, for the View card's structured link. The apps
  // read the token from it, as they do for a secret request.
  return both ? { link, appLink: long } : link;
}



function debug(...args) {
  if (DEBUG) console.log('[DEBUG]', ...args);
}

// --- Session Persistence ---

function loadPersistedSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const text = fs.readFileSync(SESSIONS_FILE, 'utf-8');
      const data = JSON.parse(text);
      sessionsFileStats = { bytes: Buffer.byteLength(text, 'utf8'), records: Object.keys(data || {}).length };
      return data;
    }
  } catch (e) {
    console.error('Failed to load sessions file:', e.message);
  }
  return {};
}

function savePersistedSessions(data) {
  try {
    // Atomic replace (PR #151 follow-up): this file is rewritten on every
    // message, and loadPersistedSessions treats a corrupt file as {} — so a
    // truncating in-place write that dies mid-rewrite silently drops every
    // persisted session, and the next persist overwrites the evidence.
    // Idle conversations keep only the history anything still reads
    // (lib/chat-history-cap.js compactIdleRecords): the file is parsed and
    // rewritten whole on every message, so it must not grow without end.
    // Any session still in the map counts as live, stopped ones too: a later
    // save merges its in-memory cursors back into the record, and those must
    // keep matching the history. `sessions` is declared further down; a save
    // before it exists treats every record as live, i.e. cuts nothing.
    compactIdleRecords(data, { isLive: (roomId) => { try { return sessions.has(roomId); } catch { return true; } } });
    const text = JSON.stringify(data, null, 2);
    atomicWriteFileSync(SESSIONS_FILE, text);
    sessionsFileStats = { bytes: Buffer.byteLength(text, 'utf8'), records: Object.keys(data).length };
  } catch (e) {
    console.error('Failed to save sessions file:', e.message);
  }
}

// Folder history store, seeded once per boot from whatever the session
// store still knows — after that, folders survive on their own even when
// their session records are deleted.
const recentFolders = createRecentFolders({ file: RECENT_FOLDERS_FILE });
recentFolders.seedFrom(Object.values(loadPersistedSessions()).map((rec) => ({
  path: rec?.workdir,
  lastUsed: rec?.lastUsed,
})));

// Worktree sessions (`/start --worktree <name>`): the record of the worktrees
// this bridge made.
const worktreeLedger = createWorktreeLedger({ file: path.join(os.homedir(), '.matron-bridge-worktrees.json') });
// Approval and running of a repository's worktree setup script.
const worktreeSetup = createSetupFlow({
  ledger: worktreeLedger,
  consent: createConsentStore({ file: path.join(os.homedir(), '.matron-bridge-worktree-consent.json') }),
  logDir: path.join(os.homedir(), '.matron-bridge-worktree-logs'),
});
const worktreeService = createWorktreeService({
  ledger: worktreeLedger,
  setup: worktreeSetup,
});
// Clean-up on archive/delete, and the picker view with cached sizes.
const worktreeCleanup = createCleanupService({
  ledger: worktreeLedger,
  sizes: createSizeCache(),
  // Discarding work that exists nowhere else needs a signed tap on a
  // question this bridge files for exactly that worktree.
  stepUp: {
    file: async (args) => {
      const res = await itemsClient.create({ ...discardQuestion(args), awaiting: 'user' });
      return res?.status >= 200 && res.status < 300 && res.data?.step_up_ignored !== true ? (res.data?.item?.id ?? null) : null;
    },
    verify: async (itemId, subject) => {
      const res = await itemsClient.getAsStored(itemId);
      if (res?.status !== 200) return false;
      return verifyDiscardTap(res.data, subject, {
        check: tapVerifier ? (data, tap) => tapVerifier.forThread(data, tap) : null,
      });
    },
    consume: (itemId) => itemsClient.close(itemId, { resolution: 'answered', comment: 'Discarded.' }),
  },
});

function persistSession(roomId, sessionId, workdir, originRoomId, extra) {
  recentFolders.touch(workdir, Date.now());
  const data = loadPersistedSessions();
  const existing = data[String(roomId)] || {};
  // Auto-carry session-scoped fields (mcpExtras) from the live session if the
  // caller didn't override them — most persistSession sites only know about
  // the field they're updating (chatHistory, pendingPlanDenialId, etc.) and
  // shouldn't have to remember to forward unrelated session state.
  const live = sessions.get(roomId);
  const derived = {};
  if (live && Array.isArray(live.mcpExtras)) derived.mcpExtras = live.mcpExtras;
  if (typeof live?.bypassMode === 'boolean') derived.bypassMode = live.bypassMode;
  if (live?.agent) derived.agent = live.agent;
  if (live?.journalConvoId) derived.journalConvoId = live.journalConvoId;
  // A usage-limit stall must survive a restart (a fleet deploy lands exactly
  // when a stalled session is idle): carried here, restored on resume, and
  // cleared by the next real assistant record.
  if (live) derived._stall = live._stall || null;
  if (live) derived.lastUserZone = live.lastUserZone ?? null;
  // Parked Coordinator controls and the automatic carry-on survive a restart
  // the same way (spec 2026-09-29 coordinator session control, Decisions).
  if (live) derived._deferredControls = live._deferredControls || null;
  if (live) derived._autoResume = live._autoResume || null;
  if (live) derived._badModelRecovered = !!live._badModelRecovered;
  if (live) derived._fableStallSwitched = !!live._fableStallSwitched;
  if (live) derived._autoResumeRetries = live._autoResumeRetries || 0;
  // Whether the LLM title is earned (llmTitleEarned in lib/title-summary.js)
  // — only once the live session knows; unknown keeps the record's.
  if (typeof live?._llmTitleEarned === 'boolean') derived.llmTitleEarned = live._llmTitleEarned;
  // The Claude effort level the bridge last wrote (lib/effort-tracker.js),
  // so a resume passes it back as --effort (spawnEffortFor). Only a live
  // Claude session speaks for it: a Codex session keeps its own effort in
  // agentSessions.codex and leaves this one alone.
  // The implied Opus default is not a choice and is left out (chosenEffort).
  if (live && live.agent === AGENT_CLAUDE) derived.claudeEffort = chosenEffort(live);
  // The last gauge, so a resumed session knows whether to compact before it
  // carries on (lib/auto-resume.js shouldCompactBefore).
  if (live && Number.isFinite(live._lastContextTokens)) derived._lastContextTokens = live._lastContextTokens;
  const activeAgent = normalizeAgent(extra?.agent || live?.agent || existing.agent);
  const existingAgent = normalizeAgent(existing.agent) || (existing.sessionId ? AGENT_CLAUDE : null);
  const historyLength = live?.chatHistory?.length || existing.chatHistory?.length || 0;
  const currentState = activeAgent
    ? getPersistedAgentState(existing, activeAgent, historyLength)
    : null;
  const sameAgent = !!activeAgent && activeAgent === existingAgent;
  // A null live ID normally means the CLI has not announced it yet, not that
  // an established same-provider ID should be erased. Agent switches are the
  // intentional reset case: activeAgent differs, so null remains null.
  const effectiveSessionId = resolveNativeSessionIdForPersistence({
    sessionId,
    currentStateId: currentState?.sessionId,
    existingSessionId: existing.sessionId,
    sameAgent,
  });
  // A newly created room (notably !resume) may inherit both providers from a
  // different persisted room. Carry that live inherited map automatically so
  // later narrow persistence calls cannot silently discard the inactive
  // provider, then apply any explicit caller update on top.
  let agentSessions = mergeAgentStates(existing.agentSessions, live?._agentSessions);
  agentSessions = mergeAgentStates(agentSessions, extra?.agentSessions);
  if (activeAgent) {
    let state = live?.agent === activeAgent
      ? snapshotAgentState(
        live,
        Number.isFinite(live._agentHistoryCursor)
          ? live._agentHistoryCursor
          : (live.chatHistory?.length || 0),
      )
      : {
        ...currentState,
        sessionId: sessionId || currentState.sessionId,
        model: extra?.model !== undefined ? extra.model : currentState.model,
        interactiveMode: extra?.interactiveMode !== undefined
          ? extra.interactiveMode
          : currentState.interactiveMode,
        mcpExtras: Array.isArray(extra?.mcpExtras) ? extra.mcpExtras : currentState.mcpExtras,
        lastUsed: Date.now(),
      };
    if (sameAgent && !state.sessionId && effectiveSessionId) {
      state = { ...state, sessionId: effectiveSessionId };
    }
    // An explicit caller override beats the live-session snapshot. The
    // snapshot branch reads interactiveMode from `!!live.iv` — but the two
    // callers that pass this field (applyModeSwitch, the /logout exit-0
    // handler) are announcing a mode CHANGE while the old-mode session is
    // still live/in the map, so the snapshot silently re-persisted the OLD
    // mode at the agent level (the level getPersistedAgentState prefers on
    // resume) and every auto-resume came back interactive: the stuck-mode
    // bug behind login-flow test rounds 1-4.
    if (extra?.interactiveMode !== undefined) {
      state = { ...state, interactiveMode: extra.interactiveMode };
    }
    agentSessions = mergeAgentStates(agentSessions, { [activeAgent]: state });
  }
  data[String(roomId)] = {
    ...existing,
    ...derived,
    sessionId: effectiveSessionId,
    workdir,
    lastUsed: Date.now(),
    originRoomId: originRoomId || null,
    ...(extra || {}),
    ...(activeAgent ? { agent: activeAgent } : {}),
    agentSessions,
  };
  savePersistedSessions(data);
}

function getPersistedSession(roomId) {
  const data = loadPersistedSessions();
  return data[String(roomId)] || null;
}

// Codex stores rollouts in a date-partitioned tree rather than Claude's
// per-workdir directory. For bridge-owned Codex conversations, the bridge's
// persistence file is the authoritative bounded index and also carries the
// workdir/summary needed by /sessions and /resume.
function listPersistedAgentSessions(agent, workdir = null) {
  const byId = new Map();
  for (const entry of Object.values(loadPersistedSessions())) {
    if (!entry) continue;
    if (workdir && entry.workdir !== workdir) continue;
    const historyLength = Array.isArray(entry.chatHistory) ? entry.chatHistory.length : 0;
    const state = getPersistedAgentState(entry, agent, historyLength);
    if (!state.sessionId) continue;
    const current = byId.get(state.sessionId);
    const modified = state.lastUsed || entry.lastUsed || 0;
    if (current && (current.lastUsed || 0) >= modified) continue;
    const firstUser = Array.isArray(entry.chatHistory)
      ? entry.chatHistory.find(item => item?.role === 'user' && item.text)?.text || ''
      : '';
    byId.set(state.sessionId, {
      ...entry,
      ...state,
      agent,
      sessionId: state.sessionId,
      modified,
      lastUsed: modified,
      summary: firstUser.slice(0, 80) + (firstUser.length > 80 ? '…' : ''),
    });
  }
  return [...byId.values()].sort((a, b) => b.modified - a.modified);
}

function findPersistedAgentSession(agent, sessionId) {
  if (!sessionId) return null;
  return listPersistedAgentSessions(agent)
    .find(entry => entry.sessionId === sessionId) || null;
}

// --- Session Manager ---

// A session that starts and stops between two heartbeat ticks is never seen by
// the sampler (heartbeatClaudeLimits), so both ends stamp lastLiveSessionAt.
class SessionMap extends Map {
  set(key, value) { lastLiveSessionAt = Date.now(); supersedeRestartAutoCarryOn(value); return super.set(key, value); }
  delete(key) { if (this.has(key)) lastLiveSessionAt = Date.now(); return super.delete(key); }
}
const sessions = new SessionMap(); // roomId -> session

// Persistent, crash-safe write-ahead outbox for queued_release resolutions
// (loop #536). Constructed here so it loads + relabels any inherited on-disk
// `pending` records to `pending_inherited` synchronously at boot, before the
// publisher fires any hook. emitRelease writes-ahead into it; the router's
// echo-ack flips records `acked`; the retry driver + boot reconcile read it.
const releaseOutbox = createQueuedReleaseOutbox({ log: console });
// The one-shot boot-reconcile guard + its quiet-period deferral timer live in
// lib/queued-release-retry.js (scheduleReleaseReconcile), next to
// reconcileReleaseOutbox itself.

// Persistent record of subagent child convos currently `running`.
// Written by each session's subagent tracker (add on mint, remove on finish);
// read at startup/reconnect by reconcileStrandedSubagents to mark ghosts done.
// A single shared store is safe — childConvoIds are globally unique.
const subagentRunningStore = createSubagentRunningStore({ log: console });

// RPC-start (lib/journal-rpc.js `start`): the !start command body minus the
// origin-room replies — an RPC start has no origin chat room. Returns the
// session; the RPC handler answers with its claudeSessionId (the journal
// convo id — NOT the room key, which is bridge-internal).
function journalStartSessionForRpc({ workdir, mcpExtras, model = null, agent = null, effort = null }) {
  const sessionRoomId = newSessionConvoId();
  const sessionSendReply = (reply, options) => sendToRoom(sessionRoomId, reply, options);
  const sessionSendButtons = (prompt, buttons, mode, payload) =>
    sendButtonMessage(sessionRoomId, prompt, buttons, mode, payload);
  // `agent` is the New Chat switch's pick (validated by the RPC handler);
  // absent means createSession's resolveAgent falls to the box default,
  // exactly as before the switch existed. persistSession's live snapshot
  // carries session.agent, so nothing extra to persist for it here.
  const session = createSession(sessionRoomId, workdir, undefined, {
    mcpExtras,
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    // A Claude-only level the RPC handler validated: the spawn's --effort,
    // persisted with the room through the live snapshot (claudeEffort).
    ...(effort ? { effort } : {}),
  });
  session.originRoomId = null;
  session.sendCallback = sessionSendReply;
  session.sendButtonMessage = sessionSendButtons;
  // Codex has a stable conversation id even before its native thread starts.
  const mintedConvoId = session.agent === AGENT_CODEX && !session.claudeSessionId;
  // Same rules as !start: the requested model is the session's model from the
  // first turn, and it must be set before persisting (the live snapshot reads
  // currentModel). claudeSessionId is known immediately (pre-assigned at
  // spawn), so persist extras/model now rather than losing them to a bridge
  // restart before the first transcript-driven persist. model travels via the
  // explicit `extra` — persistSession auto-carries mcpExtras but deliberately
  // not model.
  if (model) session.currentModel = model;
  // Persist requested settings before the native thread starts as well.
  if ((mcpExtras.length > 0 || model || effort || mintedConvoId) && (session.claudeSessionId || mintedConvoId)) {
    persistSession(sessionRoomId, session.claudeSessionId, session.workdir, null,
      model ? { model, ...explicitModelFlag(model) } : undefined);
  }
  return session;
}

const pluginsReport = () => (journalRpcHandler.plugins?.length ? { plugins: journalRpcHandler.plugins } : {});


const journalRpcHandler = createRpcRequestHandler({
  plugins: bridgePlugins,
  respondRpc: (args) => journalPublisher.respondRpc(args),
  startSession: journalStartSessionForRpc,
  // The !stop teardown for the unsupported_mode orphan: kill, drop from the
  // sessions map (keyed by room id — scan, this path is rare), evict input.
  stopSession: (session) => {
    // A deliberate stop, like !stop: the marker goes before the kill.
    inflightMarker.noteTurnEnd(journalConvoIdFor(session));
    killSession(session);
    for (const [key, value] of sessions) {
      if (value === session) { sessions.delete(key); break; }
    }
    journalEvictConvoInput(session);
  },
  listPersistedSessions: () => Object.values(loadPersistedSessions()),
  listRememberedFolders: () => recentFolders.list(),
  describeWorktrees: () => worktreeCleanup.describe(),
  worktreeCleanup: (args) => worktreeCleanup.cleanup(args),
  worktreeInUse: (wtPath) => {
    const base = wtPath.replace(/\\/g, '/');
    return [...sessions.values()].some((sess) => {
      const dir = typeof sess?.workdir === 'string' ? sess.workdir.replace(/\\/g, '/') : '';
      return sess?.alive && (dir === base || dir.startsWith(`${base}/`));
    });
  },
  fileWorktreeNotice: ({ title, body, convoId }) => {
    Promise.resolve(itemsClient.create({ kind: 'notice', title, body, labels: ['worktree'], convo_id: convoId || JOURNAL_CONTROL_CONVO_ID })).catch(() => {});
  },
  defaultWorkdir: DEFAULT_WORKDIR,
  // Gates model selection (the `model` param and the picker's
  // model_options) — an RPC start mints a fresh convo, so this box default
  // is the agent it will run as. Claude-only; see lib/journal-rpc.js.
  defaultAgent: () => defaultAgentNow(),
  // Reported to the New Chat picker as `default_model` so it can preselect
  // what a no-pick start will actually run on (the spawn applies it via
  // resolveModel's fallback, so this is a label, not a second code path):
  // the user's default model if this box can run it, else
  // MATRON_DEFAULT_MODEL. Read per request, since the user's can change.
  defaultModel: () => defaultModelNow(),
  // The user's default effort or MATRON_DEFAULT_EFFORT, reported as
  // `default_effort` the same way.
  defaultEffort: () => defaultEffortNow(),
  // The New Chat Claude/Codex switch: Codex is offered (and an explicit
  // `agent: 'codex'` start accepted) only when this box can spawn it. Read
  // per request — a handful of realpath calls — so installing codex later
  // shows up without a bridge restart.
  // Codex is Linux/macOS-only (the producer shim needs symlinks, /proc and
  // POSIX process groups — see the Windows design spec's non-goals).
  codexAvailable: codexSpawnable,
  codexAppServer: CODEX_APP_SERVER,
  expandHome,
  // Capacity thunks (2026-08-10 capacity spec): answered from cache, never
  // blocking a reply on a subprocess. getLimits kicks a background refresh
  // (subject to the heartbeat cadence) but always returns synchronously
  // from whatever usageLimitsCache holds right now.
  getActivity: () => buildActivity({ sessions, persisted: loadPersistedSessions() }),
  getLimits: () => { heartbeatClaudeLimits(); return buildLimits(usageLimitsCache, codexLimits.cache); },
  // Free space on the default-workdir filesystem — a full box is a bad spawn
  // target however idle it looks. One statfs syscall, answered inline.
  getDisk: () => buildDisk({ path: DEFAULT_WORKDIR }),
  // Which account a new session here would burn quota against, so the chooser
  // can tell boxes on different logins apart. Same cache as the status frames.
  getAccountEmail: () => getAccountEmail(),
  getAccountOrg: () => getAccountIdentity()?.org_id || null,
  // Spawn-room wiring (2026-08-09 agent-spawn spec). agentRooms is declared
  // later in this file (~:7223) — these arrows only dereference it at call
  // time, long after module evaluation finishes, same late-binding as
  // onRpcRequest's forward reference to journalRpcHandler above.
  bindSpawnRoom: (roomId, session) => {
    agentRooms.record(roomId, { role: 'guest', state: 'joined', sessionRoomId: session.roomId });
  },
  unbindSpawnRoom: (roomId) => agentRooms.remove(roomId),
  // meta.causes: the spawned child's opening turn names its spawn
  // (spawnedCause), so the journal can follow the child's asks back to it.
  injectTurn: (session, text, meta) => sendTextToSession(session, text, { skipJournalMirror: true, causes: meta?.causes ?? null }),
  // Coordinator session control (lib/session-control.js): resolve or resume
  // the target, park while occupied, apply through the /model, /switch,
  // /compact and turn-injection paths. Late-bound like joinMission.
  controlSession: (params, meta) => journalControlSession(params, meta),
  approvals: approvalPaths,
  boxLock,
  accountLocked: () => accountLock.isLocked(),
  // Spawn onto a mission: join the new conversation before its opening turn
  // (lib/journal-rpc.js start). Late-bound — missionsHandlers is constructed
  // further down; this only runs once the socket is live.
  joinMission: (session, num) => missionsHandlers.join({ roomId: session.roomId, num }),
  // Fable-limit fallback (lib/fable-fallback.js): a no-model start on a box
  // whose Fable weekly meter is spent runs on Opus instead of stalling on
  // its first turn. Late-bound like joinMission (usageLimitsCache is
  // declared further down).
  startModelFallback: () => startModelFallbackFromLimits(),
  // Read-only `local_memories` / `local_memory_get`: this box's CLAUDE.md
  // files and ~/.claude/projects/*/memory/ (lib/local-memories.js). The
  // repo list is the picker's own folder history.
  localMemories: createLocalMemories({ homeDir: os.homedir() }),
  serverLabel: SERVER_LABEL,
  log: console,
});


function journalConvoIdFor(session) {
  return session?.journalConvoId || session?.claudeSessionId || null;
}

// Reverse lookup for the journal return path: a journal frame's convo_id is
// the stable bridge conversation ID (historically the first native Claude
// session ID), but `sessions` is keyed by roomId. The session
// count is small (a handful of concurrent rooms per box), so a linear scan
// on each inbound event is simpler than maintaining a second map in sync
// with every place a session is created/restarted/deleted.
function findSessionByClaudeSessionId(claudeSessionId) {
  if (!claudeSessionId) return null;
  for (const session of sessions.values()) {
    if (journalConvoIdFor(session) === claudeSessionId || session.claudeSessionId === claudeSessionId) return session;
  }
  return null;
}

// --- Journal dual-post mirroring ---
//
// A legacy conversation uses the first native session UUID as its journal
// convo_id. Agent-switching keeps that ID stable in session.journalConvoId
// while session.claudeSessionId changes between provider-native sessions.
// The ID is known immediately in interactive mode (assigned at spawn) but only
// after the first transcript event lands in fresh print mode. Until it's known,
// journal traffic for that session is buffered (bounded) and flushed —
// convo_upsert first, then the buffered frames in order — the moment the id
// shows up (see the session_id capture in handleClaudeEvent). Rooms that
// never get a session (control-room chatter) are never mirrored, matching v1
// scope.
const JOURNAL_BUFFER_LIMIT = 100;

function journalBufferPush(session, method, payload, options) {
  if (!session._journalBuffer) session._journalBuffer = [];
  if (session._journalBuffer.length >= JOURNAL_BUFFER_LIMIT) {
    session._journalBuffer.shift();
    if (!session._journalBufferOverflowWarned) {
      session._journalBufferOverflowWarned = true;
      console.warn(`[journal] pre-session-id buffer overflow for room ${session.roomId} — dropping oldest`);
    }
  }
  session._journalBuffer.push({ method, payload, options });
}

// The `repo` field for a session's establishing convo_upsert: the canonical
// host/org/name of its workdir's origin remote (lib/repo-name.js), which the
// journal matches per-org visibility on. Best-effort — no remote, or one the
// journal would not accept, sends nothing, leaving any stored value alone.
// Sent once per session process; the journal ignores an unchanged value.
function journalRepoField(session) {
  try {
    const repo = repoNames.repoFor(session?.workdir);
    return repo ? { repo } : {};
  } catch {
    return {};
  }
}

// Send now if the convo_id is known, otherwise buffer for the eventual flush.
// `options` is the publisher's per-frame options bag ({onDelivered,
// onEvicted, idemKey}); it rides the buffer too, so a hook attached to a
// pre-session-id frame still fires once the flushed frame is delivered/evicted.
// Returns whether the frame was accepted: queued for the journal, or buffered
// until the convo id arrives. Most callers ignore it.
function journalPublish(session, method, payload, options) {
  if (!JOURNAL_ENABLED) return false;
  if (session.agent !== AGENT_CODEX && /^publish(?:Text|Prompt|ToolOutput|Diff|Summary)/.test(method)) {
    if (method === 'publishPrompt' && payload.permission) {
      const { permission, ...prompt } = payload;
      payload = claudePublish.fields(prompt);
      // Copy the preview from the redacted question so both fields show the
      // same bytes, even when a redaction depends on surrounding text.
      const header = prompt.question.slice(0, prompt.question.length - permission.input.length);
      if (payload.question.startsWith(header)) {
        payload.permission = { tool: claudePublish.text(permission.tool), input: payload.question.slice(header.length) };
      }
    } else {
      payload = claudePublish.fields(payload);
    }
  }
  const convoId = journalConvoIdFor(session);
  if (convoId) {
    // Protocol requirement: a convo_upsert must reach the server before (or
    // with) the first publish to a convo — the server hard-rejects publishes
    // to conversations that don't exist yet. Sessions whose id arrives late
    // (codex thread_ids) get this via journalFlushForSession, but claude
    // sessions know their id at spawn and never buffer, so an assistant
    // notice posted before the first state-transition upsert would otherwise
    // be dropped server-side.
    if (!session._journalConvoEstablished) {
      session._journalConvoEstablished = true;
      if (method !== 'upsertConvo') {
        journalPublisher.upsertConvo(convoId, { title: session._journalTitleHint, agentKind: session.agent, ...journalRepoField(session) });
      } else {
        payload = { ...payload, ...journalRepoField(session) };
      }
    }
    return journalPublisher[method](convoId, payload, options) !== false;
  }
  journalBufferPush(session, method, payload, options);
  return true;
}

// Reconnect handler (hoisted so the createJournalPublisher arg block stays free
// of a nested `});`). Re-emits Codex outcomes (upstream behavior) and drives the
// queued-release durability retry + one-shot boot reconcile (loop #536).
function journalOnReconnect() {
  journalReemitCodexOutcomes({ sessions, publisher: journalPublisher });
  // Queued-release durability (spec §3 step 6): reconnect is one of the two
  // retry triggers. Safe on the FIRST hello_ok of a fresh boot — inherited
  // records are already `pending_inherited` (relabelled at load), which the
  // driver skips (state gate, not timing).
  republishPendingReleases();
  // Boot reconciliation (spec §5): expire every `pending_inherited` orphan.
  // DEFERRED behind a quiet-period timer, re-armed by every inbound journal
  // frame (journalHandleInboundEvent), so it fires only AFTER the reconnect
  // replay stream goes quiet. (The re-arm is not replay-specific — any inbound
  // frame pushes the timer out; during the post-reconnect burst those frames
  // are the replay.) F1 timing fix: the replay carries the echo of a
  // release that a prior process committed (journal append ran) but died before
  // acking; that echo's markAcked flips pending_inherited -> acked BEFORE this
  // reconcile runs, so a durably-committed release is never wrongly stamped
  // `expired`. Running synchronously here (the old behavior) raced the replay
  // and produced two contradictory terminal releases for one prompt. One-shot:
  // only the first hello_ok's replay is reconciled; later reconnects re-arm
  // nothing (the timer is null after the single reconcile fires).
  scheduleReleaseReconcile();
}

// Queued-release seam, retry driver and deferred boot reconcile
// (lib/queued-release-retry.js).
const {
  emitRelease,
  republishPendingReleases,
  scheduleReleaseReconcile,
  releaseReconcilePending,
} = createQueuedReleaseRetry({ releaseOutbox, journalPublisher });

function journalUpsertConvo(session, opts, options) {
  if (opts.title !== undefined && opts.title !== session._journalTitleHint) {
    session._journalTitleHint = opts.title;
    // Mirror the hint into the session record: the in-memory carry
    // (options.journalTitleHint on respawn) dies with the process, and a
    // session resumed after a full bridge restart with no hint re-applies
    // the first-user-message fallback title over the earned Gemini title.
    persistSession(session.roomId, session.claudeSessionId, session.workdir,
      session.originRoomId, { journalTitleHint: opts.title });
  }
  // Stamp the backend kind ('claude' | 'codex') on every session-scoped upsert
  // so clients can mark codex vs claude on top-level conversation rows. A
  // caller that already supplied agentKind wins. The journal keeps the last
  // non-null kind, so re-sending it on each state change is harmless.
  journalPublish(
    session,
    'upsertConvo',
    session.agent && opts.agentKind === undefined ? { ...opts, agentKind: session.agent } : opts,
    options,
  );
}

// opts.incomingHint: the title carried across a restart/resume (see
// seedJournalTitle) so a respawn adopts the prior good title instead of
// re-seeding the repo basename over it. opts.reattaching: this convo already
// exists server-side (a journalConvoId was supplied), so suppress the workdir
// seed entirely — it could only clobber the earned title.
function journalSeedTitle(session, { incomingHint, persistedHint, reattaching = false } = {}) {
  return seedJournalTitle(session, {
    workdir: session.workdir,
    serverLabel: SERVER_LABEL,
    incomingHint,
    persistedHint,
    reattaching,
    upsertConvo: journalUpsertConvo,
    warn: (m) => DEBUG && console.warn(m),
  });
}

// Single choke point for mirroring anything USER-authored into the journal:
// publishes the item, then advances the user's read marker so mirrored user
// messages don't inflate unread badges on the user's other devices. Every
// seam that mirrors something the user said/did (text replies, prompt
// answers, media uploads) MUST route through this rather than calling
// journalPublish directly, so the markRead pairing can't be forgotten by a
// future seam. journalPublish already handles the pre-session-id buffering
// case (neither journalConvoId nor claudeSessionId known yet) for both calls, so a buffered
// markRead replays right after its paired publish, in order, once the
// session id shows up (see journalFlushForSession).
function journalPublishUserItem(session, method, payload) {
  journalPublish(session, method, payload);
  journalPublish(session, 'markRead', undefined);
}

// Mirror a session_state transition, but only on actual change — busy/prompt/
// turn-end events fire far more often than the state actually flips. The
// change-dedup latch (session._journalState) lives in
// lib/journal-session-state.js: it is released when the publisher evicts the
// frame under overflow (a state that never left the box must not count as
// sent, or the row sits at `running` and every client shows "Thinking"
// forever) and the convo's current state is re-offered once the publisher
// has headroom again — `done` when the session is gone by then.
const sessionStateLatch = createSessionStateLatch({
  publish: (session, state, options, { backgroundUntil = null, silent = false } = {}) => journalUpsertConvo(session, {
    sessionState: state,
    ...(backgroundUntil ? { backgroundUntil } : {}),
    ...(silent ? { silent: true } : {}),
  }, options),
  upsertConvoDirect: (convoId, state, options) => journalPublisher.upsertConvo(convoId, { sessionState: state }, options),
  resolveSession: (convoId) => findSessionByClaudeSessionId(convoId),
  warn: (m) => console.warn(m),
});
// A turn the harness started by itself (harnessTurnOutput) is not news when
// it ends: the user did not ask for it. Its closing state (whatever ends it)
// goes out silent, so it never sends a "turn finished" push or desktop alert.
// Input of the user's own joining that turn makes it theirs again.
function journalSessionState(session, state, { harness = false } = {}) {
  let silent = false;
  if (state === 'running') session._harnessTurnRunning = harness;
  else if (session._harnessTurnRunning) {
    silent = true;
    session._harnessTurnRunning = false;
  }
  sessionStateLatch.offer(session, state, { silent });
}

// A replacement session (a crash restart, a swap) takes over the journal row
// with the state it last published. A turn the harness started by itself has
// no user turn behind it, so no recovery turn follows and no result will end
// it: its `running` would stick. The replacement says `waiting` instead,
// silently (journalSessionState's harness rule).
function settleHarnessTurnOnReplace(from, to) {
  if (!from?._harnessTurnRunning) return;
  from._harnessTurnRunning = false;
  to._harnessTurnRunning = true;
  journalSessionState(to, 'waiting');
}

// Output of a turn the harness started by itself (after a background task's
// notification, a scheduled wakeup): a turn on the session, but not busy,
// since no input of the bridge's began it. Print mode only: iv-mode prompt
// seams clear busy mid-turn too, so interactive sessions are left out.
function harnessTurnOutput(session, event) {
  return !session.iv && session.agent !== AGENT_CODEX && !session.busy && !!session.currentTurn
    && (event.type === 'assistant' || event.type === 'stream_event');
}

// Background work (a background subagent or Bash command, by the same rule
// sessionHasBackgroundWork applies) outliving the turn: the session's
// 'waiting' gets a lease, renewed while the work lasts (lib/background-scan.js).
// Scans run only while idle and apply only to the idle period they began in.
const backgroundScanner = createBackgroundScanner({
  enabled: () => JOURNAL_ENABLED,
  shuttingDown: () => shuttingDown,
  readTable: () => readProcessTableAsync(),
  hasWork: (session, table) => sessionHasBackgroundWork(session, table, handoffIdleSince(session)),
  setBackground: (session, until) => sessionStateLatch.setBackground(session, until),
});

// Mirror the bridge's current activity into an ephemeral typing/activity
// indicator ('thinking' | 'tool' | 'idle') for viewing Matron clients. Wired
// at exactly the same call sites as journalSessionState above (busy/prompt/
// turn-end/exit) plus the sendLiveOutputEvent tool-start seam — see each
// call site's own comment for which transition it represents.
//
// Deliberately NOT journalPublish/journalPublisher directly: activity is
// EPHEMERAL (see publishActivity's contract in lib/journal-publisher.js),
// the opposite of journalPublish's buffer-until-session-id semantics — a
// session whose claudeSessionId isn't known yet is skipped outright here,
// never buffered for a later flush, because a late-replayed "thinking" would
// be stale by the time it could go out. Dedup state
// (session._journalActivityState) is its own field, separate from
// session._journalState, since the two mirror independent things (durable
// session_status vs. ephemeral activity) that don't always change together.
function journalActivity(session, state, detail) {
  if (!JOURNAL_ENABLED) return;
  const convoId = journalConvoIdFor(session);
  if (!convoId) return;
  if (!activityStateChanged(session._journalActivityState, state)) return;
  session._journalActivityState = state;
  // A pending `/effort` write with no confirmation in sight settles here:
  // this is the bridge's existing "claude stopped and is waiting on the user"
  // seam, the one a TUI prompt would have preceded. Deliberately AFTER the
  // dedup guard, so only a real transition INTO idle settles a write — the
  // unconditional idle re-publishes (iv.on('prompt'),
  // handleInteractiveScreenUpdate) must not. See lib/effort-tracker.js.
  if (state === 'idle' && noteEffortIdle(session)) persistEffortLevel(session);
  journalPublisher.publishActivity(convoId, state,
    typeof detail === 'string' && session.agent !== AGENT_CODEX ? claudePublish.text(detail) : detail);
}

// Compute and publish a structured `diff` journal event for an
// Edit/Write/MultiEdit tool_use, which the apps render as a diff card (see
// the diff-cards design in matron-apple).
// `label` is the subagent label, null for the parent agent. Published at
// tool_use time, same semantics as the old message (a denied edit still
// shows its card). Deliberately SYNCHRONOUS end to end: journalPublish
// delivers in call order, so an async diff compute would let later stream
// events publish first and reorder cards against their tool_use. The only
// I/O is Write's size-capped readFileSync of the old content inside
// computeEditDiff, which swallows every failure — journal problems never
// break the session's event handling.
function buildEditDiffPayload(session, toolName, input, label) {
  const absPath = path.isAbsolute(input.file_path)
    ? input.file_path
    : path.join(session.workdir, input.file_path);
  const result = computeEditDiff(toolName, input, session.workdir, { redact: claudePublish.diffSource });
  if (!result) return null;
  return {
    file_path: absPath,
    display_path: input.file_path,
    viewer_url: generateFileLink(absPath, session.workdir, session.showFilePinnedRoots),
    tool: toolName,
    label: label || null,
    diff: result.diff,
    added: result.added,
    removed: result.removed,
    truncated: result.truncated,
    new_file: result.newFile,
    from: 'assistant',
  };
}

function publishEditDiff(session, toolName, input, label) {
  if (!JOURNAL_ENABLED || !input?.file_path) return;
  const payload = buildEditDiffPayload(session, toolName, input, label);
  if (!payload) return;
  journalPublish(session, 'publishDiff', payload);
}

// A subagent's Edit/Write/MultiEdit diff card, routed straight to the child
// convo (spec PR B) rather than into the parent. Children exist only after the
// parent session id is known, so this publishes directly (no pre-session-id
// buffering) — the child's convo_upsert was already enqueued at discovery, so
// it reaches the server before this diff (FIFO queue). label is null: the card
// is the child's own edit, and the child convo is already the subagent.
function publishEditDiffToConvo(session, convoId, toolName, input) {
  if (!JOURNAL_ENABLED || !convoId || !input?.file_path) return;
  const payload = buildEditDiffPayload(session, toolName, input, null);
  if (!payload) return;
  journalPublisher.publishDiff(convoId, claudePublish.fields(payload));
}

// Account-wide rate limits for the status frame, shared across all sessions
// (they're a property of the account, not a session). Refreshed by shelling
// out to `claude -p "/usage"` — a local command that costs no API tokens but
// does boot a claude process, hence the throttle: at most one fetch per
// LIMITS_REFRESH_MS, refreshed only when turns are actually ending (nothing
// runs overnight). A failed fetch stamps attemptedAt too, so an outage can't
// turn every turn end into a spawn storm.
let _boxStatusRepublishHandle = null;
const LIMITS_REFRESH_MS = parseInt(process.env.LIMITS_REFRESH_MS || '300000', 10); // 5 min
// okAt: the last successful /usage fetch; streamAt: the last stream reading.
// attemptedAt drives the refresh throttle (failed fetches stamp it too);
// fetchedAt is when the held lines were actually measured, reported as as_of.
// identityKey: accountKey() of the Claude login the held lines were read
// under (undefined until a read lands); reconcileLimitsIdentity drops the
// lines when the current login differs.
const usageLimitsCache = { streamAt: 0, streamFieldAt: {}, lines: null, fetchedAt: 0, attemptedAt: 0, okAt: 0, inflight: null, identityKey: undefined };
// When a session was last live on this box (heartbeat-sampled, or a
// session's own lastActivityAt): the pre-reset read runs only within an
// hour of it (lib/box-status.js claudeLimitsHeartbeatDue).
let lastLiveSessionAt = 0;
// The `claude -p /usage` one-shots in flight, so shutdown can kill one it
// stopped waiting for instead of leaving it behind.
const usageFetchProcs = new Set();
// A refresh that yields no limits is logged once per streak, not only under
// DEBUG: a box whose /usage never prints them otherwise just shows no limits.
const usageMissLog = createUsageMissLogger((m) => console.warn(m));
const claudeLogin = createLoginTracker();
const codexLogin = createLoginTracker();
for (const [provider, tracker] of [['claude', claudeLogin], ['codex', codexLogin]]) {
  tracker.onChange(state => {
    console.log(`Login health: ${provider} ${state}`);
    publishBoxStatus('login health');
  });
}
let lastClaudeLoginProbe = -Infinity;
const codexAccountReader = createCodexAccountReader();
// Codex quota lines for box_status: the account-scoped `account/rateLimits/read`
// query via the shared reader, on the Claude cache's LIMITS_REFRESH_MS throttle,
// only where Codex can run. A failed read keeps the previous lines
// (lib/box-status.js).
const codexLimits = createCodexLimitsRefresher({
  read: ({ force } = {}) => codexAccountReader.read(DEFAULT_WORKDIR, { force }),
  available: () => detectCodexBinary(),
  refreshMs: LIMITS_REFRESH_MS,
  onFresh: () => publishBoxStatus('codex limits refresh'),
  onReading: value => {
    if (!value || value.nonSubscription || !detectCodexBinary()) codexLogin.clear();
    else if (value.limitsAuth) codexLogin.fail(value.limitsAuth);
    else if (!value.limitsError && Array.isArray(value.limits)) codexLogin.ok();
  },
});
function refreshCodexLimits() {
  // Same gate as refreshUsageLimits: nothing consumes it without the journal.
  if (!JOURNAL_ENABLED) return null;
  if (codexLimits.cache.account && codexStreamFresh(codexLimits.cache) &&
      [...sessions.values()].some(s => s.alive && !s._autoStopped && s.agent === AGENT_CODEX && sessionHasFreshCodexLimits(s))) return null;
  return codexLimits.refresh();
}
const codexTelemetryReader = new CodexTelemetryReader();
const parseRateLimitEvent = createRateLimitParser(debug);
const streamLimitsStatus = createStreamStatusDebouncer({
  snapshot: () => [usageLimitsCache.identityKey, codexLimits.cache.account,
    ...[usageLimitsCache.lines, codexLimits.cache.lines].map(lines => (lines || [])
      .map(({ id, label, percent, resets_at }) => [id, label, percent, resets_at]).sort())],
  publish: () => publishBoxStatus('stream limits'),
});

function receiveClaudeLimits(event) {
  if (!JOURNAL_ENABLED) return;
  const parsed = parseRateLimitEvent(event);
  if (!parsed.length) return;
  syncClaudeIdentity();
  const patches = parsed.filter(p => Number.isInteger(p.percent) || usageLimitsCache.lines?.some(l => l.id === p.id));
  if (!patches.length) return;
  const lines = mergeStreamLimits(usageLimitsCache.lines, patches);
  if (!lines.length) return;
  usageLimitsCache.lines = lines;
  usageLimitsCache.identityKey = accountKey(getAccountIdentity());
  const now = Date.now();
  // Per field, so a /usage read racing this patch keeps its own values for
  // the fields the stream did not touch (mergeUsageReading).
  for (const p of patches) {
    for (const field of ['percent', 'resets_at']) if (field in p) usageLimitsCache.streamFieldAt[`${p.id}:${field}`] = now;
  }
  // Only a measured percentage makes the reading fresh: a reset-only patch
  // must not renew as_of or hold off the 30-minute /usage fallback.
  if (patches.some(p => Number.isInteger(p.percent))) usageLimitsCache.streamAt = usageLimitsCache.fetchedAt = now;
  streamLimitsStatus.changed();
}

function sessionHasFreshCodexLimits(session) {
  const account = session._codexMetadata?.account;
  return !!account && !!codexLimits.cache.account &&
    accountKey(account) === accountKey(codexLimits.cache.account) && codexStreamFresh(codexLimits.cache);
}

function receiveCodexLimits(session, telemetry) {
  const cache = codexLimits.cache;
  const account = session._codexMetadata?.account;
  // Require an identified workspace and actual event time (not tail read time).
  if (!JOURNAL_ENABLED || !account || !cache.account || accountKey(account) !== accountKey(cache.account)) return;
  if (telemetry.limitsAt <= Math.max(cache.streamAt || 0, cache.fetchedAt) || telemetry.limitsAt > Date.now()) return;
  cache.lines = mergeStreamLimits(cache.lines, telemetry.limits, { preserveLabel: false });
  cache.streamAt = cache.fetchedAt = telemetry.limitsAt;
  streamLimitsStatus.changed();
}


async function refreshCodexMetadata(session, options) {
  const metadata = await codexAccountReader.read(session.workdir, options);
  if (!session.alive || sessions.get(session.roomId) !== session) return metadata;
  if (session._codexMetadata === metadata) return metadata;
  session._codexMetadata = metadata;
  journalStatus(session);
  return metadata;
}

async function refreshCodexTelemetry(session, { force = false } = {}) {
  if (!session.claudeSessionId || !session.alive) return;
  if (session._codexTelemetryInflight) {
    if (!force) return session._codexTelemetryInflight;
    // A turn may close during a poll. Read again after that poll finishes so
    // a pre-completion snapshot cannot hide the final token counts.
    await session._codexTelemetryInflight;
    return refreshCodexTelemetry(session);
  }
  const threadId = session.claudeSessionId;
  const revision = session._codexUsageRevision || 0;
  session._codexTelemetryInflight = codexTelemetryReader.read(threadId).then(telemetry => {
    if (!session.alive || sessions.get(session.roomId) !== session || session.claudeSessionId !== threadId) return;
    if (telemetry.limits?.length) receiveCodexLimits(session, telemetry);
    if ((session._codexUsageRevision || 0) !== revision || session.codex?.usage) return;
    if (telemetry.usage) session._codexNativeUsage = telemetry.usage;
    if (telemetry.context) {
      session._lastContextTokens = telemetry.context.tokens;
      session._codexContextWindow = telemetry.context.window;
    }
    if (telemetry.model) session._codexObservedModel = telemetry.model;
    if (telemetry.effort) session._codexObservedEffort = telemetry.effort;
    journalStatus(session);
  }).finally(() => { session._codexTelemetryInflight = null; });
  return session._codexTelemetryInflight;
}

// Kick off a background limits refresh if the cache is stale. Returns the
// in-flight promise (resolving true when the cache gained fresh lines) when
// a fetch is running, or null when the cache is still fresh — callers use
// the promise to repaint the status frame once new numbers land.
// `force` skips the freshness check (never the in-flight dedupe): a
// usage-limit stall means the cached meters are wrong by definition, and
// the reset time the roster shows must come from a fetch made after it.
function refreshUsageLimits(cwd, { force = false } = {}) {
  // The cache exists solely to feed status frames — with the journal
  // disabled nothing consumes it, and each refresh boots a claude process.
  if (!JOURNAL_ENABLED) return null;
  // Codex lines ride the same triggers on their own throttle (fire-and-forget).
  refreshCodexLimits();
  if (!claudeSpawnable()) return null;
  if (usageLimitsCache.inflight) return usageLimitsCache.inflight;
  // A re-login since the last read empties the cache (and its throttle).
  syncClaudeIdentity();
  if (!force && Date.now() - usageLimitsCache.attemptedAt < LIMITS_REFRESH_MS) return null;
  // The login the reading belongs to, taken before and after the read: a
  // reading that straddles a re-login cannot be told apart, so it is dropped.
  const identityBefore = accountKey(getAccountIdentity({ fresh: true }));
  const startedAt = Date.now();
  usageLimitsCache.inflight = (async () => {
    const loginRevision = claudeLogin.revision();
    const [auth, raw] = await Promise.all([
      readClaudeLogin(cwd).then(auth => {
        // A logout seen across a re-login belongs to the old account.
        if (auth?.loggedIn === false && claudeLogin.revision() === loginRevision &&
            accountKey(getAccountIdentity({ fresh: true })) === identityBefore) {
          claudeLogin.fail('logged_out', { expires_at: auth.expires_at });
        }
        return auth;
      }),
      fetchUsageLimitsText(cwd).catch(e => ({ error: e })),
    ]);
    if (raw?.error) throw raw.error;
    const parsed = parseUsageLimits(raw);
    // A newer observation wins, except that a fresh ok may still refresh the
    // expiry of a login that is ok now (busy boxes confirm ok on every reply).
    const loginFresh = claudeLogin.revision() === loginRevision || claudeLogin.snapshot()?.state === 'ok';
    if (loginFresh && auth?.loggedIn !== false && parsed.ok && accountKey(getAccountIdentity({ fresh: true })) === identityBefore) {
      claudeLogin.ok(auth ? { expires_at: auth.expires_at } : {});
    } else if (claudeLogin.revision() === loginRevision && !shuttingDown && !parsed.ok && auth?.loggedIn === true && auth.authMethod === 'claude.ai' &&
        !isClaudeSubscriptionBanner(raw) && Date.now() - lastClaudeLoginProbe >= CLAUDE_LOGIN_PROBE_MIN_MS) {
      lastClaudeLoginProbe = Date.now();
      const probeRevision = claudeLogin.revision();
      const probe = await runClaudeLoginCommand(cwd, ['-p', '--model', 'haiku', 'Reply with the word OK.', ...USAGE_PROBE_ARGS.slice(2)], 90_000);
      if (claudeLogin.revision() === probeRevision && accountKey(getAccountIdentity({ fresh: true })) === identityBefore) {
        if (probe?.code === 0) claudeLogin.ok({ expires_at: auth.expires_at });
        else if (probe?.kind) claudeLogin.fail(probe.kind, { expires_at: auth.expires_at });
      }
    }
    return { parsed, raw };
  })()
    .then(({ parsed, raw }) => {
      usageLimitsCache.attemptedAt = Date.now();
      const identityAfter = accountKey(getAccountIdentity({ fresh: true }));
      if (parsed.ok && identityAfter !== identityBefore) {
        syncClaudeIdentity();
        usageMissLog.miss({ error: new Error('the Claude login changed during the read') });
        return false;
      }
      if (parsed.ok) {
        usageLimitsCache.lines = mergeUsageReading(usageLimitsCache, parsed.lines, startedAt);
        usageLimitsCache.fetchedAt = usageLimitsCache.attemptedAt;
        usageLimitsCache.okAt = usageLimitsCache.fetchedAt;
        usageLimitsCache.identityKey = identityAfter;
        usageMissLog.ok();
        // Fresh numbers: the journal's copy of this box's status is stale
        // the moment they land.
        publishBoxStatus('limits refresh');
      } else {
        usageMissLog.miss({ raw });
      }
      return parsed.ok;
    })
    .catch((e) => {
      debug(`Usage limits refresh failed: ${e.message}`);
      usageMissLog.miss({ error: e });
      usageLimitsCache.attemptedAt = Date.now();
      return false;
    })
    .finally(() => { usageLimitsCache.inflight = null; });
  return usageLimitsCache.inflight;
}

// The read a usage-limit stall decides on. A read already running began before
// the stall and may still show the meter just under its limit, and nothing
// decides again until the reset, so it is followed by one more. If that one
// fails, the earlier reading stands.
function refreshUsageLimitsAfterStall(cwd) {
  const earlier = usageLimitsCache.inflight;
  const refresh = refreshUsageLimits(cwd, { force: true });
  if (!earlier || !refresh) return refresh;
  return earlier.then(async (updated) => {
    // A read started now could outlive the bridge.
    if (shuttingDown) return updated;
    if (await refreshUsageLimits(cwd, { force: true })) return true;
    // Unless the login changed meanwhile: it was another account's reading.
    syncClaudeIdentity();
    return updated && !!usageLimitsCache.lines;
  });
}

// The heartbeat's Claude read (see claudeLimitsHeartbeatDue): only while a
// session is live and stream readings are stale, or just before a weekly reset
// on a box used in the last hour. A re-login clears the cache's
// throttle, so a busy box also re-reads at once after one.
function heartbeatClaudeLimits(now = Date.now()) {
  if (!JOURNAL_ENABLED || !claudeSpawnable()) return null;
  syncClaudeIdentity();
  let live = 0;
  for (const [, s] of sessions) {
    if (s?.alive && !s._autoStopped) live += 1;
    if (typeof s?.lastActivityAt === 'number' && s.lastActivityAt > lastLiveSessionAt) lastLiveSessionAt = s.lastActivityAt;
  }
  if (live > 0) lastLiveSessionAt = now;
  if (!claudeLimitsHeartbeatDue({
    cache: usageLimitsCache, now, liveSessions: live, lastActiveAt: lastLiveSessionAt, refreshMs: LIMITS_REFRESH_MS,
  })) return null;
  return refreshUsageLimits(DEFAULT_WORKDIR, { force: true });
}

// Before the last report a stopping box sends: a reading older than the
// refresh floor is re-read (Claude and Codex in parallel), waiting at most
// SHUTDOWN_LIMITS_WAIT_MS (8 s at most). Skipped on a restart — a
// self-restart onto new code or restart.ps1's POST /shutdown: the box is not
// going to sleep (shutdownLimitsWaitMs gives 0 for both) — and when nothing
// is cached that could be refreshed. Never throws.
async function refreshLimitsBeforeShutdown(signal) {
  if (!JOURNAL_ENABLED) return;
  const waitMs = shutdownLimitsWaitMs(process.env, signal);
  if (waitMs <= 0) return;
  const now = Date.now();
  const pending = [];
  try {
    if (claudeSpawnable() && (usageLimitsCache.inflight || now - usageLimitsCache.okAt >= LIMITS_REFRESH_MS)) {
      const p = refreshUsageLimits(DEFAULT_WORKDIR, { force: true });
      if (p) pending.push(p.catch(() => false));
    }
    if (codexSpawnable() && (codexLimits.cache.inflight || now - codexLimits.cache.attemptedAt >= LIMITS_REFRESH_MS)) {
      const p = codexLimits.refresh({ force: true });
      if (p) pending.push(p.catch(() => false));
    }
  } catch { /* best-effort */ }
  if (pending.length === 0) return;
  let timer;
  let timedOut = false;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => { timedOut = true; resolve(); }, waitMs); timer.unref?.(); });
  await Promise.race([Promise.all(pending), deadline]);
  clearTimeout(timer);
  // Out of time: kill the /usage one-shot rather than leave it running
  // after this process (and the report) are gone.
  if (timedOut) killUsageFetches();
}

function killUsageFetches() {
  for (const proc of usageFetchProcs) {
    try { void killProcessTree(proc.pid, 'SIGKILL', { kill: (sig) => { try { proc.kill(sig); } catch { /* already gone */ } }, log: debug }); } catch { /* best-effort */ }
  }
  usageFetchProcs.clear();
}

// The reading a no-model start decides its model on. A cache this fresh is
// used as it stands; an older one (the box may have idled for hours while
// other boxes on the same account spent the meter) is refreshed first — a
// /usage one-shot takes ~10 s — after which whatever the cache holds
// decides. Budget against the journal's 30 s start timeout: this wait (12 s)
// plus the mission pre-join's joinDeadlineMs (5 s) run in sequence before
// the reply; startSession itself returns at spawn, not at Claude's boot.
// Raise either and the sum must stay well under 30 s, or the journal fails
// a spawn this bridge goes on to start.
const START_LIMITS_FRESH_MS = 15 * 60 * 1000;
const START_LIMITS_WAIT_MS = 12_000;
function startModelFallbackFromLimits() {
  const defaultModel = defaultModelNow();
  const decide = () => spawnModelFallback({ defaultModel, lines: usageLimitsCache.lines });
  // Nothing to fall back from: skip the /usage spawn entirely.
  if (!isFableModel(defaultModel)) return null;
  if (usageLimitsCache.lines && Date.now() - usageLimitsCache.okAt < START_LIMITS_FRESH_MS) return decide();
  const refresh = refreshUsageLimits(DEFAULT_WORKDIR, { force: true });
  if (!refresh) return decide();
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, START_LIMITS_WAIT_MS); timer.unref?.(); });
  return Promise.race([refresh.catch(() => false), deadline]).then(() => { clearTimeout(timer); return decide(); });
}

// Logged-in Claude account for the status frame and box_status, read from
// ~/.claude.json's oauthAccount (the same account every session on this
// bridge runs as): {email, org_id?}. The file is re-parsed only when its
// mtime or size changes (one open and fstat per call), so a re-login is seen at the
// next report instead of up to LIMITS_REFRESH_MS later. Read failures (file
// missing mid-login, torn write) keep the previous value; a stale identity
// beats a flickering one. `fresh` skips the stat shortcut.
const accountIdentityCache = { identity: null, stamp: null };

function getAccountIdentity({ fresh = false } = {}) {
  // One descriptor for the stat and the read, so the stamp describes the
  // bytes that were parsed.
  let fd;
  try {
    fd = fs.openSync(path.join(os.homedir(), '.claude.json'), 'r');
  } catch {
    return accountIdentityCache.identity;
  }
  try {
    const st = fs.fstatSync(fd);
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (!fresh && stamp === accountIdentityCache.stamp) return accountIdentityCache.identity;
    const config = JSON.parse(fs.readFileSync(fd, 'utf-8'));
    accountIdentityCache.identity = claudeIdentityFromConfig(config);
    accountIdentityCache.stamp = stamp;
  } catch (e) {
    debug(`Could not read account email from ~/.claude.json: ${e.message}`);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
  return accountIdentityCache.identity;
}

function getAccountEmail() {
  return getAccountIdentity()?.email || null;
}

// Drops the cached Claude lines when the login changed since they were read
// (lib/box-status.js reconcileLimitsIdentity). Returns true when it did.
function syncClaudeIdentity() {
  if (!reconcileLimitsIdentity(usageLimitsCache, getAccountIdentity())) return false;
  console.log('Usage limits: the Claude login changed; dropped the previous account\'s reading');
  return true;
}

// Publish the session's header data (model, context gauge, rate limits) as
// an ephemeral status frame for Matron clients. Same skip-if-no-session-id
// rule as journalActivity — never buffered, a late status would be stale.
// The context tokens (session._lastContextTokens) come from the turn's last
// parent assistant event's usage (set in case 'assistant'), or from the
// compact_boundary's post-compact size right after a compaction; limits come
// from the shared cache above. No dedup needed: this fires once per turn
// end, and the journal server's per-convo cache makes redelivery idempotent.
function journalStatus(session) {
  if (!JOURNAL_ENABLED) return;
  const convoId = journalConvoIdFor(session);
  if (!convoId) return;
  // Host CPU/RAM vitals are host-global, not account- or agent-specific, so
  // they ride on every frame (Claude and Codex) at TOP LEVEL (status.vitals) —
  // NOT in limits[], which clients render as account subscription
  // meters. hostVitals() only READS the sampler cache (the 15s interval owns
  // sampling); it never samples here.
  const vitals = hostVitals();
  const isCodex = session.agent === AGENT_CODEX;
  const codexOptions = isCodex ? codexSessionOptions(session) : null;
  // A fresh stream reading on this session's account beats the metadata read.
  const codexStatusLimits = isCodex
    ? (sessionHasFreshCodexLimits(session) ? codexLimits.cache.lines : session._codexMetadata?.limits) || []
    : null;
  const status = buildSessionStatus({
    model: isCodex ? codexOptions.model : session.currentModel || session.initData?.model,
    contextTokens: session._lastContextTokens,
    // Codex supplies its real window; an unknown window must not use Claude's
    // fallback. Claude's is settled from the chosen alias, the id and the
    // gauge (lib/session-status.js sessionContextWindow).
    contextWindow: isCodex ? session._codexContextWindow || null
      : sessionContextWindow({ model: session.currentModel || session.initData?.model, alias: session._modelAlias, contextTokens: session._lastContextTokens }),
    limits: isCodex ? codexStatusLimits : (usageLimitsCache.lines || []),
    stall: session._stall || undefined,
    modelOptions: isCodex ? codexOptions.modelOptions : modelOptions(),
    effortLevels: isCodex ? codexOptions.effortLevels : effortOptions(),
    effort: isCodex ? codexOptions.effort : trackedEffort(session),
    email: getAccountEmail(),
    // Absolute path for the client's header workdir segment: session.workdir
    // can be relative (it is passed through from the resume/start args), so
    // resolve it here rather than shipping a bare relative fragment.
    workdir: session.workdir ? path.resolve(session.workdir) : undefined,
    vitals,
    // Spawn-time extras: the same effectiveExtras() list the spawn and the
    // restart notice use (session choice plus machine defaults). Always an
    // array, so "off" reaches clients as []. Legacy Codex exec spawns with an
    // empty MCP config and so has none. Share's token is only minted after
    // pinning roots succeeds, so a failed setup must not report it as on.
    extras: isCodex && !CODEX_APP_SERVER ? [] : effectiveExtras(session.mcpExtras ?? [], DEFAULT_MCP_EXTRAS).filter(extra => (extra !== 'share' || session.showFileToken) && !session.skippedMcpExtras?.includes(extra) && (extra !== CONNECTORS_EXTRA || !isCodex)),
  });
  // The shared account email cache is Claude-specific — strip it from Codex
  // frames. Codex supplies its own limits; host vitals stay on both.
  if (isCodex) {
    delete status.email;
    // Explicitly clear a prior provider's limits, including on fetch failure.
    status.limits = codexStatusLimits;
  }
  if (Object.keys(status).length === 0) return;
  // Stamp only when the frame actually left the bridge — a publish dropped
  // by the socket layer (journal down, unserializable) must not eat the next
  // repaint window, or the header stays stale for a full throttle interval
  // after the socket comes back.
  if (journalPublisher.publishStatus(convoId, status)) {
    session._statusPublishedAt = Date.now();
  }
}

// Seed the Matron header at spawn instead of leaving it blank until the first
// turn ends (new chats showed no model/context/usage for
// their whole first turn). Publishes whatever is known pre-turn — model when
// one was chosen, workdir, account email, cached limits, host vitals; the
// context gauge genuinely needs a turn and joins later (buildSessionStatus
// omits absent parts, clients keep what they last rendered). Also kicks the
// throttled limits refresh so the usage bars land shortly after a fresh
// bridge boot. Fails soft
// everywhere: journalStatus skips without a convo id, publishStatus drops
// frames while the journal socket is down.
function journalSpawnStatus(session) {
  journalStatus(session);
  if (session.agent === AGENT_CODEX) {
    void refreshCodexMetadata(session);
    refreshCodexLimits();
    void refreshCodexTelemetry(session);
    return;
  }
  const refresh = refreshUsageLimits(session.workdir || DEFAULT_WORKDIR);
  if (refresh) {
    refresh.then((updated) => {
      if (updated && session.alive) journalStatus(session);
    });
  }
}

// Stream in-progress assistant text to viewing Matron clients as an ephemeral
// overlay. Same skip-if-no-session rule as journalActivity — a session whose
// claudeSessionId isn't known yet is skipped outright, never buffered: an
// ephemeral stream frame replayed later would be stale. Mints a stable
// per-message ref (the message id, see lib/journal-stream.js) so all of one
// message's deltas coalesce under a single overlay; when Claude moves on to a
// new message, the previous overlay's pending frames are discarded before the
// new ref takes over. The current ref lives on the session so flushResponse can
// thread it into the durable publish (see sendToRoom) and the client retires
// the overlay by ref. replaceText is the full cumulative message text so far
// (latest-wins), never a delta — see the publisher's wire-contract comment.
function journalStream(session, messageId, replaceText) {
  if (!JOURNAL_ENABLED) return;
  const convoId = journalConvoIdFor(session);
  if (!convoId) return;
  const nextRef = streamRefFor(session._journalStreamRef, session._journalStreamMsgId, messageId);
  if (session._journalStreamRef && session._journalStreamRef !== nextRef) {
    // A new assistant message superseded the previous overlay WITHOUT its
    // durable publish having retired it. That durable is provably never
    // coming: on the normal path flushResponse -> sendCallback -> sendToRoom
    // consumes the armed ref (and nulls _journalStreamRef) synchronously
    // before control returns here, so reaching this branch means the old
    // buffer was discarded unflushed (waitingForAnswer) or there was no
    // sendCallback to publish it. Clear, don't just drop: collapse the
    // orphaned overlay with a final empty replace_text.
    journalPublisher.endStream(convoId, session._journalStreamRef, { clear: true });
  }
  session._journalStreamRef = nextRef;
  session._journalStreamMsgId = messageId;
  // A partial quote/PEM/operator pattern cannot be safely redacted. Never send
  // a raw prefix, even ephemerally; flushResponse publishes the complete text.
  journalPublisher.stream(convoId, nextRef, session.agent === AGENT_CODEX ? replaceText : PENDING_REDACTION_TEXT);
}

// Retire a still-open streaming overlay that was NOT already retired by a
// durable publish. Called at every turn-end / session-exit seam alongside
// journalActivity(session, 'idle'): the normal path already cleared
// _journalStreamRef when the final message published (carrying the ref), so
// this only fires for a turn that streamed but produced no durable final
// message (interruption, /stop, session exit mid-stream) — the "no dangling
// overlay" case. Sends an empty replace_text so the client collapses the
// overlay (its finalized-message retire is never coming). Also clears any
// armed-but-unconsumed durable ref so it can't leak onto a later publish.
function journalStreamClear(session) {
  if (!JOURNAL_ENABLED) return;
  session._journalDurableRef = null;
  const convoId = journalConvoIdFor(session);
  if (!convoId) return;
  const ref = session._journalStreamRef;
  if (!ref) return;
  session._journalStreamRef = null;
  session._journalStreamMsgId = null;
  journalPublisher.endStream(convoId, ref, { clear: true });
}

// Record a user's accepted prompt answer in the session's own history. The
// journal already holds the answer: every answer arrives as a journal event.
function recordUserAnswer(session, text) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) return;
  recordConversationMessage(session, 'user', body);
}

function reportPromptAnswerDeliveryFailure(session, error) {
  const detail = error?.message || String(error || 'unknown error');
  const message = `Could not deliver the prompt answer to Claude: ${detail}`;
  debug(message);
  if (session.sendCallback) session.sendCallback(message);
}

// Mirror a media upload the user just sent into the journal, once it has been
// downloaded and materialized locally.
// Best-effort and fire-and-forget: the HTTP media upload is awaited inside
// this async IIFE, but the call site never awaits journalMirrorUserMedia
// itself, so a slow or dead journal server never delays the Claude
// media flow. uploadMedia already fails open (null on any failure); a null
// here just means the file/image event is skipped — a journal event without
// a blob to point at is useless. image vs file is chosen by content-type
// prefix (not msgtype), since a PDF or a picture sent as a generic
// m.file still has an image/* or application/pdf mime either way.
function journalMirrorUserMedia(session, { buffer, mime, name, dims }) {
  if (!JOURNAL_ENABLED) return;
  (async () => {
    try {
      const media = await journalPublisher.uploadMedia({ bytes: buffer, contentType: mime, name });
      if (!media) return;
      const isImage = typeof mime === 'string' && mime.startsWith('image/');
      const payload = {
        blob_ref: media.media_id,
        content_type: media.content_type,
        name,
        size: media.size,
        from: 'user',
      };
      if (isImage && dims) payload.dims = dims;
      journalPublishUserItem(session, isImage ? 'publishImage' : 'publishFile', payload);
    } catch (e) {
      try { console.warn(`[journal] media mirror failed: ${e.message}`); } catch { /* logging must never throw */ }
    }
  })();
}

// Called once claudeSessionId becomes known: establishes the conversation
// (with whatever title we've learned so far, if any) and replays anything
// buffered while we didn't yet know the convo_id, in order.
function journalFlushForSession(session) {
  const convoId = journalConvoIdFor(session);
  if (!convoId) return;
  session._journalConvoEstablished = true;
  journalPublisher.upsertConvo(convoId, { title: session._journalTitleHint, ...journalRepoField(session) });
  const buffered = session._journalBuffer;
  session._journalBuffer = null;
  if (!buffered) return;
  for (const { method, payload, options } of buffered) {
    journalPublisher[method](convoId, payload, options);
  }
}

// Room card for a spawn downgraded from bypass (lib/permission-prompt.js
// guardSpawnBypass: root, or managed settings that disable bypass). Must run after the session is in `sessions`: sendToRoom
// mirrors into the journal via sessions.get(roomId) and drops the notice for
// a room with no live entry.
function postBypassDowngradeWarning(roomId, warning) {
  Promise.resolve(sendToRoom(roomId, warning)).catch(() => {});
}

// Coordinator role for one spawn (spec 2026-09-23 §2a). createSession is
// synchronous with a dozen callers, so the spawn reads the cached answer and
// kicks a throttled GET /coordinator behind it; hello_ok and `coordinator`
// events are what keep the cache current. The room's journal conversation id
// can sit in any of these fields depending on the path (fresh, resume,
// pre-init restart, agent switch), so all of them are candidates. A role
// that is not known yet (journal not reached since boot) spawns an ordinary
// session and says so — never a failed spawn. Said once per room, and only
// on a box with a journal: without one the role is never known, and a line
// on every spawn forever is noise.
const coordinatorUnknownWarned = new Set();
function coordinatorRoleAtSpawn(roomId, resumeSessionId, options, persisted) {
  const candidates = [
    options.journalConvoId,
    persisted?.journalConvoId,
    persisted?.sessionId,
    resumeSessionId,
    options.presetSessionId,
  ];
  const role = coordinatorLookup.roleFor(candidates);
  // Role not known yet: ask the journal now, and once it answers, give this
  // session the role if it is the Coordinator (reconcileLiveCoordinator).
  // The session is in `sessions` by then: the answer comes back on a later
  // tick than this synchronous spawn.
  if (role.known) coordinatorLookup.refresh();
  else void coordinatorLookup.refresh({ force: true }).then(reconcileLiveCoordinator);
  memoryLookup.refresh();
  userDefaults.refresh();
  refreshJournalIdentity();
  if (JOURNAL_ENABLED && !role.known && !coordinatorUnknownWarned.has(roomId) && candidates.some((c) => typeof c === 'string' && c)) {
    coordinatorUnknownWarned.add(roomId);
    console.warn(`[coordinator] ${roomId}: coordinator not known yet (journal has not answered GET /coordinator) — starting as an ordinary session`);
  }
  return role.coordinator;
}

// Once graceful shutdown has begun, a killed child must not be respawned by
// the crash-restart handlers while the journal flush is still running.
function shouldAutoRestart(exitCode, session, shuttingDown) {
  return !shuttingDown && exitCode !== 0 && session.restartCount < 3 && !session._resumeFailed;
}

// Small seams over the worktree service, so the exit handlers and
// recreateSession (lifted into sandboxes by some tests) call functions.
function worktreeRemovedFor(workdir) { return worktreeService.removedFor(workdir); }
// Like worktreeRemovedFor, but also follows a Claude transcript that moved
// into a managed worktree (the session changed cwd mid-flight): if that
// worktree is gone, the resume must be refused rather than started fresh on
// the same id.
function worktreeRemovedForResume(workdir, agent, sessionId) {
  const direct = worktreeRemovedFor(workdir);
  if (direct || agent !== AGENT_CLAUDE || !sessionId) return direct;
  try {
    if (fs.existsSync(transcriptPathFor(workdir, sessionId))) return null;
    const found = findTranscriptBySessionId(sessionId);
    return found?.workdir ? worktreeRemovedFor(found.workdir) : null;
  } catch { return null; }
}
function worktreeRemovedMessage(entry) { return new WorktreeRemovedError(entry).message; }
// An exit handler that would respawn a session into a removed worktree stops
// instead (the respawn would resume in a different folder): marked like a
// failed resume, with the reason said in the conversation.
function noteWorktreeGone(session) {
  const gone = worktreeRemovedFor(session.workdir);
  if (!gone) return;
  session._resumeFailed = true;
  Promise.resolve(sendToRoom(session.roomId, worktreeRemovedMessage(gone))).catch(() => {});
}

// Crash restarts (lib/crash-recovery.js): the process died on its own and was
// respawned. Count it, keep a bounded record, flag a burst to the user, and
// carry a session that died mid-turn on with a turn saying so.
const crashWatch = createCrashWatch();
const CRASH_LOG_FILE = path.join(os.homedir(), '.matron-bridge-crash-log.jsonl');
const CRASH_RECOVERY_DELAY_MS = 2_000;
// How long the marker sweep waits for that recovery turn to start (it can sit
// behind a resume hold) before it treats the interrupted turn's marker as
// stale. Bounded so a recovery that is refused or never delivered cannot leave
// the conversation marked mid-turn for the life of the bridge.
const CRASH_RECOVERY_MARKER_GRACE_MS = 15 * 60_000;

function onCrashRestart(session, restarted, exitCode, signal = null) {
  // A child the bridge itself killed during shutdown is not a crash.
  if (shuttingDown) return;
  try {
    const wasBusy = !!session.busy;
    const convoId = journalConvoIdFor(restarted);
    const result = crashWatch.note({ convoId, exitCode, signal, wasBusy });
    appendCrashLog(CRASH_LOG_FILE, { at: new Date().toISOString(), convoId, exitCode, signal, wasBusy, concurrent: result.count });
    console.warn(`[crash-restart] ${convoId} exit=${exitCode} signal=${signal ?? 'none'} busy=${wasBusy} concurrent=${result.count}`);
    if (result.burst) {
      console.error(`[crash-restart] BURST: ${result.count} sessions crashed within ${CRASH_BURST_WINDOW_MS / 1000}s; load=${os.loadavg().map(n => n.toFixed(2)).join(' ')}`);
      // The sender of a signal is not visible from here, but a snapshot of the
      // process table taken now shows what else was running. Same portable
      // command the idle reaper uses; a failure only degrades the log line.
      const { file, args } = processTableCommand();
      execFile(file, args, { timeout: 5000, maxBuffer: 1 << 20, env: stripJournalCreds(), windowsHide: true }, (err, out) => {
        console.error(`[crash-restart] process snapshot at burst:\n${err ? `unavailable: ${err.message}` : truncateSnapshot(out)}`);
      });
      // One notice: the Coordinator's chat, or without a Coordinator the chat
      // of the session whose crash crossed the threshold.
      const noticeConvoId = coordinatorLookup.snapshot().convoId || convoId;
      const text = burstNoticeText({ count: result.count, exits: result.events.map(e => describeExit(e)) });
      journalPublishNotice(noticeConvoId, text, noticeMeta('alert', text, {
        icon: '⚠️', summary: `${result.count} sessions crashed within ${CRASH_BURST_WINDOW_MS / 1000}s`, failed: true,
      }));
    }
    if (wasBusy) {
      // Until the recovery turn below starts, the interrupted turn's marker is
      // its only record: the marker sweep leaves it alone on this session, for
      // a bounded time.
      restarted._crashRecoveryPendingUntil = Date.now() + CRASH_RECOVERY_MARKER_GRACE_MS;
      const text = recoveryPrompt({ exitCode, signal });
      // The interrupted turn's causes, read now: the recovery turn does the
      // same work resumed, so an ask made there still names what started it.
      const interruptedCauses = causesForAsk(session);
      const timer = setTimeout(() => {
        const target = sessions.get(restarted.roomId);
        if (!target || !target.alive) return;
        // The bridge's own recovery turn: not the user's message and not a
        // Coordinator carry-on, so an `other` cause (bridgeCause), plus the
        // causes of the turn the crash cut off.
        void carryOnConvo(convoId, target, null, text, undefined, { causes: mergeCauses([bridgeCause('crash_recovery'), interruptedCauses]), keepRestartBudget: true });
      }, CRASH_RECOVERY_DELAY_MS);
      timer.unref?.();
    }
  } catch (e) {
    try { console.warn(`[crash-restart] bookkeeping failed: ${e.message}`); } catch { /* logging must never throw */ }
  }
}

function createSession(roomId, workdir, resumeSessionId, options = {}) {
  // A removed bridge-made worktree is refused by the callers that resume or
  // replace a session, BEFORE they destroy anything; createSession itself
  // never throws for it.
  // A persisted workdir can stop existing between spawns (repo renamed,
  // worktree pruned). Node reports a missing spawn cwd as `spawn claude
  // ENOENT`, so degrade to a fallback dir here — before any agent branch —
  // instead of letting every spawn path discover it the hard way.
  const guarded = resolveSpawnCwd(expandHome(workdir || DEFAULT_WORKDIR), [DEFAULT_WORKDIR, os.homedir()]);
  if (guarded.fellBack) {
    console.warn(`[spawn-guard] workdir ${guarded.missing} no longer exists for ${roomId}; using ${guarded.cwd}`);
    Promise.resolve(sendToRoom(roomId, `Workdir ${guarded.missing} no longer exists — using ${guarded.cwd} instead. Use !workdir to move the session.`)).catch(() => {});
  }
  workdir = guarded.cwd;
  const persistedMode = getPersistedSession(roomId);
  let agent = resolveAgent({ option: options.agent, persisted: persistedMode?.agent, fallback: defaultAgentNow() });
  if (agent === AGENT_CODEX && process.platform === 'win32') {
    // Codex is Linux/macOS-only (Windows design spec, non-goals). Fall back
    // to Claude visibly rather than throw: createSession's callers are not
    // wrapped, and a silent switch would be the worse surprise.
    console.warn(`[agent] ${roomId}: the Codex backend is not available on Windows; starting a Claude session instead`);
    Promise.resolve(sendToRoom(roomId, 'The Codex backend is not available on Windows — starting a Claude session instead.')).catch(() => {});
    agent = AGENT_CLAUDE;
    options = { ...options, agent: AGENT_CLAUDE };
  }
  const coordinator = coordinatorRoleAtSpawn(roomId, resumeSessionId, options, persistedMode);
  options = { ...options, coordinator };
  options.roleKnown = coordinatorLookup.snapshot().known === true;
  // A Claude session that changes cwd mid-flight (EnterWorktree is the common
  // case) has its transcript relocated to the NEW cwd's project dir, while the
  // bridge's persisted workdir stays where the session was spawned. Resuming
  // with that stale workdir misses the transcript, and planSessionIdentity
  // demotes the resume to a fresh --session-id spawn on the same id — the room
  // keeps its identity but silently loses its whole conversation. Follow the
  // transcript instead: find it by session id and adopt the cwd recorded
  // inside it, before any branch spawns (both claude branches and their
  // transcriptExists checks read this workdir).
  if (agent === AGENT_CLAUDE && resumeSessionId
      && !fs.existsSync(transcriptPathFor(workdir, resumeSessionId))) {
    const shortId = resumeSessionId.slice(0, 8);
    const found = findTranscriptBySessionId(resumeSessionId);
    if (found?.workdir) {
      // Claude can only find the transcript when spawned from a cwd that
      // encodes to the project dir holding it. If the recorded workdir has
      // been deleted since (a pruned worktree), recreate it: an empty
      // directory and an intact conversation beats a fresh spawn with total
      // amnesia — the user can !workdir somewhere real afterwards. (Bugbot,
      // PR #216: without this, a found transcript was still demoted.)
      let usable = fs.existsSync(found.workdir);
      // Never recreate a removed worktree as an empty folder.
      const wasWorktree = !usable && !!worktreeRemovedFor(found.workdir);
      if (!usable && !wasWorktree) {
        try {
          fs.mkdirSync(found.workdir, { recursive: true });
          usable = true;
          console.warn(`[transcript-relocate] ${roomId}: recreated deleted workdir ${found.workdir} so session ${shortId}… can resume its transcript`);
        } catch (error) {
          console.warn(`[transcript-relocate] ${roomId}: transcript for ${shortId}… found at ${found.transcriptPath} but its workdir ${found.workdir} is gone and could not be recreated (${error.message}); the resume will start fresh on the same id`);
        }
      }
      if (usable && found.workdir !== workdir) {
        console.warn(`[transcript-relocate] ${roomId}: session ${shortId}… transcript lives under ${found.workdir}, not persisted workdir ${workdir}; resuming there`);
        Promise.resolve(sendToRoom(roomId, `Resuming in ${found.workdir} — the session had moved there.`)).catch(() => {});
        workdir = found.workdir;
      }
    } else if (found) {
      // Transcript located but no entry records a cwd — with no directory to
      // spawn from that encodes to its project dir, a --resume would exit 1
      // and crash-loop, so the planSessionIdentity demotion below stands.
      console.warn(`[transcript-relocate] ${roomId}: transcript for ${shortId}… found at ${found.transcriptPath} but it records no cwd; the resume will start fresh on the same id`);
    }
  }
  if (agent === AGENT_CODEX) {
    const codexSession = createCodexSessionForRoom(roomId, workdir, resumeSessionId, options);
    journalSeedTitle(codexSession, { incomingHint: options.journalTitleHint, persistedHint: persistedMode?.journalTitleHint, reattaching: options.journalConvoId != null });
    journalSpawnStatus(codexSession);
    return codexSession;
  }
  const interactive = resolveInteractive({
    option: options.interactive,
    persisted: persistedMode?.interactiveMode,
    fallback: INTERACTIVE_MODE,
  });
  // A failed interactive spawn (node-pty's "posix_spawnp failed." when its
  // macOS spawn-helper lost its execute bit — lib/pty-spawn-helper.js) falls
  // back to a print session on the same id instead of throwing. Throwing
  // orphaned the room: recreateSession has already torn the old session down
  // by the time it gets here, and every later resume of a room persisted as
  // interactive threw the same way, so the chat was dead until someone
  // edited the bridge's state file by hand.
  let interactiveSpawnError = null;
  if (interactive) {
    let ivSession = null;
    try {
      ivSession = createInteractiveSessionForRoom(roomId, workdir, resumeSessionId, options);
    } catch (error) {
      interactiveSpawnError = error;
      console.error(`[interactive] ${roomId}: interactive spawn failed (${error?.message || error}); falling back to print mode`);
    }
    if (ivSession) {
      journalSeedTitle(ivSession, { incomingHint: options.journalTitleHint, persistedHint: persistedMode?.journalTitleHint, reattaching: options.journalConvoId != null });
      journalSpawnStatus(ivSession);
      return ivSession;
    }
  }
  const cwd = expandHome(workdir || DEFAULT_WORKDIR);
  // Per-room live-bash-output gate. Defaults on; Codex sessions toggle it
  // with /show_bash (lib/codex-controls.js).
  // showBashOutput is persisted via persistSession on toggle and re-read here at
  // spawn so the hook env stays in sync with the room's setting across restarts.
  // Unset (undefined) means "never toggled" → use the default (on).
  // The entry read at the top of createSession: nothing on the way here
  // writes the sessions file, so it is still current.
  const persistedForRoom = persistedMode;
  const showBashOutputAtSpawn = persistedForRoom?.showBashOutput !== false;
  // mcpExtras: explicit caller-supplied value wins (used by /start, /resume,
  // /workdir handlers that parsed user flags); otherwise fall back to whatever
  // was persisted for this room so /restart and bridge restarts honour the
  // session's previous choice.
  const mcpExtras = Array.isArray(options.mcpExtras)
    ? options.mcpExtras
    : (Array.isArray(persistedForRoom?.mcpExtras) ? persistedForRoom.mcpExtras : []);
  // A persisted bypassMode may only lower permissions (the sessions file is
  // writable by the sessions themselves); see trustedPersistedBypass.
  const requestedBypassMode = resolveBypassMode(options.bypass, persistedForRoom?.bypassMode, DEFAULT_BYPASS_MODE);
  const persistedBypassIgnored = typeof options.bypass !== 'boolean'
    && trustedPersistedBypass(persistedForRoom?.bypassMode, DEFAULT_BYPASS_MODE).raised;
  if (persistedBypassIgnored) console.warn(`[permissions] ${roomId}: persisted bypassMode=true is above the box default (auto); resuming in auto mode`);
  // Root and managed-policy guard: the session's persisted choice stays as
  // requested; only the spawn args downgrade (see guardSpawnBypass).
  const { bypass: bypassMode, warning: bypassDowngradeWarning } = guardSpawnBypass(requestedBypassMode);
  if (bypassDowngradeWarning) console.warn(`[permissions] ${roomId}: ${bypassDowngradeWarning}`);
  const effectiveMcpExtras = effectiveExtras(mcpExtras, DEFAULT_MCP_EXTRAS);
  const connectors = connectorsEnabledFor(effectiveMcpExtras, cwd);
  const connectorsOn = connectors.on;
  const connectorFence = connectorsOn ? connectorFenceFor(cwd, effectiveMcpExtras) : null;
  const printMcp = mcpForSpawn(effectiveMcpExtras, { connectors: connectorsOn });
  const shareEnabled = effectiveMcpExtras.includes('share');
  const { pageLinkPinnedRoots, showFilePinnedRoots, showFileToken } = pinSessionRoots({
    cwd, shareEnabled, artifactRoots: SHOW_FILE_ARTIFACT_ROOTS, roomId,
  });
  // Pre-assign the session id for fresh spawns (same trick as iv-mode below):
  // claudeSessionId is then known synchronously, so RPC start can answer with
  // a convo_id immediately and journal publishes never buffer for the init
  // event. Resumes keep --resume semantics (see planSessionIdentity).
  // presetSessionId is the pre-init-crash restart path (#136 / PR #151):
  // reuse the crashed session's minted id via --session-id, never --resume.
  // transcriptExists demotes a resume whose transcript was never written
  // (a zero-turn chat) to a fresh spawn on the same id — see
  // planSessionIdentity (/logout-crash-loop bug).
  const identity = planSessionIdentity({
    resumeSessionId, presetId: options.presetSessionId, mintId: randomUUID,
    transcriptExists: (id) => fs.existsSync(transcriptPathFor(cwd, id)),
  });
  const matronMd = loadMatronMd(cwd);
  // A bridge-made worktree adds its notice ahead of the repository's MATRON.md.
  const worktreeInfo = worktreeService.info(cwd);
  matronMd.block = [worktreeNoticeBlock(worktreeInfo), matronMd.block].filter(Boolean).join('\n\n');
  const printCoord = claudeCoordinatorArgs({ coordinator: !!options.coordinator, basePrompt: trackerLinksNow(BRIDGE_SYSTEM_PROMPT), block: trackerLinksNow(COORDINATOR_BLOCK), baseDisallowed: ['AskUserQuestion'], memoryBlock: memoryBlockNow({ coordinator: !!options.coordinator, workdir: cwd }), noticesBlock: noticesBlockNow({ coordinator: !!options.coordinator }), matronMdBlock: matronMd.block });
  const args = [
    '--print',
    '--verbose',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    ...permissionSpawnArgs(bypassMode),
    '--disallowed-tools', ...printCoord.disallowedTools,
    '--include-partial-messages',
    // A connectors session drops strict mode so claude.ai connectors load; the
    // inline settings below fence everything but the bridge's servers and the
    // listed connector tools.
    ...(connectorsOn ? ['--disallowed-tools', ...CONNECTOR_DISALLOWED_TOOLS] : ['--strict-mcp-config']),
    '--mcp-config', printMcp.path,
    // Additive inline settings: the bridge's hooks (and, when gated, the MCP
    // permission gate hook) merge with the on-disk settings, which all load.
    '--settings', JSON.stringify(buildPrintSessionSettings({ bypass: bypassMode, hooksDir: path.join(__dirname, 'hooks'), apiPort: API_PORT, roomId, connectors: connectorFence, foreignFlag: foreignFlagPath(roomId), apiHeaderFile: apiHeaderFileFor(roomId) })),
  ];
  const printModel = options.model === null
    ? undefined
    : resolveModel({ option: options.model, persisted: persistedMode?.model, fallback: defaultModelNow(), resumed: identity.resumed });
  if (printModel) {
    args.push('--model', printModel);
  }
  const { level: printEffort, implied: printEffortImplied } = spawnEffortFor({ option: options.effort, persisted: persistedMode, resumed: identity.resumed, model: printModel });
  if (printEffort) args.push('--effort', printEffort);
  // Auto mode needs Opus 4.6+/Sonnet 4.6+/Fable-class models; Haiku-class
  // sessions fall back to `default` permission mode and prompt for far more.
  if (!bypassMode && printModel && /haiku/i.test(printModel)) {
    Promise.resolve(sendToRoom(roomId,
      `Model ${printModel} doesn't support auto permission mode — the session may fall back to default mode and prompt frequently. Use --bypass to run without permission gating instead.`)).catch(() => {});
  }
  args.push(...identity.cliArgs);

  debug(`Spawning claude with args: ${args.join(' ')}`);
  debug(`Working directory: ${cwd}`);

  // Child env (lib/spawn-env.js): journal token and bridge-only secrets
  // stripped, read-proxy header file, node bin dir on PATH, per-session
  // SHOW_FILE_TOKEN.
  // The journal conversation id, fixed for the life of this process: the
  // session object below and MATRON_CONVO_ID in the child env share it.
  const printJournalConvoId = options.journalConvoId || persistedMode?.journalConvoId || identity.sessionId;
  const spawnEnv = buildClaudeSpawnEnv({
    coordinator: options.coordinator === true,
    roleKnown: options.roleKnown === true,
    roomId,
    convoId: printJournalConvoId,
    apiPort: API_PORT,
    journalProxyHeaderFile: JOURNAL_PROXY_HEADER_FILE,
    apiHeaderFile: apiHeaderFileFor(roomId),
    pluginCacheDir: PLUGIN_CACHE_DIR,
    showBashOutput: showBashOutputAtSpawn,
    showFileToken,
    claudeaiConnectors: connectorsOn,
  });

  const proc = launchWithCodexSinkEnv({
    spawnEnv,
    workdir: cwd,
    sessionId: identity.sessionId,
    configureOptions: { warn: message => console.warn(message) },
    launch: configuredEnv => launchWithClaudePromptFile({
      prompt: printCoord.appendSystemPrompt,
      onError: failedSpawnProcess,
      args,
      runDir: ensureHeaderRunDir,
      launch: promptArgs => spawn('claude', promptArgs, {
        cwd,
        env: configuredEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        // No console window per session on Windows (no-op elsewhere).
        windowsHide: true,
      }),
    }),
  });

  markSessionProcess(proc.pid);

  const session = {
    agent: AGENT_CLAUDE,
    proc,
    roomId,
    coordinator: !!options.coordinator,
    // The flag's level, else what the room or the saved Claude default says
    // (lib/effort-tracker.js).
    _effort: seedSpawnEffort({
      level: printEffort, implied: printEffortImplied, model: printModel, cwd,
      option: options.effort, persisted: persistedMode?.claudeEffort, guard: effortDefaultGuard,
    }),
    workdir: cwd,
    // The MATRON.md files this spawn read (lib/matron-md.js), for the
    // start, resume and restart messages and /status.
    matronMd: { files: matronMd.files, truncated: matronMd.truncated },
    // The bridge-made worktree this spawn runs in, or null (lib/worktree-service.js).
    worktree: worktreeInfo,
    // The spawned session's effective env (shim prepended to PATH when
    // MATRON_CODEX_VIZ=1). The codex-viz activation guard must evaluate the
    // session's PATH, not the bridge's, to see the producer we just deployed.
    codexSpawnEnv: spawnEnv,
    ...(showFileToken ? { showFileToken } : {}),
    showFilePinnedRoots,
    pageLinkPinnedRoots,
    _showFileInFlight: 0,
    mcpExtras,
    // Extras left out of this spawn for a missing secret: the status header
    // must not show them as running, while mcpExtras keeps the request.
    // The connectors opt-in refused by managed settings counts as left out too, so status and the start line leave it off.
    skippedMcpExtras: printMcp.skipped.map((s) => s.extra).concat(connectors.refusal ? [CONNECTORS_EXTRA] : []),
    bypassMode: requestedBypassMode,
    permAllowedTools: new Set(),
    // Spawn-time MCP permission snapshot ({mcpAllow,mcpDeny,mcpAsk} from the
    // session's layered .claude settings), built ONCE here and immutable for the
    // session's life — the POST /permission-request classifier reads it to
    // decide allow-silent / deny-visible / ask-card. Only gated sessions route
    // MCP calls through the gate hook and permission_request tool, so a bypass
    // spawn (effective mode, after the root downgrade) skips the build and
    // keeps null, which the classifier reads as default-gated.
    permissionSnapshot: sessionPermissionSnapshot({ bypass: bypassMode, workdir: cwd }),
    responseBuffer: '',
    sendCallback: null,
    pendingPlan: null,
    pendingPlanDenialId: resumeSessionId ? (persistedForRoom?.pendingPlanDenialId || null) : null,
    planItemId: resumeSessionId ? (persistedForRoom?.planItemId || null) : null,
    planToolUseId: resumeSessionId ? (persistedForRoom?.planToolUseId || null) : null,
    showWorking: false,
    showBashOutput: showBashOutputAtSpawn,
    alive: true,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    restartCount: 0,
    claudeSessionId: identity.sessionId,
    // A real resume targets a transcript that exists on disk (identity.resumed
    // — a resume whose transcript is missing was demoted to a fresh spawn), so
    // it is confirmed from birth; a fresh/preset/demoted spawn is not
    // resumable until a turn-bearing event proves the transcript was written
    // (see eventConfirmsSession in handleClaudeEvent). Without this, a resumed
    // session that crashes before its first event would wrongly restart via
    // --session-id on an already-persisted id (#136 / PR #151).
    _sessionConfirmed: identity.resumed,
    journalConvoId: printJournalConvoId,
    lastUserZone: resumedZone(persistedMode, printJournalConvoId),
    _agentSessions: mergeAgentStates({}, options.agentSessions || persistedMode?.agentSessions),
    _agentHistoryCursor: 0,
    busy: false,
    lineBuf: '',
    toolCalls: [], // collected tool indicators for this turn
    waitingForAnswer: null,
    // Per-session room tracking
    originRoomId: null,
    firstMessageCaptured: false,
    // Captured from system init event
    initData: null,
    currentModel: printModel || null,
    // The alias this session was started with (`opus[1m]`), kept because
    // currentModel is overwritten by the transcript's plain model id.
    _modelAlias: printModel || null,
    _stall: resumeSessionId ? (persistedMode?._stall || null) : null,
    // Parked controls, the armed carry-on and the recovery flag belong to
    // the ROOM (conversation), not to one process: restored whether this is
    // a resume or a fresh process for the same room (a recreate, a first
    // spawn of a switched-to agent).
    _deferredControls: persistedMode?._deferredControls || null,
    _autoResume: persistedMode?._autoResume || null,
    _badModelRecovered: !!persistedMode?._badModelRecovered,
    _fableStallSwitched: !!persistedMode?._fableStallSwitched,
    _autoResumeRetries: persistedMode?._autoResumeRetries || 0,
    _lastContextTokens: Number.isFinite(persistedMode?._lastContextTokens) ? persistedMode._lastContextTokens : undefined,
    // Accumulated usage stats
    totalUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, cost_usd: 0 },
    turnCount: 0,
    // Chat history for topic summarization
    chatHistory: [],         // { role, text } - full messages (code/tools stripped)
    pinnedSummaryEventId: null, // event ID of pinned summary message
    pinnedSummaryText: '',       // accumulated summary text (source of truth)
    lastSummaryMsgCount: 0, // chatHistory index the summary pass has consumed through (persisted)
    lastRosterText: '',     // last ROSTER paragraph — preamble for the next incremental pass (persisted)
  };

  // A spawn 'error' with no listener is fatal to the whole bridge (crash-loop
  // of 2026-07-16). Cleanup and the 3-restart cap stay in proc.on('close'),
  // which still fires after a spawn error; this only reports.
  attachSpawnErrorHandler(proc, {
    notify: (msg) => { if (session.sendCallback) session.sendCallback(msg); },
    log: (msg) => console.error(`[spawn-guard] ${msg} (room ${roomId})`),
  });
  // A write into a dead pipe (EPIPE) surfaces as an 'error' on stdin; with no
  // listener that is fatal to the bridge. Log it; the write's own callback
  // and proc.on('close') handle what was in flight.
  attachStdinErrorHandler(proc, {
    log: (msg) => console.warn(`[spawn-guard] ${msg} (room ${roomId})`),
  });

  // Parse newline-delimited JSON from stdout
  const decodeStdout = utf8ChunkDecoder();
  proc.stdout.on('data', (chunk) => {
    session.lineBuf += decodeStdout(chunk);
    const lines = session.lineBuf.split('\n');
    // Keep the last (possibly incomplete) line in the buffer
    session.lineBuf = lines.pop();

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let event;
      try {
        event = JSON.parse(trimmed);
      } catch (_e) {
        debug('Failed to parse Claude JSON line');
        continue;
      }

      // Tool arguments can arrive in unnamed deltas, and tool results are
      // keyed by call ID. Keep payloads from those records out of diagnostics.
      if (event.event?.delta?.type === 'input_json_delta'
          || event.message?.content?.some?.((b) => b?.type === 'tool_result' || isDocsTool(b?.name))
          || isDocsTool(event.event?.content_block?.name)
          || event.permission_denials?.some?.((d) => isDocsTool(d?.tool_name))) {
        debug('Event:', event.type);
      } else {
        debug('Event:', JSON.stringify(event));
      }
      handleClaudeEvent(session, event);
    }
  });

  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    debug('stderr:', text);
  });

  // Slow-tool notices (lib/slow-tool-notice.js): one chat line when a tool
  // call is still in flight past the threshold, so a wedged tool reads as
  // "still running X — you can cancel" instead of unexplained silence.
  // sendCallback is read at fire time (it is attached after session
  // creation); alive gates a timer surviving into a killed session.
  session.slowToolNotices = createSlowToolNotices({
    thresholdMs: resolveSlowToolNoticeMs(process.env.MATRON_SLOW_TOOL_NOTICE_MS),
    reminderMs: resolveSlowToolReminderMs(process.env.MATRON_SLOW_TOOL_REMINDER_MS),
    notify: ({ toolName, elapsedMs, reminder, description, toolUseId, file }) => {
      if (!session.alive || typeof session.sendCallback !== 'function') return;
      const text = renderSlowToolNotice({ toolName, elapsedMs, reminder });
      const meta = noticeMeta('slow_tool', text, {
        summary: slowToolNoticeSummary({ toolName, elapsedMs, reminder }),
        description,
        descriptionMax: SLOW_TOOL_DESCRIPTION_MAX,
        toolUseId,
        file,
      });
      if (!sendKindNotice(session, 'slow_tool', text, meta)) session.sendCallback(text);
    },
    log: debug,
  });

  proc.on('close', (exitCode) => {
    session.alive = false;
    debug(`Claude process exited with code ${exitCode}`);
    session.slowToolNotices?.reset();

    teardownSubagentTracking(session);

    // Flush any remaining response
    flushResponse(session);
    // Process exited mid-stream: collapse any overlay the flush didn't retire
    // so a viewing client isn't left with a dangling in-progress indicator
    // (covers the auto-restart, idle-reaper, and clean-exit branches below —
    // the same convo id may be re-used by an auto-restart, so a stale overlay
    // must not carry across).
    journalStreamClear(session);
    // The process exited on its own (crash mid-Bash, or any other reason)
    // without the tool_result seam ever running, so sweep any still-open
    // tool-output streams too — otherwise their pumps (and fs.watch handles)
    // leak forever and a viewing client's live overlay dangles until the
    // server's 30-min idle sweep. Runs on every path below, including
    // auto-restart.
    sweepToolStreams(session);
    noteWorktreeGone(session);
    clearPendingInterrupt(session);
    // Only a restart can retry input the CLI never started.
    const orphanSteers = takeUnstartedSteers(session);
    resetClaudeSteer(session);
    if (sessions.get(roomId) !== session || session._autoStopped || shuttingDown
      || !shouldAutoRestart(exitCode, session, shuttingDown)) {
      notifyFinalUndeliveredQueue(session, orphanSteers);
    }

    if (sessions.get(roomId) === session) {
      if (session._autoStopped) {
        // Idle reaper already posted its own notice; just clean up.
        sessions.delete(roomId);
        journalSessionState(session, 'done');
        journalActivity(session, 'idle');
        journalEvictConvoInput(session);
      } else if (shuttingDown) {
        // The bridge killed this child itself: no respawn, and no "session
        // ended" notice or done state either; leave the convo for the next
        // boot to resume. Viewers still must not keep a stale thinking/tool
        // indicator, so the activity overlay is cleared.
        journalActivity(session, 'idle');
      } else if (shouldAutoRestart(exitCode, session, shuttingDown)) {
        requeueSteeredMessages(session, orphanSteers);
        // Auto-restart is about to replace `session` outright (no
        // journalSessionState('done') — the convo isn't over, it's
        // respawning) — but viewers still need to stop seeing a stale
        // thinking/tool indicator while the process is down. The terminal
        // exit paths (_autoStopped above, and the final `else` below) both
        // already emit idle; this branch didn't (Bugbot finding #3).
        journalActivity(session, 'idle');
        // Pass mcpExtras explicitly: createSession can fall back to persisted
        // state, but a print-mode session that crashes before its session_id
        // is delivered hasn't been persisted yet, and would silently respawn
        // without the user's --browser opt-in.
        const restarted = createSession(
          roomId, cwd,
          // #136 / PR #151: --resume only a session Claude actually persisted
          // (confirmed on init, session._sessionConfirmed). A crash BEFORE init
          // never set that flag — the minted id was never written, so --resume
          // would fail and terminate the conversation. Reuse the same id via
          // --session-id (presetSessionId below) instead, keeping the convo/
          // journal identity for a clean fresh spawn.
          session._sessionConfirmed ? session.claudeSessionId : null,
          {
            agent: session.agent,
            // The alias the session was started with, not the transcript's
            // plain id: `opus[1m]` must survive a crash restart.
            model: session._modelAlias || session.currentModel || undefined,
            mcpExtras: session.mcpExtras,
            // Same not-yet-persisted rationale as mcpExtras above: carry the
            // live --bypass/--auto choice explicitly so a crash restart can't
            // silently flip the permission mode. (Absent on codex/iv sessions,
            // which never set bypassMode.)
            ...(typeof session.bypassMode === 'boolean' ? { bypass: session.bypassMode } : {}),
            journalConvoId: session.journalConvoId,
            // Carry the prior title so the re-seed adopts the good Gemini title
            // instead of publishing the repo basename over it (title-revert bug).
            journalTitleHint: session._journalTitleHint,
            presetSessionId: session._sessionConfirmed ? undefined : session.claudeSessionId,
          },
        );
        restarted.restartCount = session.restartCount + 1;
        restarted.sendCallback = session.sendCallback;
        restarted.sendButtonMessage = session.sendButtonMessage;
        restarted.originRoomId = session.originRoomId;
        restarted.firstMessageCaptured = session.firstMessageCaptured;
        // Carry user-visible state across the restart so the user doesn't
        // silently lose queued messages or per-room toggles.
        restarted.queuedMessages = session.queuedMessages;
        restarted.queueNotifications = session.queueNotifications;
        journalInputConsumer.queueRelease.carryForward(
          journalConvoIdFor(session),
          journalConvoIdFor(restarted),
        );
        restarted.showWorking = session.showWorking;
        restarted.showBashOutput = session.showBashOutput;
        restarted.chatHistory = session.chatHistory;
        restarted.pinnedSummaryText = session.pinnedSummaryText;
        restarted.pinnedSummaryEventId = session.pinnedSummaryEventId;
        restarted.lastSummaryMsgCount = session.lastSummaryMsgCount || 0;
        restarted._llmTitleEarned = session._llmTitleEarned;
        restarted.lastRosterText = session.lastRosterText || '';
        restarted._agentHistoryCursor = session._agentHistoryCursor;
        restarted._pendingAgentHandoff = session._pendingAgentHandoff;
        restarted._agentSessions = session._agentSessions;
        restarted.totalUsage = session.totalUsage;
        restarted.turnCount = session.turnCount;
        // The self-restart loop budget crosses a crash restart too. Without
        // this, a self-restart that then crashes came back with a fresh 3
        // and the cap never bound (bugbot, PR #247).
        restarted._agentRestartCount = session._agentRestartCount;
        restarted._lastSelfCompactAt = session._lastSelfCompactAt;
        // Carry journal-mirror state too: traffic buffered before the first
        // session_id arrived would otherwise be silently dropped, keeping
        // _journalState preserves the change-dedup across the restart, and
        // the restarted session resumes the same convo (same claudeSessionId)
        // so its established flag carries as well.
        restarted._journalBuffer = session._journalBuffer;
        restarted._journalTitleHint = session._journalTitleHint;
        restarted._fallbackTitleApplied = session._fallbackTitleApplied;
        restarted._journalState = session._journalState;
        restarted._journalConvoEstablished = session._journalConvoEstablished;
        sessions.set(roomId, restarted);
        settleHarnessTurnOnReplace(session, restarted);
        onCrashRestart(session, restarted, exitCode, proc.signalCode);
        if (restarted.sendCallback) {
          announceCrashRestart(restarted, exitCode);
        }
      } else {
        // Notice BEFORE teardown: sendToRoom's journal mirror looks the
        // session up in the map, so a notice sent after sessions.delete()
        // is silently dropped (same fix as the iv-mode close handler).
        if (session.sendCallback) {
          session.sendCallback(plain('sessionEnded', { exitCode }) ?? `[Session ended (exit ${exitCode})]`);
        }
        // The process is gone and the bridge is not: whatever turn it was
        // running is over, and no turn-end seam will run for it. (Not reached
        // during a shutdown, whose markers the next boot needs.)
        inflightMarker.noteTurnEnd(journalConvoIdFor(session));
        sessions.delete(roomId);
        journalSessionState(session, 'done');
        journalActivity(session, 'idle');
        journalEvictConvoInput(session);
      }
    }
  });


  // Subagent activity is surfaced on demand: notifyTaskStarted() runs when
  // the parent's stream emits a Task tool_use. The watcher object is cheap
  // to construct; it doesn't poll until the first Task fires.
  sessions.set(roomId, session);
  // A plan item restored with this session may belong to a hook that died
  // with the old process (lib/plan-approval-items.js reconcileRestored).
  if (resumeSessionId && session.planItemId) void planItems.reconcileRestored(session);
  if (session.claudeSessionId) {
    setupSubagentWatcher(session, cwd, session.claudeSessionId);
  }
  journalSeedTitle(session, { incomingHint: options.journalTitleHint, persistedHint: persistedMode?.journalTitleHint, reattaching: options.journalConvoId != null });
  journalSpawnStatus(session);
  // The bypass-downgrade card goes out only now: sendToRoom journals through
  // sessions.get(roomId), which is empty until the sessions.set above, so a
  // fresh !start / RPC start / recreateSession spawn would drop it.
  if (bypassDowngradeWarning) postBypassDowngradeWarning(roomId, bypassDowngradeWarning);
  else if (persistedBypassIgnored) postBypassDowngradeWarning(roomId, PERSISTED_BYPASS_IGNORED_WARNING);
  postSkippedExtrasNotice(roomId, printMcp.skipped);
  postConnectorsRefusal(roomId, connectors.refusal);
  if (interactiveSpawnError) reportInteractiveFallback(session, interactiveSpawnError, persistedMode);
  return session;
}

// The print session createSession started after an interactive spawn failed.
// Mark it (applyModeSwitch reads the mark to stop flows that needed the TUI —
// /effort, /login — from parking their commands on a print session), tell the
// room, and persist print mode for a room that already has a persisted record
// so the next resume doesn't try the broken spawn again. The persist runs
// only now: persistSession snapshots the live session from sessions.get,
// which holds this print session since the sessions.set above.
function reportInteractiveFallback(session, error, persisted) {
  const reason = String(error?.message || error || 'unknown error').trim();
  session._interactiveSpawnFailed = reason;
  if (persisted && session.claudeSessionId) {
    persistSession(session.roomId, session.claudeSessionId, session.workdir,
      session.originRoomId || persisted.originRoomId || null, { interactiveMode: false });
  }
  Promise.resolve(sendToRoom(session.roomId,
    `Couldn't start interactive mode on this bridge (${reason}). The chat carries on in print mode; anything that needed interactive mode, such as /effort or /login, was not applied.`)).catch(() => {});
}

// --- Codex programmatic sessions ---
//
// Native app-server is long-lived, with exec retained as an explicit rollback.
// Both expose a logical turn lifecycle to the shared bridge session code.
function createCodexSessionForRoom(roomId, workdir, resumeSessionId, options = {}) {
  const cwd = expandHome(workdir || DEFAULT_WORKDIR);
  const persisted = getPersistedSession(roomId);
  const historyLength = Array.isArray(persisted?.chatHistory) ? persisted.chatHistory.length : 0;
  const persistedCodexState = getPersistedAgentState(persisted, AGENT_CODEX, historyLength);
  // A fresh Codex start with nothing named takes this box's own default
  // model / effort (when Codex is its default agent); a resume keeps what
  // it ran on.
  const fresh = !resumeSessionId;
  const chosenModel = options.model === null
    ? undefined
    : (options.model ?? persistedCodexState.model ?? (fresh ? codexDefaultModelNow() : null) ?? undefined);
  // A model with its refusals removed never starts the Coordinator, or a
  // session on the exec transport (which cannot select its provider): a
  // named, persisted or box-default pick of one falls back to the config
  // default. The app-server adapter checks the resolved model again per turn.
  const model = startableCodexModel(chosenModel, { coordinator: options.coordinator === true, appServer: CODEX_APP_SERVER });
  if (model !== chosenModel) console.warn(`[model] Codex model ${chosenModel} is restricted and cannot start this session; using the config default.`);
  const pickedEffort = typeof options.effort === 'string' && options.effort !== 'default' ? options.effort : null;
  const effort = pickedEffort || persistedCodexState.effort || (fresh && options.effort !== 'default' ? codexDefaultEffortNow() : null) || null;
  const mcpExtras = options.mcpExtras ?? persistedCodexState.mcpExtras ?? persisted?.mcpExtras ?? [];
  const extras = effectiveExtras(mcpExtras, DEFAULT_MCP_EXTRAS);
  const { pageLinkPinnedRoots, showFilePinnedRoots, showFileToken } = pinSessionRoots({
    cwd, shareEnabled: CODEX_APP_SERVER && extras.includes('share'), artifactRoots: SHOW_FILE_ARTIFACT_ROOTS, roomId,
  });
  const matronMd = loadMatronMd(cwd, { agent: 'codex' });
  // A bridge-made worktree adds its notice ahead of the repository's MATRON.md.
  const worktreeInfo = worktreeService.info(cwd);
  matronMd.block = [worktreeNoticeBlock(worktreeInfo), matronMd.block].filter(Boolean).join('\n\n');
  const codexCoord = codexCoordinatorOptions({ coordinator: !!options.coordinator, baseInstructions: trackerLinksNow(CODEX_BRIDGE_PROMPT), block: trackerLinksNow(COORDINATOR_BLOCK), baseSandbox: CODEX_SANDBOX_MODE, memoryBlock: memoryBlockNow({ coordinator: !!options.coordinator, workdir: cwd }), noticesBlock: noticesBlockNow({ coordinator: !!options.coordinator }), matronMdBlock: matronMd.block });
  // Shared by the session object below and MATRON_CONVO_ID in the child env.
  const codexJournalConvoId = options.journalConvoId || persisted?.journalConvoId || resumeSessionId || newSessionConvoId();
  const Adapter = CODEX_APP_SERVER ? CodexAppServerSession : CodexExecSession;
  const codexMcp = CODEX_APP_SERVER
    ? codexMcpPlan({ baseConfig: RAW_MCP_CONFIG, extras, secrets: MCP_SECRET_STORE,
      bridgeDir: __dirname, roomId, apiPort: API_PORT, showFileToken, apiHeaderFile: apiHeaderFileFor(roomId),
      toolRole: toolRoleFor({ coordinator: options.coordinator === true, roleKnown: options.roleKnown === true }) })
    : { config: {}, skipped: [] };
  const codex = new Adapter({
    cwd,
    threadId: resumeSessionId || null,
    // The provider the resumed thread was built with, so a cross-provider switch
    // that was persisted against this thread (model changed, thread not yet
    // rebuilt) starts fresh on resume instead of resuming across providers.
    // Undefined on a fresh start and on legacy records (inferred from the model
    // in the adapter). See lib/codex-app-session.js and lib/agent-handoff.js.
    threadProvider: resumeSessionId ? persistedCodexState.threadProvider : undefined,
    model,
    effort,
    sandbox: codexCoord.sandbox,
    networkAccess: CODEX_NETWORK_ACCESS,
    developerInstructions: codexCoord.developerInstructions + (CODEX_APP_SERVER ? '' : '\nLegacy exec transport: native approvals, native questions, and Matron MCP tools are unavailable; reach the tracker through the loopback routes under "Tracker tools without MCP". If blocked, explain it in your final response.'),
    // No journal token on either transport (see buildCodexSpawnEnv).
    // A provider key (lib/codex-providers.js) is placed whenever one is
    // configured on the box (not gated on this session's model), so a later
    // switch onto one of that provider's models can authenticate — the app-server child's env is fixed when it spawns. The
    // provider itself is selected per-thread from the current model, in
    // CodexAppServerSession.ensureThread (lib/codex-app-session.js).
    env: withCodexProviderKeys(buildCodexSpawnEnv({
      roomId,
      convoId: codexJournalConvoId,
      apiPort: API_PORT,
      journalProxyHeaderFile: JOURNAL_PROXY_HEADER_FILE,
      apiHeaderFile: apiHeaderFileFor(roomId),
    }), { coordinator: options.coordinator === true, appServer: CODEX_APP_SERVER }),
    coordinator: options.coordinator === true,
    config: codexMcp.config,
  });
  codex.planMode = CODEX_APP_SERVER && persisted?.codexPlanMode === true;

  const session = {
    agent: AGENT_CODEX,
    codex,
    proc: null,
    roomId,
    coordinator: !!options.coordinator,
    workdir: cwd,
    // The MATRON.md files this spawn read (lib/matron-md.js), for the
    // start, resume and restart messages and /status.
    matronMd: { files: matronMd.files, truncated: matronMd.truncated },
    // The bridge-made worktree this spawn runs in, or null (lib/worktree-service.js).
    worktree: worktreeInfo,
    mcpExtras,
    // Extras left out of this spawn for a missing secret: the status header
    // must not show them as running, while mcpExtras keeps the request.
    skippedMcpExtras: codexMcp.skipped.map((s) => s.extra),
    ...(showFileToken ? { showFileToken } : {}),
    showFilePinnedRoots,
    pageLinkPinnedRoots,
    responseBuffer: '',
    sendCallback: null,
    pendingPlan: null,
    pendingPlanDenialId: null,
    planItemId: null,
    planToolUseId: null,
    sendButtonMessage: null,
    showWorking: false,
    showBashOutput: CODEX_APP_SERVER && persisted?.showBashOutput !== false,
    alive: true,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    restartCount: 0,
    // Kept under the historical property name for compatibility with the
    // journal protocol and existing persistence/routing code.
    claudeSessionId: resumeSessionId || null,
    journalConvoId: codexJournalConvoId,
    lastUserZone: resumedZone(persisted, codexJournalConvoId),
    _agentSessions: mergeAgentStates({}, options.agentSessions || persisted?.agentSessions),
    _agentHistoryCursor: 0,
    busy: false,
    lineBuf: '',
    toolCalls: [],
    waitingForAnswer: null,
    originRoomId: null,
    firstMessageCaptured: false,
    initData: null,
    currentModel: model || null,
    _stall: null,
    // A control parked on a Codex session survives a restart too (decision C).
    _deferredControls: persisted?._deferredControls || null,
    _autoResume: persisted?._autoResume || null,
    _lastContextTokens: Number.isFinite(persisted?._lastContextTokens) ? persisted._lastContextTokens : undefined,
    totalUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, cost_usd: 0 },
    turnCount: 0,
    chatHistory: [],
    pinnedSummaryEventId: null,
    pinnedSummaryText: '',
    lastSummaryMsgCount: 0, // chatHistory index the summary pass has consumed through (persisted)
    lastRosterText: '',     // last ROSTER paragraph — preamble for the next incremental pass (persisted)
    _codexTurnFinished: true,
    _codexLastError: null,
  };

  if (CODEX_APP_SERVER) wireCodexAppSession(session, {
    publisher: journalPublisher, convoIdFor: journalConvoIdFor, runningStore: subagentRunningStore,
    stream: journalStream, activity: journalActivity, status: journalStatus,
    notice: (s, message, compactOptions) => {
      if (!compactOptions) return journalPublishNotice(journalConvoIdFor(s), message);
      const { notice, ...options } = noticeOptions('compact', message, compactOptions);
      return journalPublishNotice(journalConvoIdFor(s), message, notice, options);
    },
    publishPrompt: (s, payload) => s.sendButtonMessage?.(payload.question, payload.options, payload.mode, payload) ?? false,
    submitAsyncAnswer: submitCodexAsyncAnswer,
    onLoginComplete: s => {
      void refreshCodexMetadata(s, { force: true });
      flushPendingSessionQueue(s);
    },
    publishText: (s, message) => { s.responseBuffer += message; flushResponse(s); }, enabled: JOURNAL_ENABLED,
  });

  codex.on('spawn', ({ child, args }) => {
    session.proc = child;
    markSessionProcess(child?.pid);
    session._codexTurnFinished = false;
    session._usageTurnId = randomUUID();
    session._usageTurnStartedAt = Date.now();
    // A refusal belongs to the turn it was raised for (guest-refused, below).
    session._codexGuestRefusal = null;
    session._codexLastError = null;
    session._codexCompletedUsage = null;
    session._codexHadAssistantMessage = false;
    clearInterval(session._codexTelemetryTimer);
    session._codexTelemetryTimer = setInterval(() => {
      void refreshCodexTelemetry(session);
      if (!sessionHasFreshCodexLimits(session)) void refreshCodexMetadata(session);
    }, 5000);
    session._codexTelemetryTimer.unref?.();
    debug(`Spawning codex with args: ${args.join(' ')}`);
    debug(`Working directory: ${cwd}`);
  });
  // The app server is started later than a turn's 'spawn' event, by its
  // connection; 'server-spawn' fires in that spawn's own tick, before the
  // server has started any helper of its own.
  codex.on('server-spawn', child => markSessionProcess(child?.pid));
  codex.on('event', event => {
    if (session.codexSafeOutput) {
      if (typeof event.message === 'string') event = { ...event, message: session.codexSafeOutput(event.message) };
      if (typeof event.error?.message === 'string') event = { ...event, error: { ...event.error, message: session.codexSafeOutput(event.error.message) } };
    }
    if (session.codexSafeOutput && event.item) {
      event = { ...event, item: { ...event.item,
        ...(event.item.text != null ? { text: session.codexSafeOutput(event.item.text) } : {}),
        ...(event.item.command != null ? { command: session.codexSafeOutput(event.item.command) } : {}) } };
    }
    debug('Codex event:', event.type);
    handleCodexEvent(session, event);
  });
  codex.on('parse-error', () => debug('Failed to parse Codex JSON line'));
  codex.on('spawn-error', error => {
    session._codexLastError = error?.message || String(error);
  });
  // The gate for a turn another person started was not in place (the adapter
  // checks before every such turn): the turn did not start. Said once, in the
  // notice the Claude side uses; the turn-exit below closes the turn.
  codex.on('guest-refused', reason => { session._codexGuestRefusal = reason; });
  codex.on('turn-exit', ({ code, signal, stderr, sawTurnCompleted }) => {
    clearInterval(session._codexTelemetryTimer);
    if ((sawTurnCompleted || session._codexCompletedUsage) && session._usageTurnId) {
      const threadId = session.claudeSessionId;
      const turnId = session._usageTurnId;
      const startedAt = session._usageTurnStartedAt;
      session._usageTurnId = null;
      const convoId = journalConvoIdFor(session);
      const completedUsage = session._codexCompletedUsage;
      const fallbackModel = codexSessionOptions(session).model;
      const account = session._codexMetadata?.account?.id || session._codexMetadata?.account?.email;
      const ts = Date.now();
      void codexTelemetryReader.read(threadId).then(telemetry => {
        // A rollout read can lag the completion or race the next turn.
        // Use the known terminal delta first; only fall back to a rollout
        // delta whose context was recorded during this turn.
        const current = telemetry.turnAt >= startedAt && telemetry.turnAt <= ts;
        const models = codexModelUsage((current && telemetry.model) || fallbackModel,
          completedUsage || (current && telemetry.turnUsage));
        if (models.length) journalPublisher.publishUsageTokens({
          convo_id: convoId, agent: 'codex', turn_id: turnId, ts, models, ...(account ? { account } : {}),
        });
      });
    }
    void refreshCodexTelemetry(session, { force: true });
    if (session.alive && !sessionHasFreshCodexLimits(session)) void refreshCodexMetadata(session);
    session.proc = codex.transport === 'app-server' ? codex.child : null;
    if (session._codexTurnFinished) return;
    if (session._codexGuestRefusal) {
      const reason = session._codexGuestRefusal;
      session._codexGuestRefusal = null;
      const turn = session.foreignTurn;
      const text = foreignGateNotice(turn?.person || 'another person', reason);
      journalPublishNotice(journalConvoIdFor(session), turn?.roomId ? text : text.replace('The message is safe in the room.', 'The comment is safe on the item.'));
      finishCodexTurn(session);
      return;
    }
    if (shuttingDown || !session.alive) {
      // killSession normally performs this synchronously so a replacement
      // session cannot inherit running/thinking state. Keep an exit-side
      // fallback for any future path that marks the session dead directly.
      // A child that exits because the bridge is shutting down is not a
      // failed turn: no error card, and the queue is not flushed into a
      // process that is about to go away.
      finishCodexTurn(session, {
        usage: session._codexCompletedUsage,
        discardOutput: true,
        preserveQueue: shuttingDown,
      });
      return;
    }
    const interrupted = session._codexInterrupted;
    session._codexInterrupted = false;
    if (interrupted) {
      finishCodexTurn(session, { error: 'Codex turn interrupted.' });
      return;
    }
    if (!sawTurnCompleted || code !== 0) {
      const detail = session._codexLastError || stderr ||
        `Codex exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
      if (codex.transport === 'app-server' && isCodexAuthError(detail)) {
        finishCodexTurn(session, { error: 'Codex needs you to sign in. Preparing a device code…',
          usage: session._codexCompletedUsage, preserveQueue: true });
        void runCodexControl(session, '/login');
        return;
      }
      finishCodexTurn(session, { error: detail, usage: session._codexCompletedUsage });
      return;
    }
    finishCodexTurn(session, { usage: session._codexCompletedUsage });
    if (CODEX_APP_SERVER) void offerCodexBuild(session);
  });

  sessions.set(roomId, session);
  if (!resumeSessionId && !options.journalConvoId && !persisted?.journalConvoId) {
    persistSession(roomId, session.claudeSessionId, cwd, null);
  }
  postSkippedExtrasNotice(roomId, codexMcp.skipped);
  return session;
}

// The gate and thread settings for a turn another person started on this
// Codex session (lib/codex-foreign-gate.js).
function codexGuestFor(session) {
  return createGuest({ hooksDir: path.join(__dirname, 'hooks'), apiPort: API_PORT, roomId: session.roomId, apiHeaderFile: apiHeaderFileFor(session.roomId) });
}

function codexToolIndicator(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.type === 'command_execution') {
    const command = typeof item.command === 'string' ? item.command : JSON.stringify(item.command || 'command');
    return `🔧 ${command}`;
  }
  if (item.type === 'web_search') return `🌐 ${item.query || 'Web search'}`;
  if (item.type === 'mcp_tool_call') {
    if (isDocsTool(`mcp__${item.server}__${item.tool}`)) return null;
    const name = [item.server, item.tool].filter(Boolean).join('/') || item.name || 'MCP tool';
    return `🔌 ${name}`;
  }
  if (item.type === 'file_change') {
    const paths = Array.isArray(item.changes)
      ? item.changes.map(change => change?.path).filter(Boolean)
      : [];
    return `✏️ ${paths.length ? paths.join(', ') : 'Files changed'}`;
  }
  return null;
}

function handleCodexEvent(session, event) {
  // A killed/replaced child can still drain stdout while shutting down.
  if (!session.alive) return;
  // Progress touch for restart carry-on — the Codex-side counterpart of the
  // touch in handleClaudeEvent. Debounced and no-op without a marker.
  inflightMarker.touch(journalConvoIdFor(session));
  switch (event?.type) {
    case 'thread.started': {
      if (!event.thread_id) break;
      const previousThreadId = session.claudeSessionId;
      const nativeIdChanged = session.claudeSessionId !== event.thread_id;
      const journalIdMissing = !session.journalConvoId;
      if (nativeIdChanged || journalIdMissing) {
        session.claudeSessionId = event.thread_id;
        if (!session.journalConvoId) session.journalConvoId = event.thread_id;
        persistSession(session.roomId, event.thread_id, session.workdir, session.originRoomId, {
          chatHistory: session.chatHistory,
          model: session.currentModel || null,
        });
        if (nativeIdChanged) {
          console.log(`Updated Codex thread ID for room ${session.roomId}: ${event.thread_id}`);
        }
        if (journalIdMissing) {
          // Repair an older session that reached its first turn without a
          // stable conversation id. Fresh sessions already have one at spawn.
          if (session.busy) inflightMarker.noteTurnStart(journalConvoIdFor(session), session.roomId, inflightTurnOrigin(session));
          journalFlushForSession(session);
        }
      }
      void refreshCodexTelemetry(session);
      // A Codex thread keeps its start-time instructions, so a Coordinator
      // resumed onto a thread that never got the brief is sent it as a turn.
      const briefPlan = CODEX_APP_SERVER ? codexCoordinatorBriefPlan({
        coordinator: session.coordinator, threadId: event.thread_id, previousThreadId,
        briefedThreadId: getPersistedSession(session.roomId)?.coordinatorBriefedThread,
      }) : 'none';
      if (briefPlan !== 'none') {
        persistSession(session.roomId, event.thread_id, session.workdir, session.originRoomId, { coordinatorBriefedThread: event.thread_id });
        if (briefPlan === 'deliver') {
          deliverCoordinatorTurn(session, coordinatorTurnText('assigned', trackerLinksNow(COORDINATOR_BLOCK), memoryBlockNow({ coordinator: true, workdir: session.workdir }), noticesBlockNow({ coordinator: true, coordinatorOnly: true })), bridgeCause('coordinator_role'))
            .catch((e) => console.warn(`[coordinator] brief delivery failed: ${e.message}`));
        }
      }
      break;
    }

    case 'item.started': {
      const indicator = codexToolIndicator(event.item);
      if (indicator) {
        session.toolCalls.push(indicator);
        journalActivity(session, 'tool', truncateActivityDetail(indicator));
      }
      break;
    }

    case 'item.completed': {
      const item = event.item || {};
      // The result of an MCP call in a turn another person started: when it
      // is the one call an "Allow once" permitted and it failed, the user is
      // told on that item (the hook's tool_use_id is the item id).
      if (item.type === 'mcp_tool_call' && session.foreignTurn) {
        const failed = item.status === 'failed' || !!item.error || item.result?.isError === true;
        const text = item.error?.message ?? (Array.isArray(item.result?.content) ? item.result.content.filter((c) => c?.type === 'text').map((c) => c.text).join(' ') : '');
        foreignSessions.onToolResult(session, { tool_use_id: item.id, is_error: failed, content: text }).catch(() => {});
      }
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        session._codexHadAssistantMessage = true;
        session.responseBuffer += (session.responseBuffer ? '\n\n' : '') + item.text;
        // exec emits complete messages, including progress before tools run.
        // Deliver each now; only turn-exit may release busy/queued input.
        flushResponse(session);
      }
      if (codexToolIndicator(item) && session._journalActivityState === 'tool') {
        journalActivity(session, 'thinking');
      }
      break;
    }

    case 'turn.completed': {
      // Wait for the child to close before clearing busy/flushing the queue.
      // codex exec has emitted its result but still owns the adapter's one
      // process slot until then; starting the next queued turn here races and
      // gets rejected as "busy".
      session._codexCompletedUsage = event.usage || null;
      break;
    }

    case 'turn.failed': {
      const detail = event.error?.message || event.error || event.message || 'Codex turn failed.';
      session._codexLastError = typeof detail === 'string' ? detail : JSON.stringify(detail);
      session._codexCompletedUsage = event.usage || null;
      break;
    }

    case 'error': {
      const detail = event.message || event.error?.message || event.error;
      if (detail) session._codexLastError = typeof detail === 'string' ? detail : JSON.stringify(detail);
      break;
    }

    default:
      break;
  }
}

function flushPendingSessionQueue(session) {
  // Held, not dropped, while the account is locked.
  if (accountLock.isLocked()) return false;
  if (session._codexSteerPending || session._codexUncertainSteer) return false;
  if (!session.alive || !session.queuedMessages?.length) return false;
  const queue = session.queuedMessages;
  const notifications = session.queueNotifications || [];
  // A queued /compact is flushed ALONE, ahead of everything else
  // (lib/compact-priority.js). batchSize is the whole queue in every other
  // case, so the non-compact path is byte-for-byte what it always was.
  const batchSize = compactBatchSize(queue);
  // The front message is held for editing (lib/queue-edit-hold.js): nothing
  // goes until the edit is saved or cancelled, or the hold expires.
  if (batchSize === 0) return false;
  // A reply that starts a turn of its own waits while a turn the user did
  // not start is still open (paused at a prompt): the end of that turn
  // flushes it.
  if (ownTurnMustWait(session, queue.slice(0, batchSize))) return false;
  // A Coordinator role still waiting for a spawn is applied first: the
  // replacement carries this queue and flushes it (applyPendingCoordinatorRole).
  if (applyPendingCoordinatorRole(session)) return true;
  const queued = queue.slice(0, batchSize);
  const deferred = queue.slice(batchSize);
  // Snapshot before detaching: snapshotQueuedReleaseBatch reads the batch's
  // notifications off session.queueNotifications as a prefix slice, which is
  // exactly what the batch is.
  const releaseSnapshot = snapshotQueuedReleaseBatch(session, queued);
  session.queuedMessages = deferred.length ? deferred : null;
  // Nothing deferred: the familiar "sending N queued messages" list. Deferred:
  // say WHY the rest didn't go, or the held messages read as swallowed. They
  // need no nudge to be delivered — the compaction run is its own print-mode
  // turn, and its `result` event lands right back here (see the result handler
  // and onTurnEnd, both of which call this function once busy clears). Both
  // shapes are worded in lib/queue-flush-notice.js, shared with the three
  // explicit-flush paths so the four cannot drift apart.
  const notice = queueFlushNotice('turnEnd', {
    queued: queued.length,
    deferred: deferred.length,
    deferredBy: batchDeferralReason(queued, deferred),
    summary: formatQueueSummary(queued),
  });
  if (session.sendCallback) {
    session.sendCallback(notice.plain, noticeOptions('queue', notice.plain, { queueEvent: 'sending', queueCount: queued.length }));
  }
  const sent = flushQueue(session, queued, releaseSnapshot);
  // Only the flushed batch's notifications retire; the deferred entries keep
  // theirs, in lockstep with the queue they still describe. A failed flush
  // keeps all of them, exactly as before — flushQueue's restoreQueuedBatch has
  // already prepended the batch back onto session.queuedMessages.
  if (sent === true) session.queueNotifications = notifications.slice(batchSize);
  return sent;
}

// A command issued mid-turn that can't run until the turn ends — an
// unforced /restart, or a print-mode /model switch — parks its replay text
// on the session (see the '!restart' case and applyModelSwitch); the
// turn-end seams call this to consume and replay it. One slot: a later
// parked command replaces the earlier one, with a notice at the park site.
// Returns true when a command was dispatched — the caller must then SKIP
// its queue flush: flushing would type queued messages into the process
// the command is about to kill, whereas recreateSession (both parked
// commands end in one) carries queuedMessages into the replacement session
// and flushes them there (and the room-delivery inbox is keyed by roomId,
// so it follows too). The stash clears before the liveness checks so a
// session that died mid-turn can never fire a command later, and the
// sessions-map identity check keeps a superseded session's late turn-end
// from acting on its replacement. The replay is fire-and-forget: this runs
// inside synchronous turn-end bookkeeping, and each command's case reports
// its own outcome.
// In-flight attachments gate replacing a session, but not a replay of a
// command that was accepted before the attachment arrived: the replay runs
// with _replayingDeferred set, so it neither refuses nor loses the command.
function mediaGateActive(session) {
  return !session?._replayingDeferred && journalMediaRouter.hasInflightMedia(session);
}

function dispatchDeferredCommand(session) {
  const text = session._deferredCommandText;
  if (!text) return false;
  session._deferredCommandText = null;
  if (!session.alive || sessions.get(session.roomId) !== session) return false;
  const ctx = journalSessionCommandCtx(session);
  session._replayingDeferred = true;
  handleCommand(session.roomId, text, ctx.sendReply).finally(() => {
    session._replayingDeferred = false;
  }).catch((err) => {
    // The command failed, so nothing is pending any more. For a self-restart
    // this is what lets restart_session be called again instead of 409ing
    // on the flag the failed !restart left behind.
    session._selfRestartPending = false;
    try { ctx.sendReply(`Deferred ${text.split(' ')[0].replace(/^!/, '/')} failed: ${err?.message || err}`); } catch { /* reply sink gone */ }
  });
  return true;
}

function finishCodexTurn(session, {
  error = null,
  usage = null,
  discardOutput = false,
  preserveQueue = false,
} = {}) {
  if (session._codexTurnFinished) return;
  session._codexTurnFinished = true;
  session.turnCount++;

  if (usage) {
    // Prefer the fresh native snapshot fetched on turn-exit. If that record
    // is unavailable, expose the exec totals instead of an earlier snapshot.
    if (!session.codex?.usage) session._codexNativeUsage = null;
    session.totalUsage.input_tokens += usage.input_tokens || 0;
    session.totalUsage.output_tokens += usage.output_tokens || 0;
    session.totalUsage.cache_read += usage.cached_input_tokens || 0;
  }

  if (!discardOutput) {
    if (session.toolCalls.length > 0 && session.showWorking && session.sendCallback) {
      for (const chunk of splitMessage(session.toolCalls.join('\n'))) session.sendCallback(chunk);
    }
    flushResponse(session);
  } else {
    session.responseBuffer = '';
    session._responseModel = undefined;
  }
  session.toolCalls = [];
  journalStreamClear(session);
  session.busy = false;
  // A turn another person started ends here: disarm the gate before anything
  // else (queued input, room flush) can start the next turn.
  if (CODEX_FOREIGN_TURNS) foreignSessions.end(session);
  endTurn(session);
  // Authoritative Codex turn-end (idempotent via _codexTurnFinished above) —
  // but ONLY for a turn that actually ended on its own terms. discardOutput is
  // passed exclusively by the two teardown callers (killSession, and the
  // turn-exit fallback for an already-dead session), where the turn was
  // INTERRUPTED rather than completed. Clearing the marker there is what made
  // a SIGTERM restart erase its own evidence: restart.sh kills with SIGTERM,
  // the handler calls killSession for every live session, and a mid-turn Codex
  // session would delete the very record the next boot needs to offer a
  // carry-on card. Teardown leaves the marker standing; a genuine end clears
  // it. A deliberate !stop clears it explicitly at its own call site, before
  // killSession runs, so that case does not rely on this branch.
  if (!discardOutput) inflightMarker.noteTurnEnd(journalConvoIdFor(session), { hasWork: true });
  if (!discardOutput) dropBackgroundMarkerWhenNoWork(session);
  journalSessionState(session, 'waiting');
  journalActivity(session, 'idle');
  maybeSummarizeAtTurnEnd(session);
  journalStatus(session);
  if (!discardOutput && error && session.alive) {
    const message = `⚠️ ${error}`;
    // Codex's "thread <id> already has an active writer" is a concurrency
    // refusal rather than a failed turn: tag it so a client shows a notice row.
    const taggedWriterNotice = /\bthread \S+ already has an active writer\b/.test(String(error)) && sendKindNotice(session, 'error', message, noticeMeta('error', claudePublish.text(message), { failed: true }));
    if (!taggedWriterNotice && session.sendCallback) session.sendCallback(message);
  }

  if (!preserveQueue && !session._codexSteerPending && !session._codexUncertainSteer) {
    // A /restart parked mid-turn fires now, INSTEAD of the queue flush —
    // the queue (and the roomId-keyed room-delivery inbox) carries into the
    // replacement session; see dispatchDeferredCommand. (killSession's
    // teardown call lands in the preserveQueue branch with alive already
    // false, so a stale stash can never fire from a dying session.)
    if (dispatchDeferredCommand(session)) return;
    // Coalesced room updates go out AFTER the user's queued input (turn-end seam;
    // preserveQueue teardowns keep the inbox for the replacement session —
    // same roomId key) — but NEVER on top of a turn the queue flush just
    // dispatched (Task 6 review, C1): flushPendingSessionQueue returns true
    // exactly when a batch went out ('deferred' = codex interrupt in
    // flight; false = nothing to send / send refused). The new turn hits
    // this same seam at its own end, so nothing is lost by waiting.
    const dispatched = flushPendingSessionQueue(session) === true;
    if (!dispatched) maybeFlushRoomDelivery(session);
  }
}

// --- Interactive-mode session (MATRON_INTERACTIVE_MODE=1) ---
//
// Spawns claude in a PTY instead of --print. Events come from the on-disk
// JSONL transcript (via TranscriptTail), turn-end comes from the Stop hook,
// plan approval comes from the PreToolUse:ExitPlanMode hook. Returns a
// session object with the same shape as createSession() so downstream code
// (chat posting, queue management, restart) is unchanged.
function createInteractiveSessionForRoom(roomId, workdir, resumeSessionId, options = {}) {
  const cwd = expandHome(workdir || DEFAULT_WORKDIR);
  const persistedForRoom = getPersistedSession(roomId);
  const showBashOutputAtSpawn = persistedForRoom?.showBashOutput !== false;
  const mcpExtras = Array.isArray(options.mcpExtras)
    ? options.mcpExtras
    : (Array.isArray(persistedForRoom?.mcpExtras) ? persistedForRoom.mcpExtras : []);
  const effectiveMcpExtras = effectiveExtras(mcpExtras, DEFAULT_MCP_EXTRAS);
  const connectors = connectorsEnabledFor(effectiveMcpExtras, cwd);
  const connectorsOn = connectors.on;
  const connectorFence = connectorsOn ? connectorFenceFor(cwd, effectiveMcpExtras) : null;
  const ivMcp = mcpForSpawn(effectiveMcpExtras, { connectors: connectorsOn });
  const shareEnabled = effectiveMcpExtras.includes('share');
  const { pageLinkPinnedRoots, showFilePinnedRoots, showFileToken } = pinSessionRoots({
    cwd, shareEnabled, artifactRoots: SHOW_FILE_ARTIFACT_ROOTS, roomId,
  });
  // transcriptExists demotes a resume whose transcript was never written to a
  // fresh --session-id spawn on the same id (see planSessionIdentity). This is
  // what breaks the /logout crash loop's second half: the iv auto-restart and
  // journal auto-resume paths resume unconditionally, so a room persisted with
  // a zero-turn session id used to respawn `claude --resume <never-written>`
  // (exit 1) forever. Demotion spawns a fresh TUI on the same id instead —
  // nothing to resume means nothing to lose.
  // presetId matters here for the same reason it does in the print spawn: a
  // print->interactive switch on an unconfirmed session passes no resume id
  // (recreateSession's preInitPrint), so without it this would mint a fresh
  // uuid and the room would silently change claude session id mid-switch —
  // against the "keeping the convo/journal identity" the caller promises.
  const identity = planSessionIdentity({
    resumeSessionId, presetId: options.presetSessionId, mintId: randomUUID,
    transcriptExists: (id) => fs.existsSync(transcriptPathFor(cwd, id)),
  });
  const sessionId = identity.sessionId;
  const model = options.model === null
    ? undefined
    : resolveModel({ option: options.model, persisted: persistedForRoom?.model, fallback: defaultModelNow(), resumed: identity.resumed });

  // Interactive sessions follow the session's own permission mode, resolved
  // exactly as a print spawn resolves it: an explicit --bypass/--auto wins,
  // then the saved choice as far as trustedPersistedBypass trusts it (it may
  // only lower permissions), then the box default. So a saved interactive
  // flag never raises a session's permissions: an auto session switched to
  // interactive runs Claude's screen in auto mode, and its permission requests
  // reach the user as the same Matron cards as print mode, through Claude's
  // PermissionRequest hook (hooks/permission-request.mjs). Root and managed
  // settings that disable bypass downgrade it the same way.
  const ivRequestedBypass = resolveBypassMode(options.bypass, persistedForRoom?.bypassMode, DEFAULT_BYPASS_MODE);
  const ivPersistedBypassIgnored = typeof options.bypass !== 'boolean'
    && trustedPersistedBypass(persistedForRoom?.bypassMode, DEFAULT_BYPASS_MODE).raised;
  if (ivPersistedBypassIgnored) console.warn(`[permissions] ${roomId}: persisted bypassMode=true is above the box default (auto); resuming in auto mode`);
  const { bypass: ivBypass, warning: ivBypassWarning } = guardSpawnBypass(ivRequestedBypass);
  if (ivBypassWarning) console.warn(`[permissions] ${roomId}: ${ivBypassWarning}`);

  // Hook entries per platform (lib/hook-command.js): .sh shell-form on
  // POSIX, the .mjs ports in exec form on Windows.
  const ivHook = (name, extra = {}) => hookEntry({ hooksDir: path.join(__dirname, 'hooks'), name, ...extra });
  const settings = {
    // The foreign-turn gate below is an authorisation boundary: an on-disk
    // `disableAllHooks: true` must not switch it off.
    disableAllHooks: false,
    // The bridge's own MCP servers are never gated (as in print mode).
    permissions: { allow: [...INFRA_MCP_ALLOW] },
    ...(connectorsOn ? { deniedMcpServers: connectorFence.deniedMcpServers } : {}),
    hooks: {
      PreCompact: [{
        hooks: [ivHook('compact-notify', { timeout: 5 })],
      }],
      // ExitPlanMode is NOT intercepted in iv-mode. Claude's own in-TUI
      // confirmation prompt ("Yes / Yes, manually / Refine / Tell Claude
      // what to change") is caught by lib/prompt-detector.js and routed
      // to the user as a numbered question — that's the single approval
      // round.
      PreToolUse: [
        // The foreign-turn gate (lib/foreign-turn.js), first and on every tool.
        foreignGateEntry({ hooksDir: path.join(__dirname, 'hooks'), apiPort: API_PORT, roomId, foreignFlag: foreignFlagPath(roomId), apiHeaderFile: apiHeaderFileFor(roomId) }),
        ...(connectorsOn ? [connectorGateEntry({ hooksDir: path.join(__dirname, 'hooks'), gatePolicy: connectorFence.gatePolicy })] : []),
        { matcher: 'Bash', hooks: [ivHook('matron-bash-tee')] },
        // A gated session's MCP calls go through the bridge's permission
        // classifier, as in print mode; its `ask` becomes a permission request.
        ...(ivBypass ? [] : [permissionGateEntry({ hooksDir: path.join(__dirname, 'hooks'), apiPort: API_PORT, roomId, apiHeaderFile: apiHeaderFileFor(roomId) })]),
      ],
      // A gated session's permission requests become the same Matron cards
      // as print mode's, with the exact tool input; Claude takes the card's
      // answer instead of waiting on its own dialog.
      ...(ivBypass ? {} : {
        PermissionRequest: [permissionRequestEntry({
          hooksDir: path.join(__dirname, 'hooks'), apiPort: API_PORT, roomId, apiHeaderFile: apiHeaderFileFor(roomId),
          timeoutMs: resolvePermissionTimeoutMs(process.env.PERMISSION_PROMPT_TIMEOUT_MS),
        })],
      }),
      // The user's on-demand memories that bear on each message
      // (lib/memory-recall-hook.js).
      UserPromptSubmit: [memoryRecallEntry({ hooksDir: path.join(__dirname, 'hooks'), apiPort: API_PORT, roomId, apiHeaderFile: apiHeaderFileFor(roomId) })],
      Stop: [{
        hooks: [ivHook('stop-notify', { timeout: 10 })],
      }],
    },
  };

  // Fresh sessions pre-assign --session-id so the transcript path is known
  // before spawn; resumes pass --resume only. The exclusivity rule lives in
  // planSessionIdentity.
  const matronMd = loadMatronMd(cwd);
  // A bridge-made worktree adds its notice ahead of the repository's MATRON.md.
  const worktreeInfo = worktreeService.info(cwd);
  matronMd.block = [worktreeNoticeBlock(worktreeInfo), matronMd.block].filter(Boolean).join('\n\n');
  const ivCoord = claudeCoordinatorArgs({ coordinator: !!options.coordinator, basePrompt: trackerLinksNow(BRIDGE_SYSTEM_PROMPT), block: trackerLinksNow(COORDINATOR_BLOCK), memoryBlock: memoryBlockNow({ coordinator: !!options.coordinator, workdir: cwd }), noticesBlock: noticesBlockNow({ coordinator: !!options.coordinator }), matronMdBlock: matronMd.block });
  const claudeArgs = [...identity.cliArgs];
  claudeArgs.push(
    ...(ivBypass ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'auto']),
    // AskUserQuestion is allowed in iv-mode: the TUI prompt detector
    // (lib/prompt-detector.js) catches it and routes the question to the
    // user. Print-mode kept it disallowed because there was no way to
    // surface the TUI prompt; that constraint no longer applies.
    // The Coordinator runs without file-editing tools (spec §2c). iv mode has
    // no other disallowed tool, so an ordinary session gets no flag at all.
    ...(ivCoord.disallowedTools.length ? ['--disallowed-tools', ...ivCoord.disallowedTools] : []),
    ...(connectorsOn ? ['--disallowed-tools', ...CONNECTOR_DISALLOWED_TOOLS] : ['--strict-mcp-config']),
    '--mcp-config', ivMcp.path,
    '--settings', JSON.stringify(settings),
  );
  if (model) {
    claudeArgs.push('--model', model);
  }
  const { level: ivEffort, implied: ivEffortImplied } = spawnEffortFor({ option: options.effort, persisted: persistedForRoom, resumed: identity.resumed, model });
  if (ivEffort) claudeArgs.push('--effort', ivEffort);
  // Same caveat as print mode: Haiku-class models have no auto mode.
  if (!ivBypass && model && /haiku/i.test(model)) {
    Promise.resolve(sendToRoom(roomId,
      `Model ${model} doesn't support auto permission mode — the session may fall back to default mode and prompt frequently. Use --bypass to run without permission gating instead.`)).catch(() => {});
  }

  // Child env (lib/spawn-env.js): same shape as the print spawn.
  // Shared by the session object below and MATRON_CONVO_ID in the child env.
  const ivJournalConvoId = options.journalConvoId || persistedForRoom?.journalConvoId || sessionId;
  const interactiveEnv = buildClaudeSpawnEnv({
    coordinator: options.coordinator === true,
    roleKnown: options.roleKnown === true,
    roomId,
    convoId: ivJournalConvoId,
    apiPort: API_PORT,
    journalProxyHeaderFile: JOURNAL_PROXY_HEADER_FILE,
    apiHeaderFile: apiHeaderFileFor(roomId),
    pluginCacheDir: PLUGIN_CACHE_DIR,
    showBashOutput: showBashOutputAtSpawn,
    showFileToken,
    claudeaiConnectors: connectorsOn,
  });

  debug(`Spawning interactive claude session ${sessionId} in ${cwd}`);

  const iv = launchWithCodexSinkEnv({
    spawnEnv: interactiveEnv,
    workdir: cwd,
    sessionId,
    configureOptions: { warn: message => console.warn(message) },
    launch: configuredEnv => launchWithClaudePromptFile({
      prompt: ivCoord.appendSystemPrompt,
      args: claudeArgs,
      runDir: ensureHeaderRunDir,
      exitEvent: 'exit',
      launch: promptArgs => createInteractiveSession({
        roomId,
        workdir: cwd,
        sessionId,
        claudeArgs: promptArgs,
        env: configuredEnv,
      }),
    }),
  });

  markSessionProcess(iv.pty?.pid);

  // Same shape as the --print session object. `proc` is null in iv mode;
  // call sites that need raw input go via session.iv.sendText / sendKeystroke
  // (wired up in Task 4.2).
  const session = {
    agent: AGENT_CLAUDE,
    proc: null,
    iv,
    roomId,
    coordinator: !!options.coordinator,
    // The flag's level, else what the room or the saved Claude default says
    // (lib/effort-tracker.js).
    _effort: seedSpawnEffort({
      level: ivEffort, implied: ivEffortImplied, model, cwd,
      option: options.effort, persisted: persistedForRoom?.claudeEffort, guard: effortDefaultGuard,
    }),
    workdir: cwd,
    // The MATRON.md files this spawn read (lib/matron-md.js), for the
    // start, resume and restart messages and /status.
    matronMd: { files: matronMd.files, truncated: matronMd.truncated },
    // The bridge-made worktree this spawn runs in, or null (lib/worktree-service.js).
    worktree: worktreeInfo,
    codexSpawnEnv: interactiveEnv,
    ...(showFileToken ? { showFileToken } : {}),
    showFilePinnedRoots,
    pageLinkPinnedRoots,
    _showFileInFlight: 0,
    mcpExtras,
    // Extras left out of this spawn for a missing secret: the status header
    // must not show them as running, while mcpExtras keeps the request.
    // The connectors opt-in refused by managed settings counts as left out too, so status and the start line leave it off.
    skippedMcpExtras: ivMcp.skipped.map((s) => s.extra).concat(connectors.refusal ? [CONNECTORS_EXTRA] : []),
    // The session's permission mode and MCP classifier state, as in print
    // mode (see createSession): the gate hook reads them through
    // POST /permission-check.
    bypassMode: ivRequestedBypass,
    // Whether this screen runs in auto mode (permission dialogs possible):
    // the spawn's actual mode, after the root and managed-policy downgrade.
    permissionGated: !ivBypass,
    permAllowedTools: new Set(),
    permissionSnapshot: sessionPermissionSnapshot({ bypass: ivBypass, workdir: cwd }),
    responseBuffer: '',
    sendCallback: null,
    pendingPlan: null,
    pendingPlanDenialId: resumeSessionId ? (persistedForRoom?.pendingPlanDenialId || null) : null,
    planItemId: resumeSessionId ? (persistedForRoom?.planItemId || null) : null,
    planToolUseId: resumeSessionId ? (persistedForRoom?.planToolUseId || null) : null,
    sendButtonMessage: null,
    showWorking: false,
    showBashOutput: showBashOutputAtSpawn,
    alive: true,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    restartCount: 0,
    claudeSessionId: sessionId,
    journalConvoId: ivJournalConvoId,
    lastUserZone: resumedZone(persistedForRoom, ivJournalConvoId),
    _agentSessions: mergeAgentStates({}, options.agentSessions || persistedForRoom?.agentSessions),
    _agentHistoryCursor: 0,
    busy: false,
    lineBuf: '',
    toolCalls: [],
    waitingForAnswer: null,
    originRoomId: null,
    firstMessageCaptured: false,
    initData: null,
    currentModel: model || null,
    _modelAlias: model || null,
    _stall: resumeSessionId ? (persistedForRoom?._stall || null) : null,
    _deferredControls: persistedForRoom?._deferredControls || null,
    _autoResume: persistedForRoom?._autoResume || null,
    _badModelRecovered: !!persistedForRoom?._badModelRecovered,
    _fableStallSwitched: !!persistedForRoom?._fableStallSwitched,
    _autoResumeRetries: persistedForRoom?._autoResumeRetries || 0,
    _lastContextTokens: Number.isFinite(persistedForRoom?._lastContextTokens) ? persistedForRoom._lastContextTokens : undefined,
    totalUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, cost_usd: 0 },
    turnCount: 0,
    chatHistory: [],
    pinnedSummaryEventId: null,
    pinnedSummaryText: '',
    lastSummaryMsgCount: 0, // chatHistory index the summary pass has consumed through (persisted)
    lastRosterText: '',     // last ROSTER paragraph — preamble for the next incremental pass (persisted)
    pendingInteractivePrompt: null,
  };

  iv.on('event', event => {
    debug('IV event:', event.type);
    handleClaudeEvent(session, event);
  });

  iv.on('screen-update', update => {
    debug('IV screen-update:', update.urls.length, 'url(s)', 'cue=' + update.hasInputCue);
    handleInteractiveScreenUpdate(session, update);
  });

  iv.on('unclassified-prompt', update => {
    // A half-drawn permission dialog the hook is already handling.
    if (session.permissionGated === true && permissionHookActive(session._permHookSeenAt, Date.now())
        && screenShowsPermissionQuestion(update?.screen)) {
      debug('IV unclassified-prompt: permission hook active; hidden');
      session._permScreenHidden = true;
      return;
    }
    debug('IV unclassified-prompt: surfacing best-effort');
    session._permScreenHidden = false;
    handleUnclassifiedPrompt(session, update);
  });

  // A gated session's permission dialogs reach the user through the
  // PermissionRequest hook's card; Claude's own copy on screen is hidden
  // while the hook handles it, and may only be cancelled otherwise
  // (lib/permission-hook-cover.js). Nothing is typed into the screen while
  // such a hidden dialog may be up.
  iv.inputGuard = () => permissionDialogHidden(session);
  iv.permissionDialogs = session.permissionGated === true;
  // The sender of a message was already told that it went in.
  iv.on('enter-withheld', () => session.sendCallback?.(MESSAGE_NOT_SUBMITTED_NOTICE));
  iv.on('answer-not-taken', () => {
    iv.redraw();
    session.sendCallback?.(ANSWER_NOT_TAKEN_NOTICE);
  });
  iv.on('submit-not-pressed', () => {
    iv.redraw();
    session.sendCallback?.(SUBMIT_NOT_PRESSED_NOTICE);
  });
  iv.on('answer-delivery-ended', () => flushWhenMenuCloses(session));
  const routeIvPrompt = (prompt, held = false) => {
    if (!held && session._permHeldPrompt) {
      clearTimeout(session._permHoldTimer);
      session._permHeldPrompt = null;
    }
    const route = routeInteractivePrompt({
      prompt, gated: session.permissionGated === true, lastHookAt: session._permHookSeenAt, now: Date.now(), held,
    });
    if (route === 'drop') {
      // Forgotten once the hook's answer has closed it (notePermissionHook).
      debug('IV prompt: permission dialog covered by the PermissionRequest hook; hidden');
      session._permScreenHidden = true;
      return;
    }
    if (route === 'hold') {
      session._permHeldPrompt = prompt;
      session._permHoldTimer = setTimeout(() => {
        if (session._permHeldPrompt !== prompt || !session.alive) return;
        session._permHeldPrompt = null;
        routeIvPrompt(prompt, true);
      }, PERMISSION_HOOK_RACE_MS);
      session._permHoldTimer.unref?.();
      return;
    }
    session._permScreenHidden = false;
    surfaceIvPrompt(screenPermissionPrompt(prompt, session.permissionGated === true));
  };
  iv.on('prompt', (prompt) => routeIvPrompt(prompt));

  const surfaceIvPrompt = (prompt) => {
    debug('IV prompt:', prompt.kind, prompt.question);
    // Shown in the chat, so no dialog that the hook put on a card: an Enter
    // would answer it, not submit an answer whose own Enter was held back.
    iv.dropWithheldAnswer();
    session.pendingInteractivePrompt = prompt;
    // A real structured prompt supersedes any best-effort unclassified-prompt
    // notice we may have surfaced for an earlier render of this screen.
    session.pendingUnclassifiedPrompt = false;
    // Arm a pending /effort write against its "Change effort level?"
    // confirmation BEFORE the idle activity below: that idle transition would
    // otherwise settle the very write this menu is asking about.
    noteEffortConfirmationPrompt(session, prompt);
    // The Coordinator's own effort switch: accept its confirmation here
    // rather than hand the user a question they never asked. The menu
    // answer settles the write exactly as a typed "1" would.
    const autoConfirm = effortAutoConfirmResponse(session, prompt);
    if (autoConfirm && sendPromptPick(session, autoConfirm.response, () => {
      console.log(`[effort] ${session.roomId}: accepted the effort confirmation for the Coordinator's switch`);
      if (noteEffortConfirmationAnswer(session, prompt, autoConfirm.label)) persistEffortLevel(session);
      journalStatus(session);
    })) {
      session.pendingInteractivePrompt = null;
      return;
    }
    // A TUI prompt means claude has stopped processing and is awaiting
    // user input. The Stop hook is unreliable for these states (e.g.
    // first-run modals, /login, unauthenticated "please run /login"
    // pseudo-turns) — without this the bridge's `busy` flag gets stuck
    // and every subsequent user message hits the queue path.
    // Journal mirror is unconditional (journalSessionState dedupes on actual
    // change): a prompt can arrive while busy is already false, and the
    // journal must still show 'waiting'. Only the busy/typing cleanup below
    // stays gated.
    journalSessionState(session, 'waiting');
    journalActivity(session, 'idle');
    if (session.busy) {
      console.log(`[IV-DEBUG] Clearing busy=true on iv-prompt (kind=${prompt.kind})`);
      session.busy = false;
      // Deliberately NO inflightMarker.noteTurnEnd here: busy is cleared to
      // route the user's reply into the PTY, but the turn resumes once they
      // answer and onTurnEnd remains its authoritative end. A restart while
      // the prompt is open leaves a genuinely dangling turn — exactly what the
      // carry-on card is for.
    }
    handleInteractivePrompt(session, prompt);
  };

  iv.on('parseError', () => {
    debug('IV transcript parse error');
  });

  iv.on('exit', exitCode => {
    session.alive = false;
    clearTimeout(session._permHoldTimer);
    clearTimeout(session._permForgetTimer);
    session._permHeldPrompt = null;
    debug(`Interactive claude session ${sessionId} exited code=${exitCode}`);
    teardownSubagentTracking(session);
    flushResponse(session);
    // Same exit-seam overlay clear as print-mode's proc.on('close'). iv-mode
    // reads complete messages from the transcript, so no overlay should ever
    // be open here today — this is symmetry/defense (and it deletes the
    // publisher's throttle entry) in case the transcript path ever grows
    // partials.
    journalStreamClear(session);
    // Same orphan-pump sweep as the print-mode close handler above: the
    // process exited on its own without the tool_result seam running.
    sweepToolStreams(session);
    noteWorktreeGone(session);
    if (sessions.get(roomId) === session) {
      if (session._autoStopped) {
        // Idle reaper already posted its own notice; just clean up.
        sessions.delete(roomId);
        journalSessionState(session, 'done');
        journalActivity(session, 'idle');
        journalEvictConvoInput(session);
      } else if (shuttingDown) {
        // The bridge killed this child itself: no respawn, and no "session
        // ended" notice or done state either; leave the convo for the next
        // boot to resume. Viewers still must not keep a stale thinking/tool
        // indicator, so the activity overlay is cleared.
        journalActivity(session, 'idle');
        // A /logout that finished while shutting down still resets a room that
        // borrowed interactive mode for the flow, or the next boot resumes it
        // as a TUI.
        if (session._accountLogoutPending && exitCode === 0 && session._accountFlowReturnToPrint) {
          persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId, { interactiveMode: false });
        }
      } else if (shouldAutoRestart(exitCode, session, shuttingDown)) {
        // See the matching print-mode branch's comment: the terminal exit
        // paths already emit idle on restart, this auto-restart branch
        // didn't (Bugbot finding #3).
        journalActivity(session, 'idle');
        // Pass mcpExtras explicitly (see the matching block in print-mode
        // createSession): the persistence-fallback in createSession can miss
        // a fresh session that crashed before its first persist.
        //
        // Interactive mode restarts pass --resume here unconditionally (iv
        // sessions never set _sessionConfirmed, so a flag gate would wrongly
        // force every iv restart onto --session-id and break
        // resume-after-persist). The never-written-transcript case is instead
        // caught inside the spawn: planSessionIdentity's transcriptExists
        // check demotes a resume with no transcript on disk to a fresh
        // --session-id spawn on the same id (/logout-crash-loop bug — this
        // exact path used to retry `claude --resume <never-written>` 3× and
        // die).
        const restarted = createSession(roomId, cwd, session.claudeSessionId, {
          agent: session.agent,
          model: crashRestartModel(session),
          mcpExtras: session.mcpExtras,
          // Carry the live --bypass/--auto choice for the same reason as
          // mcpExtras: a session that dies before its first persist would
          // otherwise silently flip back to the default permission mode.
          ...(typeof session.bypassMode === 'boolean' ? { bypass: session.bypassMode } : {}),
          journalConvoId: session.journalConvoId,
          // Carry the prior title so the re-seed adopts the good Gemini title
          // instead of publishing the repo basename over it (title-revert bug).
          journalTitleHint: session._journalTitleHint,
        });
        restarted.restartCount = session.restartCount + 1;
        restarted.sendCallback = session.sendCallback;
        restarted.sendButtonMessage = session.sendButtonMessage;
        // Account-flow state must survive the TUI's own exit: /logout makes
        // claude quit, this branch respawns it (resumed, now logged out), and
        // the user's next /login should still auto-return to print mode.
        // A parked /login rides across too — the respawned session enters its
        // own resume hold, whose watcher types it once the (logged-out) TUI
        // is ready.
        // Only onto a TUI: when the respawn fell back to print (createSession,
        // interactive spawn failed) there is no TUI to finish these flows,
        // and an /effort return mark would hold the room's input.
        if (restarted.iv) {
          restarted._accountFlowReturnToPrint = session._accountFlowReturnToPrint;
          restarted._accountLogoutPending = session._accountLogoutPending;
          restarted._effortFlowReturnToPrint = session._effortFlowReturnToPrint;
          restarted._postReadySlashCommand = session._postReadySlashCommand;
          restarted._designLoginFlow = session._designLoginFlow;
        }
        restarted.originRoomId = session.originRoomId;
        restarted.firstMessageCaptured = session.firstMessageCaptured;
        // Carry user-visible state across the restart so the user doesn't
        // silently lose queued messages or per-room toggles.
        restarted.queuedMessages = session.queuedMessages;
        restarted.queueNotifications = session.queueNotifications;
        journalInputConsumer.queueRelease.carryForward(
          journalConvoIdFor(session),
          journalConvoIdFor(restarted),
        );
        restarted.showWorking = session.showWorking;
        restarted.showBashOutput = session.showBashOutput;
        restarted.chatHistory = session.chatHistory;
        restarted.pinnedSummaryText = session.pinnedSummaryText;
        restarted.pinnedSummaryEventId = session.pinnedSummaryEventId;
        restarted.lastSummaryMsgCount = session.lastSummaryMsgCount || 0;
        restarted._llmTitleEarned = session._llmTitleEarned;
        restarted.lastRosterText = session.lastRosterText || '';
        restarted._agentHistoryCursor = session._agentHistoryCursor;
        restarted._pendingAgentHandoff = session._pendingAgentHandoff;
        restarted._agentSessions = session._agentSessions;
        restarted.totalUsage = session.totalUsage;
        restarted.turnCount = session.turnCount;
        // The self-restart loop budget crosses a crash restart too. Without
        // this, a self-restart that then crashes came back with a fresh 3
        // and the cap never bound (bugbot, PR #247).
        restarted._agentRestartCount = session._agentRestartCount;
        restarted._lastSelfCompactAt = session._lastSelfCompactAt;
        // Carry journal-mirror state (see the matching print-mode block).
        restarted._journalBuffer = session._journalBuffer;
        restarted._journalTitleHint = session._journalTitleHint;
        restarted._fallbackTitleApplied = session._fallbackTitleApplied;
        restarted._journalState = session._journalState;
        restarted._journalConvoEstablished = session._journalConvoEstablished;
        sessions.set(roomId, restarted);
        settleHarnessTurnOnReplace(session, restarted);
        // An /effort-from-print flow whose command was already typed (no
        // parked slash left) has nothing on the replacement to bring it back
        // to print or to hold input: re-arm the return on it, which also
        // re-arms the input hold (effortFlowHoldsInput). The return retries
        // through the resume hold below and reports the effort honestly.
        if (restarted._effortFlowReturnToPrint && !restarted._postReadySlashCommand) {
          scheduleEffortFlowReturn(restarted, EFFORT_FLOW_RETURN_TIMEOUT_MS);
        }
        // Same hold recreateSession and the auto-resume path use: without it
        // the copied _postReadySlashCommand is never consumed (the readiness
        // watcher is what types parked commands), so a /login or /logout
        // interrupted by a crash silently never ran — and anything the user
        // sent right after the restart was typed into a still-loading TUI
        // and dropped (Bugbot, PR #162).
        enterResumeHold(restarted);
        onCrashRestart(session, restarted, exitCode);
        if (restarted.sendCallback) {
          announceCrashRestart(restarted, exitCode);
        }
      } else {
        // Notices FIRST, teardown second: sendToRoom's journal mirror looks
        // the session up in the map, so anything sent after
        // sessions.delete() is silently dropped — which is exactly how the
        // post-/logout "[Session ended (exit 0)]" vanished in live testing
        // and the whole logout flow went dark.
        if (session._accountLogoutPending && exitCode === 0) {
          // /logout completed: claude logs out and exits cleanly. Persist
          // print mode ONLY when the bridge borrowed interactive mode for
          // this flow (_accountFlowReturnToPrint) — without that reset every
          // later auto-resume comes back as a TUI session and the room is
          // stuck interactive forever (the root cause of the silent /logout
          // in live-test round 2). A user who chose interactive mode keeps
          // their preference across the logout (Bugbot, PR #162).
          if (session._accountFlowReturnToPrint) {
            persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId, { interactiveMode: false });
          }
          if (session.sendCallback) session.sendCallback('👋 Logged out. Send /login when you\'re ready to sign back in.');
        } else if (session.sendCallback) {
          session.sendCallback(plain('sessionEnded', { exitCode }) ?? `[Session ended (exit ${exitCode})]`);
        }
        // The process is gone and the bridge is not: whatever turn it was
        // running is over, and no turn-end seam will run for it. (Not reached
        // during a shutdown, whose markers the next boot needs.)
        inflightMarker.noteTurnEnd(journalConvoIdFor(session));
        sessions.delete(roomId);
        journalSessionState(session, 'done');
        journalActivity(session, 'idle');
        journalEvictConvoInput(session);
      }
    }
  });


  // iv-mode turn-end handler. Print-mode does most of this work in
  // case 'result' inside handleClaudeEvent; the transcript file in iv-mode
  // has no result event, so the Stop hook (→ /turn-end → this) replaces it.
  session.onTurnEnd = () => {
    // A turn another person started ends here (iv-mode's turn-end seam).
    foreignSessions.end(session);
    endTurn(session);
    debug(`[IV] onTurnEnd called, room=${session.roomId}, bufLen=${session.responseBuffer.length}, sendCallback=${!!session.sendCallback}`);
    // Flush the accumulated assistant text to the chat.
    if (session.responseBuffer.trim() && !session.waitingForAnswer) {
      flushResponse(session);
    }
    // No dangling overlay past turn-end (no-op unless this session streamed a
    // turn that produced no durable final message).
    journalStreamClear(session);
    // Emit collected tool-call summary if the user has !show_working on.
    if (session.toolCalls.length > 0 && session.showWorking && session.sendCallback) {
      const toolSummary = session.toolCalls.join('\n');
      const chunks = splitMessage(claudePublish.text(toolSummary));
      for (const chunk of chunks) session.sendCallback(chunk);
    }
    session.toolCalls = [];
    session.turnCount++;
    session.busy = false;
    // Authoritative iv-mode turn-end seam.
    inflightMarker.noteTurnEnd(journalConvoIdFor(session), { hasWork: true });
    dropBackgroundMarkerWhenNoWork(session);
    journalSessionState(session, 'waiting');
    journalActivity(session, 'idle');
    maybeSummarizeAtTurnEnd(session);
    // The turn ended, so any best-effort unclassified-prompt notice is stale.
    session.pendingUnclassifiedPrompt = false;
    // A real turn-end supersedes any armed operator-compact fallback: disarm
    // it so a later (or stale) manual compact_boundary can't stand in as a
    // turn-end for a subsequent turn and clear busy out from under it.
    if (session._operatorCompactPending) {
      session._operatorCompactPending = false;
      if (session._operatorCompactTimer) {
        clearTimeout(session._operatorCompactTimer);
        session._operatorCompactTimer = null;
      }
    }
    // A /restart parked mid-turn fires now, INSTEAD of the queue flush —
    // the queue (and the roomId-keyed room-delivery inbox) carries into the
    // replacement session; see dispatchDeferredCommand. This seam also
    // covers a manual /compact: its compact_boundary handler routes here.
    if (dispatchDeferredCommand(session)) return;
    // Flush any queued messages now that claude is free.
    let queueDispatched = false;
    if (session.queuedMessages && session.queuedMessages.length > 0 && !session.waitingForAnswer) {
      queueDispatched = flushPendingSessionQueue(session) === true;
    }
    // Coalesced room updates go out AFTER the user's queued input (turn-end
    // seam) — never on top of the turn that flush just dispatched (Task 6
    // review, C1), and never into an open prompt (maybeFlushRoomDelivery's
    // composite occupied gate covers waitingForAnswer AND
    // pendingInteractivePrompt, C2).
    if (!queueDispatched) maybeFlushRoomDelivery(session);
  };

  sessions.set(roomId, session);
  // A plan item restored with this session may belong to a hook that died
  // with the old process (lib/plan-approval-items.js reconcileRestored).
  if (resumeSessionId && session.planItemId) void planItems.reconcileRestored(session);
  // Subagent activity watcher — see createSession() for the rationale.
  setupSubagentWatcher(session, cwd, sessionId);
  // After sessions.set for the same reason as in createSession.
  if (ivBypassWarning) postBypassDowngradeWarning(roomId, ivBypassWarning);
  else if (ivPersistedBypassIgnored) postBypassDowngradeWarning(roomId, PERSISTED_BYPASS_IGNORED_WARNING);
  postSkippedExtrasNotice(roomId, ivMcp.skipped);
  postConnectorsRefusal(roomId, connectors.refusal);
  return session;
}

// Surface a detected TUI prompt to the user as a multiple-choice question.
async function handleInteractivePrompt(session, prompt) {
  if (!session.sendCallback) return;
  if (prompt.questionComplete === false) {
    session.sendCallback(INCOMPLETE_PROMPT_NOTICE);
    return;
  }
  // Surface claude's explanatory prose (rendered above the menu) BEFORE the
  // question, so the user has the reasoning when choosing. In iv-mode that
  // prose only reaches the transcript after the answer, but it's on the live
  // screen now — recover it from the recent PTY output. Only when the capture
  // is complete: then we also remember it to suppress the duplicate that flushes
  // from the transcript post-answer (the user's "suppress only if full" choice).
  // A partial/empty capture is skipped here and left to the transcript.
  // Scope this to AskUserQuestion-style menus (option descriptions or a
  // free-text slot). Other prompts (permission confirms, simple pickers) carry
  // their own context in the question text and have no fresh prose above them —
  // attempting a preamble there risks surfacing a stale paragraph from an
  // earlier turn whose `●` marker sits above the menu.
  const auqLike = prompt.freeTextIdx != null ||
    (Array.isArray(prompt.options) && prompt.options.some(o => o && o.description));
  if (auqLike && session.iv && typeof session.iv.recentOutput === 'function' && session.pendingInteractivePrompt === prompt) {
    try {
      const { preamble, complete } = extractPreamble(session.iv.recentOutput(), prompt);
      if (complete && preamble) {
        session._suppressPreambleText = preamble;
        if (session.suppressPreambleTimer) clearTimeout(session.suppressPreambleTimer);
        // Self-clear so a stale capture can't suppress an unrelated later message.
        session.suppressPreambleTimer = setTimeout(() => { session._suppressPreambleText = null; }, 600_000);
        if (typeof session.suppressPreambleTimer.unref === 'function') session.suppressPreambleTimer.unref();
        // The agent's own words before its question: a reply like any
        // other, tagged with its turn's causes (see flushResponse).
        flushingReplyCauses = replyTurnCauses(session);
        try {
          withMessageModel(session, sessionMessageModel(session), () => session.sendCallback(preamble));
        } finally {
          flushingReplyCauses = null;
        }
      }
    } catch (e) { debug('extractPreamble failed:', e?.message); }
  }
  // Prefer native buttons when the prompt is a clean selection menu and a
  // button channel is wired. promptButtons returns null for free-text /
  // multi-select / unlabelable prompts, which fall through to the text
  // rendering below. pendingInteractivePrompt is set by the caller
  // (iv.on('prompt')) regardless, so a tap routes via the prompt-opt handler.
  if (session.sendButtonMessage) {
    const b = promptButtons(prompt);
    if (b) {
      // If a newer prompt superseded this one while we were composing, bail —
      // don't post buttons for a stale prompt against the current TUI menu.
      if (session.pendingInteractivePrompt !== prompt) return;
      // sendButtonMessage (index.js) returns true once it's published the
      // prompt to the journal, or null when there's no journal session for
      // this room to publish to.
      // Fall through to the text rendering below in the null case so the
      // prompt is never silently dropped while the TUI waits for an answer.
      const sent = await session.sendButtonMessage(promptCardQuestion(prompt, b.buttons), b.buttons, b.mode);
      if (sent != null) return;
    }
  }
  // Bail if this prompt is no longer current — a newer prompt superseded it
  // (e.g. arrived during the button send above) or it was already resolved.
  // Don't post a stale text prompt against the current TUI menu.
  if (session.pendingInteractivePrompt !== prompt) return;
  const optionLines = prompt.options.map((opt, i) =>
    `${i + 1}. ${opt.label}${opt.selected ? ' (current)' : ''}${opt.description ? `\n    ${opt.description}` : ''}`);
  // When the prompt has a detected free-text slot (e.g. "Tell Claude what
  // to change"), tell the user they can reply with text directly. We'll
  // route the reply to that option and pipe their text into the TUI.
  const ftIdx = prompt.freeTextIdx;
  const ftLabel = (typeof ftIdx === 'number') ? (prompt.options[ftIdx]?.label || '') : '';
  const helpPlain = [
    `Reply with the option number (1–${prompt.options.length})`,
    prompt.kind === 'yes-no' ? ' or "y" / "n"' : '',
    ftLabel ? `, or send any other text to ${JSON.stringify(ftLabel)}` : '',
    '.',
    takesSeveralAnswers(prompt) ? ` ${SEVERAL_ANSWERS_TEXT_NOTE}` : '',
  ].join('');
  const plain = [
    'Claude is asking:',
    promptQuestionForDisplay(prompt),
    '',
    ...optionLines,
    '',
    helpPlain,
  ].filter(Boolean).join('\n');
  session.sendCallback(plain);
}

// If the session has a pending TUI prompt and the user's message looks like
// a valid response, send the keystroke and return true (so the message isn't
// also forwarded to claude as a regular user message). 'refused' consumes
// unsafe answers without recording them as delivered turn causes.
function maybeResolveInteractivePrompt(session, userText) {
  const p = session.pendingInteractivePrompt;
  if (!p) return false;
  if (p.questionComplete === false) {
    if (/^!(esc|escape|stop)$/i.test((userText || '').trim())) return false;
    session.sendCallback?.(INCOMPLETE_PROMPT_NOTICE);
    return 'refused';
  }
  // A hidden permission dialog owns the screen: keep this prompt for later and
  // consume the reply, so it is neither typed nor sent on as a message.
  if (permissionDialogHidden(session)) {
    if (/^!(esc|escape|stop)$/i.test((userText || '').trim())) return false;
    session.sendCallback?.(permissionDialogNotice(session, 'Send your answer again after that.'));
    return 'blocked';
  }
  if (promptLeftScreen(session)) {
    if (/^!(esc|escape|stop)$/i.test((userText || '').trim())) return false;
    session.sendCallback?.(refusePromptOffScreen(session));
    return 'blocked';
  }
  const trimmed = (userText || '').trim().toLowerCase();
  const mirrorAnswer = (text) => recordUserAnswer(session, text);

  // Confirm to the user what we sent on their behalf (without this the
  // consumption is invisible) and start a typing indicator for the next render.
  const ack = (label, { numberPrefix = '', note = '' } = {}) => {
    const tail = note ? ` ${note}` : '';
    const plain = `→ Sent "${numberPrefix}${label}" to Claude${tail}`;
    if (session.sendCallback) session.sendCallback(plain);
  };

  // Select the free-text slot ("Tell Claude what to change" / "Type something"),
  // then — after the TUI transitions from the menu into the text input — paste
  // the user's reply (sendText does the bracketed-paste + delayed Enter dance).
  const routeFreeText = (replyText, onSent) => {
    const idx = p.freeTextIdx;
    const opt = p.options[idx];
    const ftResponse = p.kind === 'arrow-menu'
      ? { kind: 'arrow-menu', key: String(idx) }
      : { kind: p.kind, key: opt.key };
    const dispatched = sendDelayedPromptAnswer(session, {
      response: ftResponse,
      text: replyText,
      // The reply goes in via iv.sendText (not sendToSession), so record it
      // only after that delayed PTY send has pressed Enter.
      onDelivered: () => {
        mirrorAnswer(replyText);
        onSent?.();
      },
      onError: (error) => reportPromptAnswerDeliveryFailure(session, error),
    });
    if (dispatched) session.pendingInteractivePrompt = null;
    return dispatched;
  };

  // yes-no: a binary confirm with no option list or free-text slot.
  if (p.kind === 'yes-no') {
    let response = null, label = null;
    if (/^(y|yes|1)$/.test(trimmed)) { response = { kind: 'yes-no', key: 'y' }; label = 'Yes'; }
    else if (/^(n|no|2)$/.test(trimmed)) { response = { kind: 'yes-no', key: 'n' }; label = 'No'; }
    if (!response) { session.pendingInteractivePrompt = null; return false; }
    console.log(`[IV-DEBUG] Resolving yes-no prompt reply="${userText}" → key=${response.key}`);
    const sent = sendPromptPick(session, response, () => {
      mirrorAnswer(label);
      ack(label);
    });
    if (sent) session.pendingInteractivePrompt = null;
    return sent;
  }

  // numbered / lettered / arrow-menu. Split the reply into a leading option
  // token and any appended remark ("1. also use compiled css …"). The old code
  // ran parseInt() and dropped everything after the number (#82).
  const hasFreeText = typeof p.freeTextIdx === 'number'
    && p.freeTextIdx >= 0 && p.freeTextIdx < p.options.length;
  const { token, extra } = parseOptionReply(userText);
  let optIdx = -1;
  if (token != null) {
    if (/^\d+$/.test(token)) {
      const n = parseInt(token, 10);
      if (n >= 1 && n <= p.options.length) optIdx = n - 1;
    } else if (p.kind === 'lettered') {
      optIdx = p.options.findIndex(o => (o.key || '').toLowerCase() === token.toLowerCase());
    }
  }

  if (optIdx >= 0) {
    const opt = p.options[optIdx];
    const numberPrefix = `${optIdx + 1}. `;
    if (isEmptyTextRow(p, optIdx)) {
      session.sendCallback?.('Nothing was picked. To add an answer of your own, send it without a number.');
      return 'refused';
    }
    // The question stays open after a tick: Claude shows it again.
    if (isTick(p, optIdx)) {
      const notice = `${tickNotice(p, optIdx)}${extra ? " Your note was not sent: to add an answer of your own, send it without a number." : ''}`;
      return sendPromptPick(session, { kind: p.kind, key: opt.key }, () => session.sendCallback?.(notice));
    }
    if (extra) {
      // Option pick WITH an appended remark. Route through the free-text slot
      // so BOTH the choice and the remark reach claude — the user's literal
      // reply ("1. also use compiled css…") already names the option.
      if (hasFreeText) {
        console.log(`[IV-DEBUG] Resolving prompt reply="${userText}" → option ${optIdx + 1} + remark via free-text slot`);
        return routeFreeText(userText, () => ack(opt.label, { numberPrefix, note: '(with your note)' }));
      }
      // No free-text channel on this menu — the choice goes through but the
      // remark can't ride along. Send the pick and tell the user.
      const response = p.kind === 'arrow-menu'
        ? { kind: 'arrow-menu', key: String(optIdx) }
        : { kind: p.kind, key: opt.key };
      console.log(`[IV-DEBUG] Resolving prompt reply="${userText}" → option ${optIdx + 1} (remark dropped: no free-text slot)`);
      const sent = sendPromptPick(session, response, () => {
        if (noteEffortConfirmationAnswer(session, p, opt.label)) persistEffortLevel(session);
        mirrorAnswer(`${numberPrefix}${opt.label}`);
        ack(opt.label, { numberPrefix, note: "— couldn't attach your note to this menu; send it as a separate message" });
      });
      if (sent) session.pendingInteractivePrompt = null;
      return sent;
    }
    // Bare option pick.
    const response = p.kind === 'arrow-menu'
      ? { kind: 'arrow-menu', key: String(optIdx) }
      : { kind: p.kind, key: opt.key };
    console.log(`[IV-DEBUG] Resolving prompt reply="${userText}" → kind=${response.kind} key=${response.key} label="${opt.label}"`);
    const sent = sendPromptPick(session, response, () => {
      // An answered "Change effort level?" menu is the only confirmation the
      // effort tracker gets — accept commits the pending write, decline drops it.
      if (noteEffortConfirmationAnswer(session, p, opt.label)) persistEffortLevel(session);
      mirrorAnswer(`${numberPrefix}${opt.label}`);
      ack(opt.label, { numberPrefix });
    });
    if (sent) session.pendingInteractivePrompt = null;
    return sent;
  }

  // No valid option named. Route to the free-text slot if present; otherwise
  // dismiss the prompt and let the message through to claude as a normal turn
  // (prevents false-positive detections from blocking free-form messages).
  if (hasFreeText) {
    console.log(`[IV-DEBUG] Routing unmatched reply="${userText}" to free-text slot`);
    return routeFreeText(userText);
  }
  session.pendingInteractivePrompt = null;
  return false;
}

// Surface free-text TUI output (e.g. the /login OAuth URL screen, "press
// enter to continue" notices) to the user. Triggered by the prompt-detector's
// `screen-update` event whenever the screen settles with URLs or input
// cues that don't classify as a structured menu — those are the only PTY
// states the user MUST see but that don't fire transcript events and
// aren't covered by the menu detector.
function handleInteractiveScreenUpdate(session, update) {
  const { screen, urls, links = [], hasInputCue } = update;
  if (!screen) return;
  if (urls.length === 0 && !hasInputCue) return;
  // Per-session URL dedup so the same OAuth URL isn't pushed twice if
  // claude redraws (e.g. spinner ticks). The detector also dedups but
  // only within one session run — we want lifetime dedup across restarts.
  session.surfacedUrls = session.surfacedUrls || new Set();
  // Un-wrap URLs that claude broke across lines at terminal width so
  // the parsed URL set is correct (`...redir\nect_uri=...` → joined).
  const unwrappedScreen = unwrapScreenUrls(screen);
  // Each is corrected against the link target Claude drew it from, so a word
  // from the row below a link is not sent as part of it.
  const allUrls = screenUrlList(screen, links);
  // Newness is judged on the unwrapped URLs: the detector's are cut at the
  // wrap, and a wrapped OAuth URL's first line is identical on every sign-in
  // attempt, so a retry's fresh link read as already sent and never reached
  // the user.
  // A mid-repaint capture can cut a URL short: a cut of a link already sent
  // is not new, but a fuller URL extending a cut that was sent IS (the cut
  // was unusable), and it replaces the cut. Two sign-in attempts differ
  // inside the query (state, challenge), never by a prefix.
  const seen = [...session.surfacedUrls];
  const newUrls = newUrlsAgainst(seen, allUrls);
  if (newUrls.length === 0 && !hasInputCue) return;
  for (const u of newUrls) {
    for (const v of seen) if (isCutOf(v, u)) session.surfacedUrls.delete(v);
    session.surfacedUrls.add(u);
  }
  // Fresh URLs lead: the sign-in card picks the first OAuth link, and a
  // stale one still in the capture buffer (a retry's earlier link) must not
  // be sent in place of the fresh one just marked surfaced.
  const orderedUrls = [...newUrls, ...allUrls.filter(u => !newUrls.includes(u))];
  const message = formatTuiCueMessage(unwrappedScreen, orderedUrls, { hasNewUrls: newUrls.length > 0, newUrls });
  // Auto-Enter decision is independent of message formatting: an
  // acknowledgment screen the formatter can't summarise must STILL be
  // acknowledged, or claude sits blocked on a keystroke the user can't see.
  const compact = compactScreenText(unwrappedScreen);
  const autoEnter = AUTO_ENTER_COMPACT_RE.test(compact);
  if (!message && !autoEnter) {
    console.log(`[IV-DEBUG] Free-text TUI cue not parseable, skipping (urls=${newUrls.length}, inputCue=${hasInputCue})`);
    return;
  }
  if (message) {
    // `parts` (URL cues) are deliberately separate messages so a URL can be
    // copied on its own — see urlCueParts. Sent in order; sendToRoom's
    // journal publish is an ordered enqueue, so they land as written.
    const parts = message.parts || [message];
    console.log(`[IV-DEBUG] Surfacing parsed free-text TUI cue in ${parts.length} message(s) (${newUrls.length} new URL(s), inputCue=${hasInputCue})`);
    for (const part of parts) {
      if (session.sendCallback) session.sendCallback(part.plain);
    }
  }
  // A free-text TUI cue means claude is waiting on the user just like a
  // structured prompt does — clear busy so the user's response (OAuth
  // code, "paste code here" content, etc.) gets typed straight into the
  // PTY instead of dropping into the queue. Mirrors the iv-prompt
  // handler at iv.on('prompt') in createInteractiveSessionForRoom.
  // Unconditional (dedupes internally) — see the matching iv-prompt handler.
  journalSessionState(session, 'waiting');
  journalActivity(session, 'idle');
  if (session.busy) {
    console.log(`[IV-DEBUG] Clearing busy=true on screen-update (hasInputCue=${hasInputCue})`);
    session.busy = false;
    // No noteTurnEnd — prompt surfacing, not turn end. See iv.on('prompt').
  }
  // Auto-press Enter for pure acknowledgment cues ("Press Enter to
  // continue…" after /login success, "Press Enter to dismiss" notices,
  // etc). These are just waiting for any keystroke before claude moves
  // on — without this the user has to send a dummy message to unblock
  // claude, which is confusing UX. We surface the screen content FIRST
  // (so the user sees "Login successful" etc) then send Enter and a
  // small confirmation note.
  if (autoEnter) {
    console.log('[IV-DEBUG] Auto-pressing Enter for "Press Enter to continue" cue');
    // Close the /login-from-print loop: the bridge forced this session into
    // interactive mode only so /login (or /logout → /login) could run.
    // Login success is the natural end of that flow — switch back to print
    // mode automatically instead of leaving the user to remember
    // "/mode print". Scheduled BEFORE the Enter keystroke is attempted: a
    // failed keystroke must not skip the return (Bugbot, PR #162) — the
    // switch recreates the session anyway, which also unsticks a TUI whose
    // Enter never landed. Delayed so the TUI paints its idle screen first
    // (planModeSwitch refuses while the screen is mid-transition). The
    // success match is scoped to the lines around the press-Enter cue
    // (loginSuccessNearAutoEnterCue) — stale "Login successful" text in the
    // repainted-transcript scrollback must not end the flow off a later
    // unrelated acknowledgment cue. The flag is consumed only on an ACTUAL
    // successful switch: applyModeSwitch can refuse (busy, pending prompt),
    // and clearing the flag at scheduling time would strand the session in
    // interactive mode after promising otherwise — a rare second
    // login-success screen retrying the switch is the better failure mode.
    // The scheduled guard prevents timer pile-up if the success screen ever
    // re-emits before the timer fires.
    if (session._accountFlowReturnToPrint && !session._accountFlowReturnScheduled
        && loginSuccessNearAutoEnterCue(unwrappedScreen)) {
      session._accountFlowReturnScheduled = true;
      const roomId = session.roomId;
      setTimeout(() => {
        session._accountFlowReturnScheduled = false;
        // Act on whatever session holds the room NOW, not just the object
        // that scheduled the timer: the iv auto-restart path copies
        // _accountFlowReturnToPrint onto its replacement session, and an
        // identity check here would strand that replacement in interactive
        // mode (Bugbot, PR #162).
        const current = sessions.get(roomId);
        if (!shouldRunAccountFlowReturn(current)) return;
        const sendReply = current.sendCallback || (() => {});
        // applyModeSwitch announces the outcome either way — the switch on
        // success, refusalAnnouncement on refusal — and returns the
        // replacement session only when the switch actually happened.
        const switched = applyModeSwitch(roomId, current, false, {
          sendReply,
          announcement: '✅ Logged in successfully — back to normal mode.',
          refusalAnnouncement: 'Login finished, but I couldn\'t switch back to non-interactive mode automatically — type /mode print when ready.',
        });
        if (switched) current._accountFlowReturnToPrint = false;
      }, LOGIN_RETURN_TO_PRINT_DELAY_MS);
    }
    try {
      session.iv.sendKeystroke('enter');
    } catch (err) {
      console.error('[IV-DEBUG] Auto-Enter failed:', err.message);
      return;
    }
    const note = '↵ (auto-pressed Enter to continue)';
    if (session.sendCallback) session.sendCallback(note);
  }
}

// Safety net for iv-mode: the detector emits `unclassified-prompt` when the
// settled screen looks like a selection menu it couldn't parse into buttons
// (e.g. option labels too long). Without this the user would be blind while the
// TUI waits. Surface a refusal with a cancellation route; an unparsed screen
// cannot establish the full question. Detector-side dedup prevents repeats.
function handleUnclassifiedPrompt(session, _update) {
  if (!session.sendCallback) return;
  // Unparsed screens cannot prove that the command/question is complete.
  // Do not turn a cropped screen dump into a raw-keystroke approval route.
  session.pendingInteractivePrompt = null;
  session.sendCallback(INCOMPLETE_PROMPT_NOTICE);
  session.pendingUnclassifiedPrompt = true;
  // Unconditional (dedupes internally) — see the matching iv-prompt handler.
  journalSessionState(session, 'waiting');
  journalActivity(session, 'idle');
  // Like a structured prompt, this means claude is awaiting the user — clear
  // busy so the reply is typed into the PTY instead of dropping into the queue.
  if (session.busy) {
    session.busy = false;
    // No noteTurnEnd — prompt surfacing, not turn end. See iv.on('prompt').
  }
}

// AUTO_ENTER_COMPACT_RE / LOGIN_SUCCESS_COMPACT_RE and the cue-window
// matcher loginSuccessNearAutoEnterCue live in lib/prompt-detector.js
// (imported above) so their matching rules are unit-testable.

// How long after the auto-Enter to wait before switching a /login-initiated
// interactive session back to print mode — long enough for the TUI to paint
// its idle screen so planModeSwitch doesn't refuse the switch.
const LOGIN_RETURN_TO_PRINT_DELAY_MS = 2500;

// Watch only output emitted after typing /design-login; stop on a result or timeout.
const DESIGN_LOGIN_WATCH_CAP_MS = 7 * 60 * 1000;
const DESIGN_LOGIN_SETTLE_MS = 400;
// No sign-in screen this soon after typing the command: the CLI doesn't know it.
const DESIGN_LOGIN_NO_SCREEN_MS = 20 * 1000;
const DESIGN_LOGIN_BUFFER_LIMIT = 65536;
const DESIGN_LOGIN_RETRY_MS = 5000;
const DESIGN_LOGIN_RETRY_LIMIT = 24;

function armDesignLoginWatch(session) {
  const iv = session.iv;
  if (!iv || typeof iv.on !== 'function') return;
  session._designLoginWatch?.stop();
  const roomId = session.roomId;
  // A newer attempt or an abandoned mode switch invalidates this finish.
  const flow = { turnAtArm: session.currentTurn || null };
  session._designLoginFlow = flow;
  let raw = '';
  let settleTimer = null;
  let refusalShown = false;
  let screenSeen = false;
  const watch = {
    stop() {
      iv.removeListener('pty-data', onData);
      if (settleTimer) clearTimeout(settleTimer);
      clearTimeout(cap);
      clearTimeout(noScreen);
      if (session._designLoginWatch === watch) session._designLoginWatch = null;
    },
  };
  const check = () => {
    settleTimer = null;
    const text = stripAnsi(raw);
    if (!screenSeen && showsSignInScreen(text)) {
      screenSeen = true;
      clearTimeout(noScreen);
    }
    const outcome = classifyDesignLoginOutput(text);
    if (outcome) {
      watch.stop();
      debug(`design-login finished (${outcome})`);
      releaseDesignLoginBusy(session, flow);
      if (!session.busy) flushAfterDesignLogin(session);
      scheduleDesignLoginFinish(roomId, flow, outcome, LOGIN_RETURN_TO_PRINT_DELAY_MS);
      return;
    }
    // Refusal keeps the dialog open: release the pasted-code turn, but hold room input.
    if (!refusalShown && designLoginCodeRefused(text)) {
      refusalShown = true;
      releaseDesignLoginBusy(session, flow);
      raw = '';
      if (session.sendCallback) session.sendCallback(DESIGN_LOGIN_CODE_REFUSED_MESSAGE);
    } else if (refusalShown && findInputCue(text) === 'oauth') {
      refusalShown = false;
      raw = '';
    }
  };
  const onData = (data) => {
    raw += String(data);
    if (raw.length > DESIGN_LOGIN_BUFFER_LIMIT) raw = raw.slice(-DESIGN_LOGIN_BUFFER_LIMIT);
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(check, DESIGN_LOGIN_SETTLE_MS);
  };
  const cap = setTimeout(() => {
    watch.stop();
    debug('design-login watch timed out');
    scheduleDesignLoginFinish(roomId, flow, null, 0);
  }, DESIGN_LOGIN_WATCH_CAP_MS);
  if (typeof cap.unref === 'function') cap.unref();
  const noScreen = setTimeout(() => {
    if (screenSeen) return;
    watch.stop();
    debug('design-login: no sign-in screen appeared');
    releaseDesignLoginBusy(session, flow);
    if (!session.busy) flushAfterDesignLogin(session);
    scheduleDesignLoginFinish(roomId, flow, 'unrecognised', 0);
  }, DESIGN_LOGIN_NO_SCREEN_MS);
  if (typeof noScreen.unref === 'function') noScreen.unref();
  iv.on('pty-data', onData);
  session._designLoginWatch = watch;
}

function releaseDesignLoginBusy(session, flow) {
  // Pasted codes start a turn that the dialog consumes without a Stop hook.
  if (!designLoginEndsPhantomTurn(session, flow)) return;
  debug('design-login: ending the turn the pasted code began');
  session.busy = false;
  if (session.currentTurn && session.currentTurn !== flow.turnAtArm) endTurn(session);
  inflightMarker.noteTurnEnd(journalConvoIdFor(session));
  journalSessionState(session, 'waiting');
  journalActivity(session, 'idle');
}

function flushAfterDesignLogin(session) {
  if (!session.alive) return;
  if (flushPendingSessionQueue(session) !== true) maybeFlushRoomDelivery(session);
}

function scheduleDesignLoginFinish(roomId, flow, outcome, delayMs, attempt = 0) {
  const t = setTimeout(() => {
    const current = sessions.get(roomId);
    if (!ownsDesignLoginFinish(current, flow)) return;
    const sendReply = current.sendCallback || (() => {});
    if (!shouldRunAccountFlowReturn(current)) {
      current._designLoginFlow = null;
      sendReply(designLoginOutcomeMessage(outcome, { returning: false }));
      return;
    }
    if (!planModeSwitch(current, false).ok && attempt < DESIGN_LOGIN_RETRY_LIMIT) {
      scheduleDesignLoginFinish(roomId, flow, outcome, DESIGN_LOGIN_RETRY_MS, attempt + 1);
      return;
    }
    current._designLoginFlow = null;
    const switched = applyModeSwitch(roomId, current, false, {
      sendReply,
      announcement: designLoginOutcomeMessage(outcome),
      refusalAnnouncement: `${designLoginOutcomeMessage(outcome, { returning: false })} I couldn't switch back to non-interactive mode automatically — type /mode print when ready.`,
    });
    if (switched) current._accountFlowReturnToPrint = false;
    const holder = sessions.get(roomId);
    if (holder?.alive) maybeFlushRoomDelivery(holder);
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
}

// --- Structured Question Handling ---

function parseAskUserQuestion(input) {
  // Handle structured questions JSON
  if (input.questions && Array.isArray(input.questions)) {
    return { questions: input.questions };
  }

  // Try parsing the question field as JSON
  const questionText = input.question || input.text || '';
  try {
    const parsed = JSON.parse(questionText);
    if (parsed.questions && Array.isArray(parsed.questions)) {
      return { questions: parsed.questions };
    }
  } catch {}

  // Simple text question
  return {
    questions: [{
      question: questionText || JSON.stringify(input),
      header: null,
      options: [],
      multiSelect: false,
    }]
  };
}

function formatQuestion(q, index, total) {
  let msg = '';
  const prefix = total > 1 ? `--- Question ${index + 1}/${total} ---` : '--- Question ---';

  if (q.header) {
    msg += `${prefix} — ${q.header}\n\n`;
  } else {
    msg += `${prefix}\n\n`;
  }

  msg += q.question + '\n';

  if (q.options && q.options.length > 0) {
    // Blank line before each option for separation; ⭐ marks a "(Recommended)" label.
    q.options.forEach((opt, i) => {
      const letter = String.fromCharCode(65 + i); // A, B, C...
      const label = typeof opt.label === 'string' ? opt.label : typeof opt === 'string' ? opt : String(opt.label ?? opt);
      const desc = opt.description || '';
      const marker = /\(recommended\)/i.test(label) ? '⭐ ' : '';
      msg += `\n${marker}${letter}. ${label}\n`;
      if (desc) {
        msg += `   ${desc}\n`;
      }
    });
    msg += `\nReply with a letter (A, B, C…) or number (1, 2, 3…), or type a custom answer.`;
  }

  return msg;
}

function sendAllQuestions(session) {
  const questions = session.pendingQuestions;
  if (!questions || questions.length === 0) return;

  const total = questions.length;
  session.questionPromptIds = [];

  for (let i = 0; i < total; i++) {
    const q = questions[i];
    if (q.options && q.options.length > 0 && session.sendButtonMessage) {
      // Build button array from options
      const buttons = q.options.map((opt, idx) => {
        const label = typeof opt.label === 'string' ? opt.label : typeof opt === 'string' ? opt : String(opt);
        const letter = String.fromCharCode(65 + idx);
        return {
          id: `opt_${letter.toLowerCase()}`,
          label: label,
          value: label,
        };
      });

      const prefix = total > 1 ? `Question ${i + 1}/${total}` : '';
      const prompt = prefix
        ? (q.header ? `${prefix} — ${q.header}\n\n${q.question}` : `${prefix}\n\n${q.question}`)
        : (q.header ? `${q.header}\n\n${q.question}` : q.question);

      const mode = q.multiSelect ? 'pick_many' : 'pick_one';
      console.log(`[BUTTONS] sendAllQuestions: q.multiSelect=${q.multiSelect}, mode=${mode}`);
      const promptId = randomUUID();
      (session.questionPromptIds ||= []).push(promptId);
      (session.questionPromptCards ||= new Map()).set(promptId, { seq: null, superseded: false });
      session.sendButtonMessage(prompt, buttons, mode, {
        question: prompt, options: buttons, mode, prompt_id: promptId,
      });
    } else if (session.sendCallback) {
      session.sendCallback(formatQuestion(q, i, total));
    }
  }
}

// The answer arrived as a journal prompt_reply or plain text event, so the
// journal already has the user's own row for it and nothing is mirrored back.
// causes: what the answer is (the user's message, lib/turn-cause.js), for
// the turn it starts or joins — the same as for any other send.
function submitAnswer(session, answerText, { causes = null, note = null } = {}) {
  session.waitingForAnswer = null;
  session.pendingQuestions = null;
  session.currentQuestionIndex = 0;
  session.questionAnswers = [];
  for (const promptId of session.questionPromptIds || []) session.questionPromptCards?.delete(promptId);
  session.questionPromptIds = [];

  // AskUserQuestion is auto-rejected (print sessions disallow the tool), so
  // the answer goes in as a regular user message. waitingForAnswer is only
  // ever 'text-reply' or null.
  sendTextToSession(session, answerText, { skipJournalMirror: true, causes, note });
}

function resolveQuestionAnswer(session, text) {
  const q = session.pendingQuestions[session.currentQuestionIndex];
  const trimmed = text.trim();

  if (q.options && q.options.length > 0) {
    // Try letter (A, B, C...)
    const upper = trimmed.toUpperCase();
    if (upper.length === 1 && upper >= 'A' && upper <= 'Z') {
      const idx = upper.charCodeAt(0) - 65;
      if (idx < q.options.length) {
        const opt = q.options[idx];
        return typeof opt.label === 'string' ? opt.label : String(opt);
      }
    }

    // Try number (1, 2, 3...)
    const num = parseInt(trimmed, 10);
    if (!isNaN(num) && num >= 1 && num <= q.options.length) {
      const opt = q.options[num - 1];
      return typeof opt.label === 'string' ? opt.label : String(opt);
    }
  }

  // Custom text answer
  return trimmed;
}

// --- Claude Event Handler ---

// Construct + wire a session's subagent watcher and its child-convo tracker.
// The tracker publishes each discovered subagent as its own child conversation
// (parent_convo_id = this session's convo) and routes the subagent's output
// there; getParentConvoId resolves lazily so agent-switching (which changes
// journalConvoId) is followed. Called from every spawn path (print eager,
// iv-mode, and the lazy print-mode construction in handleClaudeEvent).
function setupSubagentWatcher(session, workdir, sessionId) {
  setupCodexWatcherForSession(session, workdir, sessionId, {
    publisher: journalPublisher,
    liveSessions: sessions,
    // Evaluate the activation guard against the session's env (shim on PATH),
    // not the bridge's — the deployed producer lives on the session PATH.
    watcherDependencies: { env: session.codexSpawnEnv || process.env },
  });
  session.subagentConvos = createSubagentConvoTracker({
    publisher: journalPublisher,
    getParentConvoId: () => journalConvoIdFor(session),
    // The parent's settled window (alias, id and gauge) and its model: a
    // same-family child inherits the window (lib/session-status.js
    // subagentContextWindow).
    getParentModel: () => session.currentModel || session.initData?.model,
    getParentWindow: () => contextWindowForSession(session),
    runningStore: subagentRunningStore,
    // A finished child's transcript stops being polled after a grace period.
    onChildFinished: agentId => session.subagentWatcher?.noteAgentFinished(agentId),
    log: console,
  });
  session.subagentWatcher = new SubagentWatcher({ workdir, sessionId });
  session.subagentWatcher.on('subagent-start', payload => handleSubagentStart(session, payload));
  session.subagentWatcher.on('subagent-event', payload => handleSubagentEvent(session, payload));
  // Workflow-tool agents settle one by one from the run's journal.
  session.subagentWatcher.on('subagent-done', ({ agentId }) => session.subagentConvos?.finishAgent(agentId));
  session.subagentWatcher.snapshot();
}

// Stop a session's subagent watcher and settle its children. finishAll marks
// any still-running child 'done' (the "transcript closes" completion signal and
// the catch-all for a subagent whose Task tool_result was never paired) before
// the tracker is dropped.
function teardownSubagentTracking(session) {
  if (session.codexWatcher) {
    session.codexWatcher.stop().catch(() => {});
    session.codexWatcher = null;
  }
  // Use the same visualization gate as watcher setup, even if setup failed.
  // Remove once per session object, and never while another live session
  // owns the same id: teardown runs again from the old process's close event,
  // which can land after a resume has recreated the sink.
  const vizEnv = session.codexSpawnEnv || process.env;
  if (vizEnv.MATRON_CODEX_VIZ === '1' && session.claudeSessionId && !session._codexSinkRemoved) {
    session._codexSinkRemoved = true;
    const resumed = [...sessions.values()].some(
      (other) => other !== session && other.alive !== false && other.claudeSessionId === session.claudeSessionId);
    if (!resumed) removeCodexSinkForSession(session.claudeSessionId);
  }
  if (session.subagentConvos) {
    session.subagentConvos.finishAll();
    session.subagentConvos = null;
  }
  if (session.subagentWatcher) {
    session.subagentWatcher.stop().catch(() => {});
    session.subagentWatcher = null;
  }
}

// Reconcile stranded `running` subagent child convos. A child is a
// ghost when it is persisted `running` (subagentRunningStore) but no LIVE
// session currently owns its parent convo — i.e. the parent is TERMINAL: the
// bridge restarted and the parent's claude process died with the old bridge, or
// the parent stream was lost. At startup the live `sessions` map is empty, so
// every persisted running child reconciles; on a transient WS reconnect only
// genuinely orphaned children do (a still-live coordinator parent keeps its
// children running — see selectStrandedChildren).
//
// Reconciles purely from PERSISTED state, never from watcher re-discovery:
// subagent-watcher.snapshot() marks the already-complete agent-*.jsonl "seen",
// so completed children are never re-found and finish() never re-fires. The
// published frame (convo_upsert, session_state: done) is byte-identical to the
// live finish() transition, so web clients update the card the same way; here it
// rides upsertConvoBestEffort, the established reconnect-repair fan-out path.
function reconcileStrandedSubagents(reason = 'startup') {
  if (!JOURNAL_ENABLED) return;
  let entries;
  try {
    entries = subagentRunningStore.list();
  } catch (e) {
    console.warn(`[subagent-reconcile] list failed: ${e.message}`);
    return;
  }
  if (!entries.length) return;

  // Parent convo ids currently owned by a live session — do NOT retire their
  // children (a coordinator parent legitimately stays running).
  const liveParents = new Set();
  for (const session of sessions.values()) {
    if (!session?.alive) continue;
    const convoId = journalConvoIdFor(session);
    if (convoId) liveParents.add(convoId);
  }

  const { stranded, malformed } = selectStrandedChildren(entries, liveParents);
  // Join each stranded id back to its persisted entry so the repair frame can
  // carry the child's parentConvoId. Reconcile runs precisely when the original
  // `running` upsert may never have been delivered (SIGKILL before flush, socket
  // down at mint, queue-overflow eviction) — so the journal row may not exist
  // yet. `convo_upsert` on an unknown id INSERTs, and parent_convo_id is written
  // ONLY in the INSERT branch (immutable thereafter): omitting it here would mint
  // a permanent untitled ROOT orphan that loses the child push exemption and is
  // un-relinkable. selectStrandedChildren already validated provenance, so every
  // stranded id has a joinable entry with a parentConvoId. Safe in the normal
  // (row-exists) case too: the journal's UPDATE path never rewrites parentage.
  const repairFrames = strandedRepairFrames(entries, stranded);
  let published = 0;
  for (const { childConvoId, parentConvoId } of repairFrames) {
    const addedAt = entries.find((entry) => entry.childConvoId === childConvoId)?.addedAt;
    try {
      // Publish `done` and drop the store record ONLY on confirmed delivery
      // a capacity-rejected best-effort send or a
      // crash before the socket flushes must leave the record in place so the
      // next startup/reconnect reconcile retries — never erase the write-ahead
      // record on an unconfirmed send. Re-publishing `done` is idempotent
      // server-side.
      journalPublisher.upsertConvoBestEffort(
        childConvoId,
        {
          sessionState: 'done',
          parentConvoId,
          agentKind: childConvoId.startsWith(`${parentConvoId}:sub:codex-`) ? 'codex' : 'claude',
        },
        { onDelivered: () => {
          // A child resumed after this repair was queued has a newer record
          // (add with incarnation: true); the older repair must not erase it.
          const current = subagentRunningStore.list().find((entry) => entry.childConvoId === childConvoId);
          if (current && current.addedAt === addedAt) subagentRunningStore.remove(childConvoId);
        } },
      );
      published += 1;
    } catch (e) {
      console.warn(`[subagent-reconcile] failed for ${childConvoId}: ${e.message}`);
    }
  }
  if (published) {
    console.log(`[subagent-reconcile] ${reason}: publishing done for ${published} stranded subagent child convo(s)`);
  }
  if (malformed.length) {
    // Fail-closed: records with no validated parent provenance are
    // left running rather than terminally mutated. Surface them — they only
    // arise from corruption / schema drift and warrant inspection.
    console.warn(`[subagent-reconcile] ${reason}: ${malformed.length} malformed running record(s) with no parent convo — left untouched: ${malformed.join(', ')}`);
  }
}

// Watcher discovery: publish the child convo (running, linked to the parent,
// titled from the sidecar meta) the instant the subagent's transcript appears,
// even before it emits any event.
function handleSubagentStart(session, { agentId, label, agentType, workflowRunId, workflowPhase }) {
  if (!session || !session.subagentConvos) return;
  session.subagentConvos.discover(agentId, { label, agentType, workflowRunId, workflowPhase });
}

function handleSubagentEvent(session, { agentId, label, agentType, workflowRunId, workflowPhase, event }) {
  if (!session || !session.alive) return;
  if (!event || !event.message) return;
  const content = event.message.content;
  if (!Array.isArray(content)) return;
  if (!session.subagentConvos) return;

  // Ensure the child convo exists, refresh its title, and publish the
  // per-subagent status (model/context from THIS subagent's own event). The
  // returned child carries the convo id every publish below routes to.
  const child = session.subagentConvos.onEvent(agentId, { label, agentType, workflowRunId, workflowPhase, event });
  if (!child) return;
  const convoId = child.convoId;

  if (event.type === 'assistant') {
    // Subagent transcripts write each reasoning message as its own event with
    // its own messageId; we post all of them (see the on-disk note in
    // lib/subagent-watcher.js) — short subagents sometimes never emit end_turn.
    const textParts = content.filter(b => b.type === 'text' && b.text).map(b => b.text);
    if (textParts.length > 0) {
      const text = textParts.join('').trim();
      const isFiller = textParts.length === 1 && /^\s*No response requested\.?\s*$/.test(textParts[0]);
      if (text && !isFiller) {
        // Route to the child convo, no 🔀[label] prefix (spec PR B: drop the
        // parent-prefixed path). splitMessage keeps a long dump under the cap.
        for (const chunk of splitMessage(claudePublish.text(text))) {
          journalPublisher.publishText(convoId, { body: chunk, from: 'assistant', ...messageModel(child.model) });
        }
        session.lastActivityAt = Date.now();
      }
    }

    for (const block of content) {
      if (block.type !== 'tool_use' || isDocsTool(block.name)) continue;
      // A subagent spawning its own subagent: trigger another discovery burst
      // so the nested agent-<id>.jsonl gets a tail. nested:true keeps this
      // Task's id OUT of the parent FIFO — its tool_result lands in this
      // subagent's transcript, never the parent stream, so pairing it would
      // only skew siblings' task_refs and done-marking (see subagent-convos).
      // One-level watcher architecture — the nested agent attaches as a
      // direct child of this parent session (see the PR notes on nesting).
      if ((block.name === 'Task' || block.name === 'Agent') && session.subagentWatcher) {
        session.subagentConvos.noteTaskStarted(block.id, { nested: true });
        session.subagentWatcher.notifyTaskStarted();
      }
      if ((block.name === 'Edit' || block.name === 'Write' || block.name === 'MultiEdit')
          && block.input?.file_path) {
        publishEditDiffToConvo(session, convoId, block.name, block.input);
        session.lastActivityAt = Date.now();
        continue;
      }
      const { body, step } = claudePublish.tool(block.name, block.input || {});
      if (!body) continue;
      // `step` is the same call as data (lib/subagent-tool-format.js): clients
      // read it for the plain-English activity line; older clients ignore it
      // and render the body exactly as before.
      journalPublisher.publishText(convoId, { body, from: 'assistant', ...(step ? { step } : {}) });
      session.lastActivityAt = Date.now();
    }
  }
}

function handleClaudeEvent(session, event) {
  // Progress touch for restart carry-on. This is the single per-event entry
  // point for BOTH print mode (stdout stream-json) and iv mode (iv.on('event')
  // → here), so it is where "the turn is still making progress" is known.
  // Before the sidechain guard on purpose: a subagent's events are still this
  // turn working. The store debounces to once a minute and no-ops when no
  // marker exists, so this is cheap on every event.
  inflightMarker.touch(journalConvoIdFor(session));

  // A subagent's event riding the parent's stdout (parent_tool_use_id /
  // isSidechain) is NOT the parent's: its text/tool_use/tool_result belong to
  // the child conversation, and the subagent watcher already routes them
  // there from the agent transcript (handleSubagentEvent). Letting them
  // through here published every subagent narration into the parent convo as
  // regular assistant text (2026-07-15 live dupe), pushed subagent tool
  // indicators/diffs at the parent, and let a subagent's own Task tool_use
  // pollute the parent FIFO. Skip them wholesale — the model/context guards
  // that used to be the only defense (modelFromEvent,
  // contextTokensFromAssistantEvent) stay as belt-and-braces.
  if (isSidechainEvent(event)) return;

  // Only inspect structured API errors and turn results, never ordinary
  // assistant prose (which may itself discuss login errors).
  if (event.type === 'assistant' && event.isApiErrorMessage === true) {
    const content = event.message?.content;
    const text = Array.isArray(content) ? content.filter(b => b.type === 'text').map(b => b.text).join(' ') : content;
    const kind = classifyClaudeAuthText(text);
    if (kind) claudeLogin.fail(kind);
  } else if (event.type === 'result') {
    if (event.is_error) {
      const kind = classifyClaudeAuthText([event.result, ...(event.errors || [])].join(' '));
      if (kind) claudeLogin.fail(kind);
    } else claudeLogin.ok();
  }

  // Agent output with no turn on the session is a turn the bridge did not
  // start: the harness runs one by itself (after a background task's
  // notification, a scheduled wakeup). What prompted it is unknown, so it is
  // counted as `other` (lib/turn-cause.js) — and a message sent while it runs
  // merges into it instead of beginning a fresh, cleaner-looking turn. The
  // result event (or onTurnEnd) ends it like any other. The CLI opens such a
  // turn with system/init well before its first output, so the turn starts
  // there: a message another person sends in that gap must wait for the
  // turn's result rather than be written under it (the CLI queues it as the
  // next turn, and the result would end the foreign turn before it runs).
  if (!session.busy && !session.currentTurn && (event.type === 'assistant' || event.type === 'stream_event'
    || (event.type === 'system' && event.subtype === 'init'))) {
    beginTurn(session, [plainCause('other')]);
  }
  // The journal hears about such a turn once it produces output: without this
  // the row stayed 'waiting' while the agent worked (a 10-minute Bash after a
  // background task finished showed no working state at all). Print mode
  // only, where the turn's `result` event is certain to publish 'waiting'
  // again; busy is left alone, so input routing is unchanged. Once per turn:
  // the latch already reads 'running' after the first output.
  if (harnessTurnOutput(session, event) && sessionStateLatch.latched(session)?.state !== 'running') {
    journalSessionState(session, 'running', { harness: true });
    journalActivity(session, 'thinking');
  }

  // Capture the current model from any event that carries message.model.
  // This is the reliable source in iv-mode, where the system/init event (and
  // thus session.initData.model) never arrives.
  const capturedModel = modelFromEvent(event);
  if (capturedModel) {
    session.currentModel = capturedModel;
  }

  // Capture session ID from any event that carries it. Claude sessions
  // pre-assign their id at spawn (planSessionIdentity), so for them this is
  // a defensive fallback; it still does real work for sessions whose id is
  // only learned from the stream.
  if (event.session_id && !session.claudeSessionId) {
    session.claudeSessionId = event.session_id;
    if (!session.journalConvoId) session.journalConvoId = event.session_id;
    persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId);
    console.log(`Captured session ID for room ${session.roomId}: ${session.claudeSessionId}`);
    journalFlushForSession(session);
  }
  // #136 / PR #151: mark the native session confirmed the first time an event
  // proves the transcript exists on disk. NOT any session_id event: `system`
  // events (init, hook_started/hook_response) fire at spawn BEFORE Claude has
  // written anything — confirming off those let a zero-turn chat pass the
  // mode-switch gate and /logout crash-looped on `claude --resume` of a
  // transcript that was never written. Only turn-bearing events count (see
  // eventConfirmsSession). A session that never runs a turn stays
  // unconfirmed, so restarts respawn it with --session-id (same id, fresh)
  // instead of --resume.
  if (eventConfirmsSession(event)) session._sessionConfirmed = true;

  // Lazy-construct subagent watcher once we know the session id. All claude
  // spawn paths pre-assign the id and build the watcher eagerly now, so this
  // is a safety net for any session whose id arrived late. Decoupled from
  // the id-capture block above so future refactors can't silently lose the
  // watcher on either spawn path.
  if (session.claudeSessionId && !session.subagentWatcher) {
    setupSubagentWatcher(session, session.workdir, session.claudeSessionId);
  }

  // Re-home the subagent watcher when the session changes cwd mid-flight
  // (EnterWorktree). Stream events carry the live cwd; act only on a change.
  if (session.subagentWatcher && typeof event.cwd === 'string' && event.cwd
      && event.cwd !== session._lastWatcherCwd) {
    session._lastWatcherCwd = event.cwd;
    if (session.subagentWatcher.repoint(event.cwd)) {
      console.log(`[subagent-rehome] room ${session.roomId}: moved to ${event.cwd}; re-pointed subagent watcher`);
    }
  }

  // Workflow-tool runs: the Workflow tool_use, its launch tool_result (run id)
  // and the run's task_notification drive per-run discovery of
  // subagents/workflows/<runId>/ agents. One seam; the routing lives in
  // lib/subagent-watcher.js where it is tested with real event shapes.
  routeWorkflowStreamEvent(session.subagentWatcher, event);

  // Log all event types for plan mode debugging
  if (event.type) {
    const extras = [];
    if (event.permission_denials?.length) extras.push(`denials=${JSON.stringify(event.permission_denials.map(d => d.tool_name))}`);
    if (event.subtype) extras.push(`subtype=${event.subtype}`);
    debug(`[PLAN-DEBUG] Event type=${event.type}${extras.length ? ' | ' + extras.join(' | ') : ''}`);
  }

  switch (event.type) {
    case 'rate_limit_event':
      receiveClaudeLimits(event);
      break;
    case 'assistant': {
      if (claudeLoginConfirmed(event)) claudeLogin.ok();
      // Track the context gauge from each parent assistant event's usage —
      // the last one standing when the turn ends is the final request's
      // footprint, which is what the header should show. The result event's
      // own usage is deliberately NOT used: it's cumulative across all the
      // turn's API calls (see lib/session-status.js), which is how the gauge
      // once read 2m/1m.
      // Usage-limit stall (spec 2026-09-29 coordinator session control §3):
      // the record Claude writes when the account meter is exhausted ends
      // the turn with nothing else, so every parent assistant record either
      // sets or clears the flag. The reset time is read from the shared
      // limits cache at the moment of the stall (the meter that just
      // filled); published at once so the roster shows the stall without
      // waiting for a turn end that may not come.
      // Per-turn token use by model, from each API message's own usage. The
      // result event's modelUsage is cumulative for the whole session (even
      // across resumes), so it can't be sent as one turn's use.
      noteAssistantUsage(session, event);
      const stall = stallFromAssistantEvent(event);
      const assistantCtxTokens = contextTokensFromAssistantEvent(event);
      if (stall) {
        // The error record's own model is a placeholder; the session's
        // current model is the one that hit the limit. `since` is the first
        // stall, not the latest retry while still limited.
        const wasForeign = session._stall?.foreign === true;
        session._stall = {
          ...stall,
          model: stall.model || session.currentModel || undefined,
          since: session._stall?.since ?? Date.now(),
          resets_at: stallResetsAt(usageLimitsCache.lines),
          // Whose turn hit the limit: one another person started is never
          // carried on by itself (below, and the re-arm after the refresh).
          foreign: Boolean(session.foreignTurn),
        };
        journalStatus(session);
        if (session.foreignTurn) {
          // The carry-on would run as an ordinary turn of the user's own,
          // with that person's request still pending in it. The user decides,
          // so any carry-on armed earlier (a Coordinator's message included)
          // is dropped too.
          if (session._autoResume) {
            session._autoResume = null;
            persistControlState(session);
          }
          if (!wasForeign) {
            postControlNotice(session, `⏸ A turn ${peerField(session.foreignTurn.person, PEER_NAME_MAX)} started stopped at the usage limit. It will not be carried on automatically; send a message here when you want this session to continue.`);
          }
        } else if (stall.kind === 'bad_model') {
          // §4: one automatic recovery — default model, then carry on.
          recoverBadModel(session);
        } else {
          // §4: the bridge carries the session on by itself once the meter
          // resets (armFromStall keeps a Coordinator's message for the same
          // stall). Re-armed below when the forced refresh brings the real
          // reset time.
          session._autoResume = armFromStall(session._stall, session._autoResume, Date.now(), session._autoResumeRetries || 0);
          if (session._autoResume?.retry) session._autoResumeRetries = session._autoResume.retry;
          persistControlState(session);
        }
        // The cached meters predate the stall by definition — fetch fresh
        // ones past the cache TTL and republish once the reset time is known.
        // Already gone when a switch off an unavailable model lifted it above.
        const since = session._stall?.since;
        const refresh = refreshUsageLimitsAfterStall(session.workdir || DEFAULT_WORKDIR);
        if (refresh) {
          // Until it is decided the slot's time may be the old one, so the
          // sweep leaves the slot alone. Of two reads, the later one decides.
          const decision = {};
          session._stallDecision = decision;
          refresh.then((updated) => {
            // A real answer may have ended this stall and a later one begun.
            // That one has its own read to decide on.
            // So does a repeat of this stall, which keeps `since`.
            if (!updated || !session.alive || !session._stall || session._stall.since !== since || session._stallDecision !== decision) return;
            session._stall.resets_at = stallResetsAt(usageLimitsCache.lines);
            if (session._stall.kind === 'usage_limit' && !session._stall.foreign) {
              session._autoResume = armFromStall(session._stall, session._autoResume, Date.now(), session._autoResumeRetries || 0);
              if (session._autoResume?.retry) session._autoResumeRetries = session._autoResume.retry;
              persistControlState(session);
            }
            journalStatus(session);
            // Decided on these fresh meters, after the carry-on is armed: a
            // switch brings it forward, no switch leaves it for the reset.
            if (session._stall.kind === 'usage_limit') switchFableStall(session);
          }).finally(() => {
            if (session._stallDecision === decision) session._stallDecision = null;
          });
        }
      } else if (assistantCtxTokens) {
        // Only a record with real usage — an answer the API accepted, which
        // proves the limit has lifted — clears a stall. A stall record has
        // zero usage, and so does anything synthetic; a restored stall on a
        // resumed session therefore survives until Claude really answers
        // (a resume-time filler that reaches the API counts, because it
        // could only have been served past the limit).
        session._stall = null;
        if (session._autoResume || session._badModelRecovered || session._fableStallSwitched || session._autoResumeRetries) {
          session._autoResume = null;
          session._badModelRecovered = false;
          session._fableStallSwitched = false;
          session._autoResumeRetries = 0;
          persistControlState(session);
        }
      }
      if (assistantCtxTokens) {
        session._lastContextTokens = assistantCtxTokens;
        // Live header: repaint mid-turn so a long tool-heavy turn doesn't
        // leave the gauge stale until its result event — wall-clock
        // throttled (see statusRepaintDue) because assistant events can
        // arrive in bursts. Serves BOTH modes: iv transcript events route
        // through this same handler.
        if (statusRepaintDue(session._statusPublishedAt, Date.now())) journalStatus(session);
      }

      const content = event.message?.content;
      if (!Array.isArray(content)) break;

      // Claude emits `assistant` after a content block is complete, in both
      // stream-json and the interactive transcript. stop_reason can still be
      // null: it describes the API message, not this block's completeness.
      // Actual partial text arrives as `stream_event`, which we do not publish.
      // Interrupted blocks are the exception: stdout and transcripts carry
      // different explicit abort flags. Their text must stay withheld even if
      // the following result repeats it without those flags.
      const isAborted = event.aborted === true || event.isAbortedMidStream === true;
      const messageId = event.message?.id;

      let textParts = content.filter(b => b.type === 'text' && b.text).map(b => b.text);
      // An expired login: say what to do instead of posting the raw error.
      if (loginExpiredFromAssistantEvent(event)) {
        claudeLogin.fail(classifyClaudeAuthText(textParts[0]));
        const line = noteLoginExpired(session, messageId ?? Symbol('login-card'));
        textParts = line ? [line] : [];
      }
      // Suppress claude's "No response requested." filler. It's emitted in
      // response to internal synthetic prompts (e.g. resume-time nudges)
      // and is just noise in the chat. Suppress only the text — fall
      // through to the tool_use loop below so any concurrent tool calls
      // (Task/AskUserQuestion/etc.) still get handled.
      const isFiller = textParts.length === 1 && /^\s*No response requested\.?\s*$/.test(textParts[0]);
      if (isFiller) {
        debug('Suppressing "No response requested." filler');
      }

      if (!isFiller && textParts.length > 0) {
        // Separate completed blocks can share a message id. Publish the prior
        // block instead of treating the new one as a cumulative replacement.
        if (session.responseBuffer.trim() && !session.waitingForAnswer) {
          flushResponse(session);
        }
        session.responseBuffer = session.waitingForAnswer ? '' : textParts.join('');
        session._responseIsPartial = isAborted && Boolean(session.responseBuffer);
        session._responseModel = sessionMessageModel(session);

        // iv-mode: flush this assistant chunk NOW rather than waiting for
        // /turn-end. Two reasons: (1) the Stop hook races the transcript
        // flush so onTurnEnd is unreliable as a flush trigger; (2) claude
        // emits intermediate commentary with stop_reason=tool_use while
        // chaining tool calls — those messages would otherwise sit in the
        // buffer forever, giving the user a stuck "typing…" indicator and
        // no visible progress. Print-mode keeps its existing accumulate-
        // and-flush-on-result flow.
        if (session.iv && session.responseBuffer.trim() && !session.waitingForAnswer) {
          // If this assistant text is the prose we already surfaced as a
          // preamble (before an AskUserQuestion), drop the post-answer
          // duplicate instead of flushing it again. Only fires for a complete
          // pre-answer capture (see handleInteractivePrompt).
          const matchesPreamble = session._suppressPreambleText &&
            preambleMatchesText(session._suppressPreambleText, session.responseBuffer);
          // Either way, retire the suppression flag after this first post-set
          // assistant flush — it's either the duplicate (drop it) or proof the
          // duplicate isn't coming (don't leave it armed into later turns).
          if (session._suppressPreambleText) {
            session._suppressPreambleText = null;
            if (session.suppressPreambleTimer) { clearTimeout(session.suppressPreambleTimer); session.suppressPreambleTimer = null; }
          }
          if (matchesPreamble) {
            debug('Suppressing post-answer duplicate of surfaced preamble');
            session.responseBuffer = '';
            session._responseModel = undefined;
          } else {
            flushResponse(session);
          }
          // Clear the prompt detector buffer after flushing an assistant
          // response so numbered lists in the response text don't trigger
          // false-positive prompt detections during the post-response idle.
          session.iv.detector.reset();
        }
      }

      for (const block of content) {
        if (block.type !== 'tool_use') continue;

        if (session.responseBuffer.trim() && !session.waitingForAnswer) {
          flushResponse(session);
        }

        const toolName = block.name;
        if (isDocsTool(toolName)) continue;
        const input = block.input || {};

        // Arm the slow-tool notice for this call. Print-mode stream only
        // (iv-mode replays transcripts on its own clock); idempotent across
        // the partial/final replays of the same content block.
        if (!session.iv) session.slowToolNotices?.toolStarted(block.id, toolName, input.description, slowToolFilePath(toolName, input));

        if (toolName === 'ExitPlanMode' && !session.iv) {
          // Print-mode only: stash the tool_use_id so a "build" reply can
          // emit the matching tool_result later. iv-mode handles approval
          // through claude's own TUI confirmation prompt instead.
          debug(`[PLAN-DEBUG] Tool call: ExitPlanMode | block.id: ${block.id} | input keys: ${Object.keys(input).join(',')}`);
          session.pendingPlanDenialId = block.id;
          if (session.claudeSessionId) {
            persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { pendingPlanDenialId: block.id });
          }
        }
        if (toolName === 'EnterPlanMode') {
          debug(`[PLAN-DEBUG] Tool call: EnterPlanMode | block.id: ${block.id}`);
        }

        if (toolName === 'AskUserQuestion') {
          debug(`AskUserQuestion tool_use block.id=${block.id}, waitingForAnswer=${session.waitingForAnswer}, input keys=${Object.keys(input).join(',')}`);
          // iv-mode: the AskUserQuestion menu renders in the TUI and is surfaced
          // + answered via the PromptDetector path (handleInteractivePrompt +
          // respondToPrompt keystrokes). Surfacing it again here as buttons
          // would duplicate the prompt, and the button answer would route via
          // sendTextToSession (a regular message), which can't drive the open
          // menu. So this transcript→buttons path is print-mode only — matching
          // the sibling tool_result flow (see resolveQuestionAnswer).
          if (session.iv) { debug('iv-mode: AskUserQuestion owned by PTY detector'); continue; }
          if (session.waitingForAnswer) { debug('Skipping AskUserQuestion — already waiting'); continue; }

          const parsed = parseAskUserQuestion(input);
          if (!parsed.questions.length || !parsed.questions[0].question) continue;

          session.responseBuffer = '';
          session._responseModel = undefined;

          session.waitingForAnswer = 'text-reply';
          session.pendingQuestions = parsed.questions;
          session.currentQuestionIndex = 0;
          session.questionAnswers = [];

          if (session.sendCallback) {
            sendAllQuestions(session);
          }
        } else {
          // Collect tool indicator
          let indicator = `🔧 ${toolName}`;
          let isKeyEvent = false;
          // Set when sendLiveOutputEvent has been invoked — the live-output
          // activity already carries the command, so we skip the duplicate
          // `🔧 <cmd>` indicator below.
          let liveOutputSent = false;

          if (toolName === 'Bash' && input.command) {
            // Claude Code's `tool_use` event reports the ORIGINAL command, not
            // the matron-tee-rewritten one (the rewrite is visible only in the
            // later `system.task_started` event). So we don't try to parse the
            // marker out of input.command — instead we predict the log path
            // deterministically from `block.id`, which matches what the hook
            // writes (`<liveLogDir>/matron-cmd-<tool_use_id>.log`). If MATRON_BASH_TEE
            // was disabled at spawn, the file won't exist and the viewer will
            // show its "Output expired" / WS-failed state.
            const displayCommand = claudePublish.text(input.command);
            const liveToolUseId = block.id;
            const liveLogPath = liveLogPathFor(liveToolUseId);

            const cmd = displayCommand.length > 100
              ? displayCommand.slice(0, 100) + '…'
              : displayCommand;
            indicator = `🔧 \`${cmd}\``;
            isKeyEvent = true;

            if (session.showBashOutput) {
              liveOutputStore.register(liveToolUseId, {
                logPath: liveLogPath,
                roomId: session.roomId,
              });
              // Live output rides the journal protocol: one pump per running
              // command tails the tee log and feeds stream_append ephemerals
              // (spec §9). Same skip-if-no-session-id rule as journalActivity:
              // ephemerals replayed late would be stale, so a session whose
              // claudeSessionId isn't known yet just doesn't stream.
              const journalConvoId = journalConvoIdFor(session);
              if (JOURNAL_ENABLED && journalConvoId) {
                // Cap once here so a pathological (~1 MiB) command can't blow
                // past the server's 1 MiB WS payload cap in the offset-0
                // frame's meta; the server truncates meta at 2000 chars
                // itself, so this changes nothing semantically. Display
                // uses keep the untruncated displayCommand.
                const streamCommand = String(displayCommand).slice(0, 2000);
                const pump = createToolStreamPump({
                  deferPublication: true,
                  logPath: liveLogPath,
                  convoId: journalConvoId,
                  messageRef: liveToolUseId,
                  meta: { tool: 'Bash', command: streamCommand },
                  streamAppend: (c, r, off, chunk, meta) =>
                    journalPublisher.streamAppend(c, r, off, chunk, meta),
                });
                const streamRegKey = toolStreamKey(journalConvoId, liveToolUseId);
                // Stop (never finalize — same message_ref, a finalize would
                // collide) any prior pump still registered under this exact
                // key before overwriting the Map entry: Map.set silently
                // replaces without touching what was there before, so an
                // unstopped prior pump would leak its fs.watch handle
                // forever (never reachable again to stop() it).
                toolStreamPumps.get(streamRegKey)?.pump.stop();
                toolStreamPumps.set(streamRegKey, {
                  pump,
                  session,
                  convoId: journalConvoId,
                  command: streamCommand,
                  logPath: liveLogPath,
                  messageRef: liveToolUseId,
                });
                pump.start();
              }
              // Optimistically suppress the synchronous indicator post below;
              // sendLiveOutputEvent (journal-only now — Task 3) always
              // resolves true once it's published the tool activity, so this
              // fallback is effectively dead unless a future failure path is
              // added there, kept as the safety net it always was.
              const fallbackPlain = indicator;
              sendLiveOutputEvent(session, {
                tool_use_id: liveToolUseId,
                command: displayCommand,
              }).then(ok => {
                if (ok) return;
                if (session.sendCallback) {
                  session.sendCallback(fallbackPlain);
                }
              });
              liveOutputSent = true;
            }
          } else if (toolName === 'Read' && input.file_path) {
            indicator = `📖 ${input.file_path}`;
          } else if ((toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit')
                     && input.file_path) {
            // Journal-only: a structured `diff` event
            // replaces the old "✏️ Editing [path](link)" room message —
            // isKeyEvent stays false, so nothing posts to the chat as
            // text. session.toolCalls below still gets this plain line for the
            // turn summary.
            const verb = toolName === 'Write' ? 'Writing' : 'Editing';
            indicator = `✏️ ${verb} ${input.file_path}`;
            publishEditDiff(session, toolName, input, null);
          } else if ((toolName === 'Glob' || toolName === 'Grep') && input.pattern) {
            indicator = `🔍 ${input.pattern}`;
          } else if (toolName === 'WebSearch' && input.query) {
            indicator = `🌐 ${input.query}`;
            isKeyEvent = true;
          } else if (toolName === 'WebFetch' && input.url) {
            indicator = `🌐 ${input.url}`;
          } else if (toolName === 'Task' || toolName === 'Agent') {
            const desc = claudePublish.text(input.description || input.prompt || '').slice(0, 80);
            indicator = `🔀 Subtask: ${desc}`;
            isKeyEvent = true;
            // Trigger the subagent watcher's discovery burst — the new
            // agent-<id>.jsonl file appears within ~100ms of this event — and
            // remember this Task's tool_use_id so the child it spawns can carry
            // it as task_ref (links the parent's Task card to the child convo).
            if (session.subagentWatcher) {
              session.subagentConvos?.noteTaskStarted(block.id);
              session.subagentWatcher.notifyTaskStarted();
            }
          } else if (toolName === 'TodoWrite') {
            const todos = (input.todos || []).map(t => {
              const icon = t.status === 'completed' ? '✅' : t.status === 'in_progress' ? '🔄' : '⬚';
              return `${icon} ${t.content || t.text || ''}`;
            }).join('\n');
            indicator = `📋 Todos:\n${todos}`;
            isKeyEvent = true;
          }

          // When sendLiveOutputEvent already published this Bash call's
          // tool activity (which carries the command), skip the regular
          // `🔧 <command>` indicator.
          if (!liveOutputSent) {
            session.toolCalls.push(indicator);
            if (isKeyEvent && session.sendCallback) {
              session.sendCallback(indicator);
            }
          }
        }
      }
      break;
    }

    case 'result': {
      const models = takeTurnUsage(session);
      if (models.length) journalPublisher.publishUsageTokens({
        convo_id: journalConvoIdFor(session), agent: 'claude',
        turn_id: event.uuid || randomUUID(), ts: Date.now(), models,
        account: getAccountEmail() || undefined,
      });
      if (!event.is_error) claudeLogin.ok();
      // The turn is over however it ended (success, error, interrupt): no
      // tool call is in flight, so no slow-tool notice may survive it.
      session.slowToolNotices?.reset();
      // Handle fatal errors (e.g. failed resume with invalid session ID)
      // first, regardless of mode — iv-mode resumes can also fail and need
      // the crash-restart loop short-circuited (otherwise the exit handler
      // would retry the same invalid session up to 3 times).
      if (event.is_error && event.errors?.length) {
        const noSession = event.errors.some(e => /no conversation found/i.test(e));
        if (noSession) {
          console.log(`Resume failed for room ${session.roomId}: session not found, clearing stale ID`);
          // Clear the marker BEFORE nulling claudeSessionId: journalConvoIdFor
          // falls back to claudeSessionId when journalConvoId is unset, so
          // doing this after the null below would resolve a different (or no)
          // convo id and strand the marker. Every resume path populates
          // journalConvoId today, so the ordering is currently belt-and-braces
          // — but it costs nothing to remove the dependency.
          // A failed resume produces no further agent output for this turn, and
          // the early break below skips the normal turn-end seam, so in print
          // mode nothing else would ever clear this. Leaving it would card a
          // conversation that is over, not interrupted.
          inflightMarker.noteTurnEnd(journalConvoIdFor(session));
          endTurn(session);
          session.claudeSessionId = null;
          session._resumeFailed = true;
          // Clear only this provider's stale native ID. A switched
          // conversation may still have a valid session for the other
          // provider plus the shared transcript and stable journal ID.
          const data = loadPersistedSessions();
          const persisted = data[String(session.roomId)];
          if (persisted?.agentSessions) {
            persisted.sessionId = null;
            persisted.agentSessions = mergeAgentStates(persisted.agentSessions, {
              [session.agent]: { sessionId: null, historyCursor: 0, lastUsed: Date.now() },
            });
            data[String(session.roomId)] = persisted;
          } else {
            delete data[String(session.roomId)];
          }
          savePersistedSessions(data);
          if (session.sendCallback) {
            session.sendCallback('Previous native session not found (expired or deleted). The next message will start this agent fresh; /switch can still return to the other agent.');
          }
          // Reset busy/typing so the session isn't stuck if claude exits 0
          // without our normal result-handling path running. (The inflight
          // marker was already cleared above, before claudeSessionId was
          // nulled.)
          session.busy = false;
          clearPendingInterrupt(session);
          // The process exits after a failed resume: leave unstarted steers to
          // the exit path, which queues them again only if the session respawns.
          endSteerHold(session);
          cancelReplyBackground(session);
          // This early break skips the normal turn-end seam below, so in
          // print mode a /restart parked mid-turn must fire here —
          // otherwise it would sit dormant (or fire surprisingly at the
          // end of some later turn) after the user was told it was
          // waiting. In iv mode, LEAVE the stash parked: this path can run
          // from the Stop hook's /turn-end transcript drain, and onTurnEnd
          // (the authoritative iv seam, which always follows) must find
          // the stash so it skips the queue flush — dispatching here would
          // clear it and let onTurnEnd type queued messages into the
          // session the in-flight restart is about to replace.
          if (!session.iv) dispatchDeferredCommand(session);
          break;
        }
      }
      // Past the error path: in iv-mode `onTurnEnd` is the authoritative
      // turn-end signal (fired by the Stop hook → /turn-end → onTurnEnd).
      // iv-mode transcripts don't emit result events in normal operation;
      // if one slips through it would double-count turnCount, re-flush
      // responseBuffer, re-post tool summaries, re-clear busy/typing, and
      // re-drain queued messages on top of what onTurnEnd already did.
      if (session.iv) {
        debug('Result event arrived for iv-mode session past error path — onTurnEnd handles turn-end; skipping duplicate work.');
        break;
      }

      // Accumulate usage stats
      session.turnCount++;
      const u = event.usage;
      if (u) {
        session.totalUsage.input_tokens += (u.input_tokens || 0);
        session.totalUsage.output_tokens += (u.output_tokens || 0);
        session.totalUsage.cache_read += (u.cache_read_input_tokens || 0);
        session.totalUsage.cache_create += (u.cache_creation_input_tokens || 0);
      }
      if (typeof event.total_cost_usd === 'number') {
        session.totalUsage.cost_usd = event.total_cost_usd;
      }

      // Header status for Matron clients: the context gauge was tracked from
      // this turn's assistant events (see case 'assistant' — result usage is
      // cumulative across the turn's API calls, so it must not feed the
      // gauge), limits from the shared cache. Stream events and the
      // heartbeat own refreshes; a turn end never boots /usage.
      journalStatus(session);

      // Send collected tool calls as one message before the result (only if showWorking)
      if (session.toolCalls.length > 0 && session.showWorking && session.sendCallback) {
        const toolSummary = session.toolCalls.join('\n');
        const chunks = splitMessage(claudePublish.text(toolSummary));
        for (const chunk of chunks) {
          session.sendCallback(chunk);
        }
      }
      session.toolCalls = [];

      // Steer hold, decided FIRST, before anything below can surface a card:
      // when a steered message still waits in the CLI, the CLI runs it next,
      // so a question or plan this turn ended on is superseded (not shown as
      // answerable) and the release below becomes beginHeldSteerTurn.
      const steerHeld = decideSteerHold(session, {
        onStarted: (entry) => commitSteeredMessage(session, entry),
        onDropped: (entries) => settleDroppedSteers(session, entries),
      });
      if (steerHeld) supersedePromptsForSteerHold(session, event);

      if (!session.waitingForAnswer) {
        let text = extractTextContent(event);
        // Print mode's result repeats the error record's text (already
        // swapped in the assistant case); a login error that only arrives
        // here is swapped the same way.
        if (isLoginExpiredText(text)) {
          claudeLogin.fail(classifyClaudeAuthText(text));
          text = noteLoginExpired(session);
        }
        if (text) {
          session.responseBuffer = text;
          session._responseModel = sessionMessageModel(session);
        }
        flushResponse(session);
      } else {
        session.responseBuffer = '';
        session._responseModel = undefined;
      }
      // Retire any streaming overlay the flush above didn't (an interrupted or
      // text-less turn streamed partials but published no durable final
      // message) — no dangling overlay past turn-end. No-op on the normal path
      // (the durable publish already cleared the ref).
      journalStreamClear(session);
      // Held for a steered message's own CLI turn: stay busy through it. The
      // turn record stays too, so the causes merged in when the message was
      // steered still describe the turn the CLI runs for it.
      if (steerHeld) beginHeldSteerTurn(session);
      else {
        session.busy = false;
        // A turn another person started ends here: disarm the gate before
        // anything else (queued input, room flush) can start the next turn.
        foreignSessions.end(session);
        endTurn(session);
        // Authoritative print-mode turn-end seam.
        inflightMarker.noteTurnEnd(journalConvoIdFor(session), { hasWork: true });
        dropBackgroundMarkerWhenNoWork(session);
        clearPendingInterrupt(session);
        // Print-mode's turn-end (this `case 'result':` block is its equivalent
        // of iv-mode's session.onTurnEnd above) — same 'waiting' transition.
        journalSessionState(session, 'waiting');
        journalActivity(session, 'idle');
        maybeSummarizeAtTurnEnd(session);
      }

      // Check for ExitPlanMode permission denial — present Build prompt
      const denials = event.permission_denials || [];
      debug(`[PLAN-DEBUG] Room ${session.roomId} | result event | denials: ${JSON.stringify(denials.map(d => d.tool_name))} | pendingPlan: ${!!session.pendingPlan}`);
      const planDenial = denials.find(d => d.tool_name === 'ExitPlanMode');
      // Never during a steer hold: supersedePromptsForSteerHold already
      // retired this plan, since the CLI runs the steered message next.
      if (planDenial && session.sendCallback && !steerHeld) {
        debug(`[PLAN-DEBUG] ExitPlanMode denial found! tool_use_id: ${planDenial.tool_use_id} | plan length: ${(planDenial.tool_input?.plan || '').length}`);
        const planText = planDenial.tool_input?.plan || '';
        session.pendingPlan = planText;
        session.pendingPlanDenialId = planDenial.tool_use_id;

        const safePlanText = claudePublish.text(planText);
        const planPreview = safePlanText.length > 500
          ? safePlanText.slice(0, 500) + '…'
          : safePlanText;

        const plainPlan = `--- Plan Ready ---\n\n${planPreview}\n\nReply "build" to execute, or send feedback.`;
        session.sendCallback(plainPlan);
        // The card's mirror in the tracker (lib/plan-approval-items.js).
        void planItems.opened(session, safePlanText, { toolUseId: planDenial.tool_use_id });
      }

      // Held for a steered turn: the turn-end work below waits for its result.
      if (steerHeld) break;
      // A /restart parked mid-turn fires now, INSTEAD of the queue flush —
      // the queue (and the roomId-keyed room-delivery inbox) carries into
      // the replacement session; see dispatchDeferredCommand.
      if (dispatchDeferredCommand(session)) break;
      // Send any queued messages now that Claude is free
      let queueDispatched = false;
      if (session.queuedMessages && session.queuedMessages.length > 0 && !session.waitingForAnswer) {
        queueDispatched = flushPendingSessionQueue(session) === true;
      }
      // Coalesced room updates go out AFTER the user's queued input (turn-end
      // seam) — never on top of the turn that flush just dispatched (Task 6
      // review, C1), and never into an open prompt (the composite occupied
      // gate inside maybeFlushRoomDelivery, C2).
      if (!queueDispatched) maybeFlushRoomDelivery(session);

      break;
    }

    case 'system': {
      if (event.subtype === 'init') {
        session.initData = event;
        debug('Captured init data: model=%s, tools=%d, mcp=%d',
          event.model, event.tools?.length, event.mcp_servers?.length);
        // The spawn-time frame (journalSpawnStatus) omits the model when none
        // was explicitly chosen — init is the moment the CLI's actual model
        // becomes known, so repaint here rather than making the header wait
        // for the first turn end. Unthrottled: init fires once per spawn.
        journalStatus(session);
        // The CLI opened this turn: steering may write into it now, and a
        // steer hold was waiting for exactly this (marks the oldest waiting
        // steered message started even on a CLI that never reported it).
        session._turnInitSeen = true;
        noteSteerTurnOpened(session, {
          onStarted: (entry) => {
            // Read by inference only, so what the agent read last is unclear
            // until the CLI reports `started` for it.
            noteInputRead(session, null);
            commitSteeredMessage(session, entry);
          },
        });
        steerQueuedIntoOpenTurn(session);
      } else if (event.subtype === 'compact' || event.subtype === 'context_compaction') {
        // Cooldown: don't send compaction messages more than once per 60s
        const now = Date.now();
        const COMPACT_COOLDOWN_MS = 60_000;
        if (!session.lastCompactCompleteNotify || (now - session.lastCompactCompleteNotify) > COMPACT_COOLDOWN_MS) {
          session.lastCompactCompleteNotify = now;
          if (session.sendCallback) {
            const text = plain('compactDone') ?? '🗜️ Context compacted — conversation history was summarized to free up space';
            session.sendCallback(text, noticeOptions('compact', text, {
              compactEvent: 'compacted', summary: splitLeadingIcon(text).rest,
            }));
          }
        } else {
          debug('Suppressed compaction completion notice (cooldown, last=%dms ago)', now - session.lastCompactCompleteNotify);
        }
      } else if (event.subtype === 'task_started') {
        // Background spawn (Agent tool, run_in_background): the stream hands
        // us the explicit tool_use_id ↔ task_id pairing here — task_id is the
        // watcher's agentId (agent-<task_id>.jsonl). Register it so (a) the
        // FIFO ref can't mis-pair a sibling, (b) the instant launch
        // tool_result doesn't mark the child done, and (c) the child's
        // task_ref survives even when this event beats the watcher's
        // discovery. local_agent only — background Bash task_started events
        // carry no subagent and must not register phantom refs.
        if (event.task_type === 'local_agent' && event.tool_use_id && event.task_id) {
          const startDisposition = session.subagentConvos?.noteBackgroundTaskStarted(event.tool_use_id, event.task_id);
          session.subagentWatcher?.notifyTaskStarted();
          // Gate revive/forceAttach on the start disposition. A
          // REPLAYED task_started for an already-finished run (same-ref replay, or
          // a ref retired by a prior resume) must NOT revive/re-attach — doing so
          // unconditionally flipped a completed child back to a phantom 'running'
          // in every client (and polluted the generation counter that gates
          // resume/completion). Only a genuine start proceeds:
          //   - 'resumed': a finished child restarting under a new tool_use_id.
          //   - 'started-new': a fresh spawn (revive/forceAttach no-op safely) or
          //     a normal start on a live child.
          // 'rejected-replay' and 'ignored' skip both.
          const shouldAttachAndRevive =
            startDisposition === 'resumed' || startDisposition === 'started-new';
          if (shouldAttachAndRevive) {
            // RESUME (SendMessage on an existing agent id): the agent comes back
            // under its ORIGINAL id, so it reuses agent-<task_id>.jsonl — a file
            // snapshot() already marked "seen" and the burst scan will therefore
            // never attach. Nothing is re-created, so there is nothing for the
            // poll to find, and the resumed agent would run to completion with no
            // tail and no card. task_id names the file exactly, so attach it
            // explicitly (EOF-anchored so the earlier run isn't replayed;
            // idempotent; a no-op for a fresh spawn, which keeps the scan path).
            session.subagentWatcher?.forceAttach(event.task_id);
            // ...and un-finish its child convo. Not gated on the forceAttach
            // result: when the agent finished and resumed WITHOUT a bridge restart
            // its tail is still live, so forceAttach no-ops while the child convo
            // is nonetheless sitting at `done`. revive() itself no-ops for an
            // unknown or already-running child. Advance the incarnation counter
            // only for a genuine resume; a 'started-new' revive here is a
            // corrective revival of a first run finished early by the launch
            // tool_result — the SAME incarnation, so generation must not advance
            // or the id-less completion fallback would strand it.
            session.subagentConvos?.revive(event.task_id, {
              incrementGeneration: startDisposition === 'resumed',
            });
          }
        }
      } else if (event.subtype === 'task_notification') {
        // A background task actually finished. For a subagent (Agent tool)
        // this — not the spawning tool_result, which fired at launch — is the
        // completion signal that flips the child convo to 'done'. finish() is
        // a no-op for task_ids that never had a child (background Bash).
        // Pass the notification's tool_use_id so noteTaskCompleted can reject a
        // duplicated/replayed notification for a PRIOR incarnation of a resumed
        // agent: a stale run-N notification must not finish run N+1.
        if (event.task_id) {
          session.subagentConvos?.noteTaskCompleted(event.task_id, event.tool_use_id);
        }
        // The finished task may have been the last background work: re-check
        // now rather than at the next maintenance tick (only for a session
        // holding a lease, and only while idle).
        if (sessionStateLatch.latched(session)?.background) backgroundScanner.schedule(session);
        // Deliberately NOT surfaced in chat: the background task's tool_use
        // (Bash / Agent / Workflow) already renders as a tool-call panel in
        // every client, so a "✅ Task: <summary>" message is pure
        // duplication — and for background Bash the summary is the raw
        // matron-tee wrapper command, an enormous unreadable blob
        // Claude narrates the outcome in its reply;
        // the transcript keeps the event for debugging.
        debug('task_notification suppressed (status=%s): %s',
          event.status, (event.summary || 'unknown').slice(0, 120));
      } else if (event.subtype === 'compact_boundary') {
        // Repaint the header gauge with the post-compact context size the
        // boundary carries — for both manual and auto triggers. Without
        // this, the status frame published at the compact turn's end reuses
        // _lastContextTokens from BEFORE the compaction (the compact run's
        // own result usage is all zeros), so the user compacts and still
        // sees the old near-full gauge.
        const postTokens = postCompactContextTokens(event);
        if (postTokens) {
          session._lastContextTokens = postTokens;
          journalStatus(session);
        }

        // Confirmation carries the fresh gauge when the boundary told us the
        // post-compact size — "compacted to what?" is the question the user
        // actually has.
        const gauge = contextGaugeText(postTokens, session.currentModel || session.initData?.model);
        const doneText = gauge
          ? `✅ Compacted — context now ${gauge}`
          : '✅ Done compacting — context summarized, ready for your next message.';

        // A manual `/compact` finishes here: the transcript writes a
        // compact_boundary marker but — unlike a normal turn — no Stop hook
        // fires, so onTurnEnd (the authoritative iv turn-end signal) never
        // runs and `busy` stays stuck true, wedging every later message into
        // the queue. When we know the operator kicked off this compaction
        // (flag set at /compact dispatch) and the boundary confirms a manual
        // trigger, treat it as the turn-end: clear busy and flush the queue
        // via onTurnEnd. Auto-compactions (trigger='auto') happen mid-turn
        // and MUST NOT clear busy here — their real Stop hook fires when the
        // interrupted turn completes.
        //
        // compactTriggerFrom reads both metadata spellings: print-mode
        // boundaries carry snake_case compact_metadata, and the previous
        // camelCase-only read left trigger undefined there (see
        // postCompactContextTokens).
        const trigger = compactTriggerFrom(event);
        if (session._operatorCompactPending && trigger === 'manual'
            && session.turnCount === session._operatorCompactPendingTurn) {
          session._operatorCompactPending = false;
          if (session._operatorCompactTimer) {
            clearTimeout(session._operatorCompactTimer);
            session._operatorCompactTimer = null;
          }
          const pendingNow = Date.now();
          session._lastManualCompactConfirm = pendingNow;
          session.lastCompactCompleteNotify = pendingNow;
          if (session.sendCallback) {
            session.sendCallback(doneText);
          }
          // onTurnEnd clears busy + typing and flushes any queued messages.
          // Print-mode sessions have no onTurnEnd (no PTY); clear busy directly.
          if (session.iv && typeof session.onTurnEnd === 'function') {
            session.onTurnEnd();
          } else {
            // Retire any still-open streaming overlay before clearing busy —
            // the same "no dangling overlay past turn-end" cleanup the normal
            // `result` turn-end (journalStreamClear above) and iv-mode's
            // onTurnEnd already do. A print-mode turn whose assistant text was
            // still streaming when a manual /compact landed would otherwise
            // leave the overlay open on viewing Matron clients until some later
            // unrelated event cleared it. No-op when nothing was streaming.
            journalStreamClear(session);
            session.busy = false;
            // This branch IS the turn-end for a print-mode session at a manual
            // compact boundary (the iv branch above delegates to onTurnEnd,
            // which clears the marker there).
            inflightMarker.noteTurnEnd(journalConvoIdFor(session), { hasWork: true });
            // endTurn first: the background scan dropBackgroundMarkerWhenNoWork
            // schedules runs only for a session with no turn on it.
            cancelReplyBackground(session);
            endTurn(session);
            dropBackgroundMarkerWhenNoWork(session);
            clearPendingInterrupt(session);
          }
        } else if (trigger === 'manual') {
          // Manual compact with no pending flag armed — the print-mode path
          // (the flag only arms behind isClaudeSlashCommand, which is
          // iv-only), or an iv /compact typed while busy, or a model-invoked
          // /compact mid-turn. No turn-end work needed: print mode's compact
          // run emits its own (all-zero) result event and busy clears there.
          // The only missing piece is the user-facing confirmation — before
          // this branch, a print-mode /compact finished in total chat
          // silence.
          //
          // Deliberately NOT gated on lastCompactCompleteNotify: that field
          // is stamped by the legacy 🗜️ notice and by earlier compactions,
          // and an explicit manual /compact must always confirm (bugbot,
          // PR #125). A short dedicated window absorbs duplicate/replayed
          // boundary events — distinct manual compacts are minutes apart —
          // and stamping the shared field afterwards keeps the generic
          // legacy notice from double-posting the same compaction.
          const now = Date.now();
          const DUP_BOUNDARY_MS = 5_000;
          if (!session._lastManualCompactConfirm || (now - session._lastManualCompactConfirm) > DUP_BOUNDARY_MS) {
            session._lastManualCompactConfirm = now;
            session.lastCompactCompleteNotify = now;
            if (session.sendCallback) {
              session.sendCallback(doneText);
            }
          }
        }
      }
      break;
    }

    case 'stream_event': {
      // Note: context_management.applied_edits in message_delta events fire on
      // routine context trimming (every turn in long sessions), NOT just full
      // compaction. The system event with subtype='compact' already handles
      // actual compaction notifications, so we intentionally skip these here
      // to avoid spamming the chat.
      break;
    }

    case 'user': {
      const userContent = event.message?.content;
      if (Array.isArray(userContent)) {
        for (const block of userContent) {
          // Mark live-output complete on tool_result for any tracked Bash command.
          if (block.type === 'tool_result' && block.tool_use_id) {
            // The call came back — disarm its slow-tool notice (tombstones
            // an untracked id so a late tool_use replay can't re-arm).
            if (!session.iv) session.slowToolNotices?.toolEnded(block.tool_use_id);
            // A Task tool_result means the subagent it spawned has completed —
            // finish that child convo (no-op for every non-Task tool_result).
            session.subagentConvos?.noteTaskResult(block.tool_use_id, { failed: block.is_error === true });
            const entry = liveOutputStore.get(block.tool_use_id);
            // Only pay for the blockText join + three regex scans below when
            // something will actually consume the result: either the
            // liveOutputStore entry (markComplete below) or a still-registered
            // tool-stream pump (stopAndFinalizeToolStream, which no-ops when
            // there's no pump). Otherwise this ran on EVERY tool_result of
            // every tool — O(content) string work discarded whenever both are
            // absent, which is the common case.
            const journalConvoId = journalConvoIdFor(session);
            const pumpRegistered = JOURNAL_ENABLED && journalConvoId
              && toolStreamPumps.has(toolStreamKey(journalConvoId, block.tool_use_id));
            let opts;
            if (entry || pumpRegistered) {
              const blockText = typeof block.content === 'string'
                ? block.content
                : (Array.isArray(block.content)
                    ? block.content.filter(c => c && c.type === 'text').map(c => c.text || '').join('')
                    : '');
              const denied = /permission/i.test(blockText);
              const truncated = blockText.includes('[matron-tee: output truncated');
              const ecMatch = blockText.match(/exit code[: ]+(\d+)/i);
              const exitCode = ecMatch ? parseInt(ecMatch[1], 10) : (block.is_error ? 1 : 0);
              opts = { exitCode, denied, truncated };
            }
            // Unconditional on every tool_result (fast-follow brief Item 4):
            // must NOT sit behind the liveOutputStore lookup below.
            // liveOutputStore entries are TTL-gc'd independently of the
            // toolStreamPumps registry a still-running pump lives in, so
            // gating this call behind `if (entry)` could orphan a pump whose
            // liveOutputStore entry aged out mid-command until the next
            // sweep runs. stopAndFinalizeToolStream itself already no-ops
            // when there's no toolStreamPumps entry for this key or the
            // journal is disabled, so calling it here for every tool_result
            // (Read/Write/Edit included, not just Bash) is safe and cheap.
            // When the derivation above was skipped, opts is undefined and
            // finalizeToolStreamEntry's own defaults (exitCode: null,
            // denied: false, truncated: false) apply — same as today's
            // absent-value defaults.
            stopAndFinalizeToolStream(session, block.tool_use_id, opts);
            if (entry) {
              liveOutputStore.markComplete(block.tool_use_id, opts);
              // The tracked tool that put us in 'tool' just completed and
              // Claude continues — back to 'thinking'. Gated on activity
              // state, NOT session.busy (Bugbot finding #2): iv-mode
              // prompt-answer dispatch (respondToPrompt, raw PTY keystrokes)
              // never sets busy=true, so a turn resumed by answering a
              // prompt would fail a `session.busy` gate here and the
              // indicator would stick on 'tool' — command already
              // finished — until the whole turn ended. Deriving the gate
              // from _journalActivityState instead means: only resurrect
              // 'thinking' if 'tool' is still the latest activity sent (a
              // tool_result arriving after 'result'/onTurnEnd already
              // flipped activity to 'idle' must not resurrect 'thinking'
              // behind that), and never while the session is actively
              // surfacing a prompt to the user.
              const waitingOnPrompt = !!session.pendingInteractivePrompt || !!session.waitingForAnswer;
              if (shouldResumeThinkingAfterTool(session._journalActivityState, waitingOnPrompt)) {
                journalActivity(session, 'thinking');
              }
            }
          }
          if (block.type === 'tool_result' && session.foreignTurn) {
            foreignSessions.onToolResult(session, block).catch(() => {});
          }
          if (block.type === 'tool_result' && block.is_error) {
            debug(`Auto tool_result error: tool_use_id=${block.tool_use_id}`);
          }
        }
      }
      break;
    }

    case 'control_response':
      noteReplyBackgroundResponse(session, event, { log: console.warn });
      applyInterruptAck(session.pendingInterrupt, event);
      break;

    // Progress on a message steered into a running turn (lib/claude-steer.js).
    // Bookkeeping only: never output, unknown uuids ignored.
    case 'command_lifecycle': {
      applySteerLifecycle(session, event, {
        onStarted: (entry) => commitSteeredMessage(session, entry),
        onRead: (entry) => noteInputRead(session, entry.causes),
        // Something was read, and what came last is not known any more.
        onUnclear: () => noteInputRead(session, null),
        onCancelled: (entry) => requeueCancelledSteer(session, entry),
      });
      // A hold whose only waiting message was cancelled has no turn coming.
      if (session._steerHold && !steerPendingTurn(session)) {
        endSteerHold(session);
        releaseStaleSteerHold(session, 'held steered message was cancelled');
      }
      break;
    }

    default:
      break;
  }
}

// --- Text Helpers ---

function extractTextContent(event) {
  if (event.type === 'result' && typeof event.result === 'string') {
    return event.result;
  }

  const content = event.message?.content || event.content;
  if (!content) return '';

  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    return content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('');
  }

  return '';
}

function recordConversationMessage(session, role, text) {
  const normalized = typeof text === 'string' ? text.trim() : '';
  if (!normalized || (role !== 'user' && role !== 'assistant')) return;
  // A turn another person started on Codex runs in a thread of its own: its
  // input and output are not part of the user's conversation, so they do not
  // enter the shared history, move the history cursor, or change what a
  // pending handoff or a later provider switch carries.
  if (session.agent === AGENT_CODEX && session.foreignTurn) return;
  if (!session.chatHistory) session.chatHistory = [];
  session.chatHistory.push({
    role,
    text: normalized,
    ...(role === 'assistant' && session.agent ? { agent: session.agent } : {}),
  });
  // Bounded: the whole history is rewritten into the sessions file below, on
  // every message (lib/chat-history-cap.js).
  const dropped = trimChatHistory(session);
  // Once a message is dispatched to, or emitted by, the active native
  // session, that provider has seen the shared transcript through this item.
  session._agentHistoryCursor = session.chatHistory.length;
  debug(`Added ${role} message to chatHistory, length now: ${session.chatHistory.length}`);
  persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, {
    chatHistory: session.chatHistory,
    // A cut moved the summary cursor; the record must not pair the shorter
    // history with the old one.
    ...(dropped > 0 ? { lastSummaryMsgCount: session.lastSummaryMsgCount || 0 } : {}),
  });
}

function applyPendingAgentHandoff(session, contentBlocks) {
  const pending = session._pendingAgentHandoff;
  if (!pending?.prompt) return { blocks: contentBlocks, pending: null };
  return {
    blocks: prependHandoffPrompt(contentBlocks, pending),
    pending,
  };
}

function commitDispatchedUserTurn(session, historyText, pendingHandoff) {
  if (historyText) recordConversationMessage(session, 'user', historyText);
  if (pendingHandoff && session._pendingAgentHandoff === pendingHandoff) {
    session._pendingAgentHandoff = null;
    session._agentHistoryCursor = session.chatHistory?.length || pendingHandoff.toIndex || 0;
    persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, {
      chatHistory: session.chatHistory || [],
    });
  }
}

// beganTurn: this failing send is the one that began the session's turn
// (sendToSession's beginTurn). Only then is the turn its to end; a reject on
// a session whose turn was already running, or one that only merged into
// it, leaves that turn's causes where they are.
function reportSessionSendFailure(session, message, { restoreJournalState = false, beganTurn = false, preserveRunningTurn = false } = {}) {
  if (!preserveRunningTurn) {
    session.busy = false;
    if (beganTurn) endTurn(session);
    // Some callers (the Codex/iv/stdin dispatch failures in sendToSession) run
    // AFTER session.busy = true, so a marker for this turn already exists. The
    // dispatch failed, so no agent output is coming — clear it or the next boot
    // offers to carry on a turn that never started. A failed steer still has
    // the original turn's output coming, so it must keep that marker and state.
    // So does a message refused before anything started: the marker may be a
    // running turn's, or a background job's on an idle session.
    inflightMarker.noteTurnEnd(journalConvoIdFor(session));
    if (restoreJournalState) {
      journalSessionState(session, 'waiting');
      journalActivity(session, 'idle');
    }
  }
  // Callers use false to decide whether dispatch-dependent work (history,
  // media mirroring, naming) may run. Surface the specific failure here
  // because the journal-only input path has no transport-level fallback.
  if (session.sendCallback) session.sendCallback(message);
  return false;
}

function flushResponse(session) {
  let text = session.responseBuffer.trim();
  const stamp = session._responseModel ?? sessionMessageModel(session);
  session.responseBuffer = '';
  session._responseModel = undefined;

  if (!text) return;
  if (session.agent !== 'codex') {
    text = session._responseIsPartial ? '[Output withheld: incomplete assistant message]' : claudePublish.text(text);
    session._responseIsPartial = false;
  }

  // /context reports get trimmed to their Model/Tokens headline — the full
  // table dump is noise on a phone-sized screen. /context-full (rewritten to
  // /context in sendToSession) arms a one-shot escape hatch, consumed by the
  // NEXT flush whether or not it turned out to be a report: a /context-full
  // whose report never arrived (error, interrupt) must not leave the flag
  // armed for a later, unrelated /context. Chat history and the journal
  // mirror get the same trimmed text the user sees.
  const wantFull = session._contextFullOnce;
  if (wantFull) session._contextFullOnce = false;
  const briefReport = briefContextReport(text);
  if (briefReport && !wantFull) text = briefReport;

  // Track assistant response for topic summarization (strip code blocks)
  const cleanText = text.replace(/```[\s\S]*?```/g, '').trim();
  if (cleanText) {
    recordConversationMessage(session, 'assistant', cleanText);
    // Fallback titling stays on the flush path (names short convos); the
    // LLM summary pass moved to turn-end (maybeSummarizeAtTurnEnd).
    applyFallbackTitle(session, { serverLabel: SERVER_LABEL, updateRoomName, workdir: session.workdir });
  }

  // Arm the durable ref for the very next journal mirror (the first chunk's
  // sendToRoom): the streamed overlay's ref when one is open, so the overlay
  // retires by ref, otherwise a fresh one, so every reply's text event can be
  // pointed at (the summary pass's spoken_ref — see lib/journal-stream.js).
  // Only when a callback will drive sendToRoom synchronously; settleReplyRef
  // below disarms a fresh ref that no text event took, so it cannot leak onto
  // a later, unrelated publish. journalStreamClear (at turn-end) clears any
  // overlay this flush didn't retire.
  const armedReply = armReplyRef(session);

  if (session.sendCallback) {
    const chunks = splitMessage(text);
    // The callback drives sendToRoom synchronously (see armReplyRef above),
    // which tags each chunk's text event with these causes.
    flushingReplyCauses = replyTurnCauses(session);
    try {
      withMessageModel(session, stamp, () => {
        for (const chunk of chunks) {
          session.sendCallback(chunk);
        }
      });
    } finally {
      flushingReplyCauses = null;
    }
  }
  // Remember which ref this reply's text event carried (session._lastReplyRef)
  // for the turn-end summary pass — unless the pass will never see this reply
  // (code only, kept out of chatHistory above).
  settleReplyRef(session, armedReply, { summarised: Boolean(cleanText) });
  // Bump idle clock whenever we have assistant text to flush, regardless
  // of whether a callback is wired. The guard above is about output
  // delivery; the activity timestamp is about session liveness.
  session.lastActivityAt = Date.now();
}

// Whose turn the in-flight marker records (lib/inflight-marker.js): while a
// turn another person started is running, the restricted gate is armed, so
// every send and resume that (re)writes the marker during it names them —
// not only the send that started it. A restart then never carries that turn
// on as the user's own.
function inflightTurnOrigin(session) {
  return { foreignPerson: session.foreignTurn?.person ?? null };
}

// skipJournalMirror: the journal input consumer's routed text has already
// been recorded in the journal (the client's own `send` row) — publishing it
// again here as an agent-sourced echo would duplicate it. Every other caller
// (text the bridge injects itself, which has no other route into the
// journal) leaves this false.
function sendToSession(session, contentBlocks, { skipJournalMirror = false, foreign = false, causes = null, queuedEntries = null } = {}) {
  if (!session.alive || session._autoStopped) return false;
  // The account lock: no turn starts, whatever asked for it (the user, a
  // peer, a reminder, a routine, a carry-on, the bridge itself). Every turn
  // goes through here, so this is the backstop behind the per-path refusals.
  if (accountLock.isLocked()) {
    noticeAccountLocked(journalConvoIdFor(session));
    return false;
  }
  // Backstop for the foreign-turn gate: a turn of the session's own that
  // starts while no turn is running ends any foreign turn a seam missed.
  // Mid-turn input leaves it armed — stricter, never looser. "No turn is
  // running" is the same test sessionOccupiedForForeignTurn uses: busy is
  // false after an unacknowledged interrupt while the turn may still be
  // running, so the open turn record (cleared at its result) counts too.
  if (!foreign && !session.busy && !session.currentTurn && session.foreignTurn) foreignSessions.end(session);
  if (session.codex?.transport === 'app-server' && (session._codexAccountCommandPending || session._codexLoginId)) {
    return reportSessionSendFailure(session, 'Complete Codex sign-in in your browser first. Enter the device code there, then send your message again after Matron confirms. Use /login cancel to cancel.', { preserveRunningTurn: true });
  }
  const nativeCompact = session.codex?.transport === 'app-server' && contentBlocks.length === 1
    && contentBlocks[0]?.type === 'text' && isCompactCommand(contentBlocks[0].text);
  if (nativeCompact && contentBlocks[0].text.trim() !== '/compact') {
    return reportSessionSendFailure(session, 'Native Codex compaction does not accept custom instructions. Use /compact by itself.', { preserveRunningTurn: true });
  }

  const historyText = contentBlocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .filter(Boolean)
    .join('\n\n')
    .trim();
  const journalText = contentBlocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n\n')
    .trim();
  // A turn on this session ends its idle period for the pre-reap handoff
  // (lib/pre-reap-handoff.js) — unless it is the handoff's own status turn
  // or a compaction, which the frozen idle anchor exists to hide.
  notePreReapTurnStart(session, journalText);

  // Interactive PTY input cannot deliver non-text-only turns. Reject before
  // the resume outbox and, crucially, before prepending a pending provider
  // handoff; otherwise the synthetic handoff becomes the only sendable text,
  // is consumed as a standalone turn, and the user's attachment is dropped.
  if (session.iv && !historyText) {
    const nonTextCount = contentBlocks.filter(block => block?.type !== 'text').length;
    const message = nonTextCount > 0
      ? `Can't send ${nonTextCount} non-text attachment(s) in interactive mode yet — PTY input is text-only. Send a text message or switch the session out of iv-mode.`
      : 'Interactive mode needs a text prompt.';
    return reportSessionSendFailure(session, message, { preserveRunningTurn: true });
  }

  // Reject unsupported Codex inputs before changing activity state or
  // journaling them. A false return is important: callers gate chat history,
  // media mirroring, and first-message naming on actual dispatch.
  if (session.agent === AGENT_CODEX && (session.codex?.transport === 'app-server'
    ? !codexInput(contentBlocks).length : (!historyText || !contentBlocksToCodexPrompt(contentBlocks)))) {
    return reportSessionSendFailure(
      session,
      'Codex programmatic mode needs a text prompt or a saved-file path.',
      { preserveRunningTurn: true },
    );
  }

  // A permission dialog the bridge keeps off the chat is waiting on its card.
  // Typing now would land in that dialog, so refuse before anything changes:
  // the turn the dialog belongs to is still running and stays as it is.
  if (session.iv && permissionDialogHidden(session)) {
    return reportSessionSendFailure(session, permissionDialogNotice(session, 'Send your message again after that.'), { preserveRunningTurn: true });
  }

  // The menu is still open while its answer is on its way, so a message typed
  // now could land in it. The turn that asked keeps running.
  if (session.iv && (session._pendingPromptAnswerDelivery || session.iv.answerGoingIn)) {
    return reportSessionSendFailure(session, ANSWER_GOING_IN_NOTICE, { preserveRunningTurn: true });
  }

  // Resume-hold gate: while a just-resumed iv session isn't input-ready yet,
  // buffer outgoing messages instead of typing them into the still-loading
  // TUI. The readiness watcher (startResumeReadyWatcher) flushes them, merged
  // and in order, once claude is idle. See RESUME_READY_* above.
  if (session._awaitingInputReady) {
    // Carry the journal-origin marker WITH the held blocks: the flush in
    // startResumeReadyWatcher re-enters sendToSession long after this call
    // site's skipJournalMirror flag is gone, and journal-originated text must
    // not be re-mirrored on flush (the journal already has the client's own
    // send row for it). The causes travel the same way: the flush starts the
    // turn, long after this call, and merges each held entry's (queueCauses).
    (session._resumeOutbox ||= []).push(tagCauses(skipJournalMirror ? markJournalOrigin(contentBlocks) : contentBlocks, causes));
    session.lastActivityAt = Date.now();
    return true;
  }

  // Busy writes share lifecycle tracking regardless of which queue origin
  // released them; keep the running turn's output and init state intact.
  const steering = CLAUDE_STEER_ENABLED && session.busy && !session.iv && session.agent !== AGENT_CODEX;
  session.lastActivityAt = Date.now();
  if (!steering) {
    session.responseBuffer = '';
    session._responseModel = undefined;
    session.toolCalls = [];
  }
  // causes (lib/turn-cause.js): what started this turn, as the bridge saw
  // it. A turn begins here only when none is on the session; the resume-hold
  // early return above starts nothing. A turn already on the session only
  // ever gains causes (mergeIntoTurn), never has them replaced: an iv prompt
  // seam clears busy but keeps the running turn, so the reply typed into it
  // joins that turn rather than relabelling it, and a "no causes" side counts
  // as `other`. Mid-turn input (busy) adds its causes when it has some.
  const wasBusy = session.busy;
  const beganTurn = beginOrJoinTurn(session, causes);
  session.busy = true;
  if (!steering) {
    // Only a write that starts a turn from idle advances the generation. A busy
    // flush (send now, interrupt magic word) joins the same running turn, and
    // bumping would make an armed interrupt timer look stale.
    if (!wasBusy) bumpTurnGeneration(session);
    inflightMarker.noteTurnStart(journalConvoIdFor(session), session.roomId, inflightTurnOrigin(session));
    journalSessionState(session, 'running');
    journalActivity(session, 'thinking');
  }
  // Mirror Claude input here. Codex input is mirrored below only after its
  // one-process-per-turn adapter confirms that it accepted the dispatch.
  if (!skipJournalMirror && session.agent !== AGENT_CODEX && journalText) {
    journalPublishUserItem(session, 'publishText', { body: journalText, from: 'user' });
  }

  // The provider alone gets the send times. History, mirrors and the retry
  // entries all keep the user's original words.
  const originalBlocks = contentBlocks;
  if (!foreign && !session.foreignTurn) {
    contentBlocks = queuedEntries ? planQueueFlush(queuedEntries, agentBlocks).blocks : agentBlocks(contentBlocks);
  }

  // /context-full is a bridge-only command — claude itself knows only
  // /context. Rewrite it here, the single choke point every input funnels
  // through (journal-routed text, queue flushes), and arm the one-shot flag
  // flushResponse consumes to let the resulting report through untrimmed.
  // Placed after the journal mirror above so the journal records what the user
  // actually typed. Plain /context needs no marking: flushResponse trims any
  // context report by default.
  if (contentBlocks.length === 1 && contentBlocks[0].type === 'text') {
    const nativeContext = contextFullToNative(contentBlocks[0].text);
    if (nativeContext) {
      session._contextFullOnce = true;
      contentBlocks = [{ type: 'text', text: nativeContext }];
    }
  }

  // A turn another person started on Codex runs in a thread of its own: the
  // user's conversation handoff (their private transcript) is not part of it,
  // and stays pending, with its history cursor, for the user's next turn.
  const preparedHandoff = nativeCompact || (foreign && session.agent === AGENT_CODEX)
    ? { blocks: contentBlocks, pending: null } : applyPendingAgentHandoff(session, contentBlocks);
  contentBlocks = preparedHandoff.blocks;

  if (session.agent === AGENT_CODEX) {
    // Native input preserves images; the legacy adapter uses saved-file paths.
    session._codexBuildValue = null;
    // A turn another person started (foreign, with the gate armed by
    // foreignSessions) runs in a thread of its own behind the gate hook.
    const guest = CODEX_FOREIGN_TURNS && foreign && session.foreignTurn && session.codex?.transport === 'app-server' ? codexGuestFor(session) : null;
    // Never on the user's own thread: a foreign turn with no guest thread to
    // run in is refused, whatever the reason there is none.
    if (foreign && !guest) {
      return reportSessionSendFailure(session, 'A turn another person started cannot run on this Codex thread, so it was not started.',
        { restoreJournalState: true, beganTurn });
    }
    const sent = (nativeCompact ? session.codex.compact() : session.codex?.send(contentBlocks, guest ? { guest } : undefined)) === true;
    if (sent) {
      commitDispatchedUserTurn(session, historyText, preparedHandoff.pending);
      if (!skipJournalMirror && journalText) {
        journalPublishUserItem(session, 'publishText', { body: journalText, from: 'user' });
      }
    }
    if (!sent) {
      const detail = session.codex?.lastError?.message || session._codexLastError;
      const message = detail
        ? `Could not start Codex: ${detail}`
        : 'Codex could not accept the message. Try again or restart the session.';
      return reportSessionSendFailure(session, message, { restoreJournalState: true, beganTurn });
    }
    return true;
  }

  if (session.iv) {
    // Interactive mode: type text blocks into the PTY. Non-text content
    // (images, encoded attachments) is not currently supportable via PTY
    // input — log and drop. Phase 6 (post-cutover) will add image handling
    // via a separate channel (probably writing the image bytes to a tmp
    // path and typing a /file reference).
    const nonText = contentBlocks.filter(b => b.type !== 'text');
    if (nonText.length > 0) {
      debug(`iv-mode: dropping ${nonText.length} non-text block(s): ${nonText.map(b => b.type).join(',')}`);
    }
    const text = contentBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
    if (text) {
      if (session.iv.sendText(text) === false) {
        return reportSessionSendFailure(session, 'Interactive session could not accept the message.',
          { restoreJournalState: true, beganTurn });
      }
      commitDispatchedUserTurn(session, historyText, preparedHandoff.pending);
      return true;
    }
    // Defensive fallback: validation above should make this unreachable, but
    // preserve false/handled semantics if a future content rewrite removes
    // all text after activity state has started.
    return reportSessionSendFailure(
      session,
      'Interactive mode needs a text prompt.',
      { restoreJournalState: true, beganTurn },
    );
  }

  // Every turn carries a uuid so the CLI reports command_lifecycle for it:
  // by the time the user steers, the bridge already knows this CLI emits
  // lifecycle events, and the steer hold never has to guess from a race.
  // The turn is not open until the CLI's system/init says so. A turn the CLI
  // started by itself (after a background task's notification) is the one
  // exception: its init already arrived, the session stayed idle, and this
  // write joins that turn. The CLI reports no second init for it, so clearing
  // the flag here would refuse every steer until the turn ended.
  const joinedOpenTurn = !wasBusy && !beganTurn && session._turnInitSeen === true;
  if (!steering && !joinedOpenTurn) session._turnInitSeen = false;
  const uuid = CLAUDE_STEER_ENABLED ? randomUUID() : null;
  // With steering off the line is exactly what it always was.
  const jsonMsg = CLAUDE_STEER_ENABLED
    ? buildSteerLine(contentBlocks, uuid)
    : JSON.stringify({ type: 'user', message: { role: 'user', content: contentBlocks } }) + '\n';
  if (DEBUG) {
    // The log is no place for the user's time zone.
    const logged = JSON.stringify(contentBlocks.map(b => (b.type === 'text' ? { ...b, text: stripSentNotes(b.text) } : b)));
    debug('Sending to stdin:', logged.length > 1000 ? logged.slice(0, 500) + `... [${logged.length} chars total]` : logged);
  }
  if (steering) noteSteerWritten(session, uuid, { blocks: originalBlocks, historyText, causes, queuedEntries });
  try {
    session.proc.stdin.write(jsonMsg, steering ? (error) => {
      if (error) requeueFailedSteer(session, uuid, error);
    } : undefined);
  } catch (error) {
    if (steering) takeFailedSteer(session, uuid);
    debug(`Failed to write Claude turn: ${error.message}`);
    return reportSessionSendFailure(
      session,
      `Could not send the message to Claude: ${error.message}`,
      { restoreJournalState: true, beganTurn, preserveRunningTurn: steering },
    );
  }
  if (steering) armReplyBackground(session, { afterMs: REPLY_BACKGROUND_AFTER_MS, log: console.warn });
  if (!steering) commitDispatchedUserTurn(session, historyText, preparedHandoff.pending);
  // The handoff went into stdin with this message; consume it now so another
  // write cannot prepend it again. User history still waits for CLI start.
  else if (preparedHandoff.pending) commitDispatchedUserTurn(session, '', preparedHandoff.pending);
  return true;
}

function sendTextToSession(session, text, opts) {
  return sendToSession(session, tagSentNote([{ type: 'text', text }], opts?.note), opts);
}

// The CLI started a steered message: record it in chat history now, so the
// history order matches what the model saw (after the previous turn's reply
// when it runs as its own turn).
function commitSteeredMessage(session, entry, { started = true } = {}) {
  commitDispatchedUserTurn(session, entry?.historyText || '', null);
  // Claude now has any item replies in this message: tell the journal, so
  // the item stops saying the reply waits behind the turn. Only on a real
  // start: a message settled without one (a backstop, an interrupt wedge)
  // goes into history but is not acknowledged.
  if (!started) return;
  const convoId = journalConvoIdFor(session);
  if (!convoId) return;
  for (const queued of entry?.queuedEntries || []) {
    const src = queued?.steerSource;
    if (typeof src?.item_id === 'string' && typeof src?.comment_id === 'string') {
      journalPublisher.itemTaken?.(convoId, src.item_id, src.comment_id);
    }
  }
}

// Requeued steers, by queue entry, with the time they were first written —
// what keeps several requeued steers in their original order.
const requeuedSteerAt = new WeakMap();

// Put steered messages the CLI never received back on the queue, with the
// usual queued card, so nothing typed is lost. Retry them at the front,
// after a leading /compact and older requeued steers. queuedMessages and
// queueNotifications move together, so the card positions stay in lockstep;
// cancel and release resolve cards by item id, not position. If the card did
// not reserve its slot synchronously, the message stays at the end rather
// than risk misaligning the two arrays.
function requeueSteeredMessages(session, entries) {
  if (!entries.length) return;
  const ctx = journalSessionCommandCtx(session);
  // Keep each original message editable when a merged stdin line is retried.
  for (const entry of entries.flatMap(entry => entry.queuedEntries
    ? entry.queuedEntries.map(blocks => ({ blocks, causes: blocks.cause, at: entry.at,
      historyText: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n'),
      cleanup: queuedCleanupOf(blocks),
      source: blocks.steerSource, noSteer: blocks.noSteer === true, bridgeOrigin: isBridgeOrigin(blocks) }))
    : [entry])) {
    if (!Array.isArray(entry.blocks) || !entry.blocks.length) continue;
    // Raw steer entries can carry origin on their blocks instead of the entry.
    const bridgeOrigin = entry.bridgeOrigin ?? isBridgeOrigin(entry.blocks);
    if (!session.queuedMessages) session.queuedMessages = [];
    if (!session.queueNotifications) session.queueNotifications = [];
    const queue = session.queuedMessages;
    const notifs = session.queueNotifications;
    const queued = tagCauses(markJournalOrigin([...entry.blocks]), entry.causes);
    if (entry.blocks.queuedMedia) Object.defineProperty(queued, 'queuedMedia', { value: true });
    attachQueuedCleanup(queued, entry.cleanup);
    tagSentNote(queued, sentNoteOf(entry.blocks));
    if (bridgeOrigin) markBridgeOrigin(queued);
    if (entry.source) queued.steerSource = entry.source;
    // A reply that must never steer (attachments, a handover) keeps that
    // mark when it goes back on the queue.
    if (entry.noSteer || entry.blocks?.noSteer) queued.noSteer = true;
    const at = Number.isFinite(entry.at) ? entry.at : 0;
    requeuedSteerAt.set(queued, at);
    const lockstep = notifs.length === queue.length;
    queue.push(queued);
    const text = entry.historyText || '';
    const preview = text.length > 40 ? text.slice(0, 37) + '…' : text;
    // Not awaited: callers run inside synchronous event/exit bookkeeping. The
    // release slot is reserved synchronously, so a carry-over right after
    // this still finds it.
    Promise.resolve(notifyQueuedMessage(session, preview, {
      sendReply: ctx.sendReply,
      queueRelease: journalInputConsumer.queueRelease,
      convoId: journalConvoIdFor(session),
      fullText: text,
      bridgeOrigin,
      source: entry.source || null,
      editMode: bridgeOrigin ? null : entry.source?.item_id && entry.source?.comment_id ? 'resend'
        : entry.blocks.every(b => b.type === 'text') && !entry.blocks.queuedMedia && !isCompactCommand(text)
          && (!entry.causes || entry.causes.every(c => c.kind === 'user_message')) ? 'replace' : null,
      editHoldMs: QUEUE_EDIT_HOLD_MS,
      allowSendOne: session.agent !== AGENT_CODEX,
    })).catch((error) => debug(`steer requeue notice failed: ${error?.message || error}`));
    if (!lockstep || notifs.length !== queue.length) continue;
    let index = queue.length > 1 && hasQueuedCompact([queue[0]]) ? 1 : 0;
    while (index < queue.length - 1 && requeuedSteerAt.has(queue[index]) && requeuedSteerAt.get(queue[index]) <= at) index++;
    if (index < queue.length - 1) {
      queue.splice(index, 0, queue.pop());
      notifs.splice(index, 0, notifs.pop());
    }
  }
}

// Steered messages the bridge stops tracking while the claude process is
// still alive: the CLI owns them and may still run them, so queueing them
// again would deliver them twice. Record them in chat history (as a start
// would) and let them go.
function settleDroppedSteers(session, entries) {
  for (const entry of entries) commitSteeredMessage(session, entry, { started: false });
}

// Busy force-cleared while the process lives (interrupt wedge): settle what
// the CLI still holds and clear all steer state.
function releaseSteersToCli(session) {
  settleDroppedSteers(session, takeUnstartedSteers(session));
  resetClaudeSteer(session);
}

// The CLI cancelled a steered message before running it (an interrupt can
// cancel queued commands). Queue it again so it goes out with the next
// delivery; if nothing can take it, say it was not delivered.
function requeueCancelledSteer(session, entry) {
  const target = sessions.get(session.roomId) || session;
  if (!target.alive) {
    journalPublishNotice(journalConvoIdFor(session), `⚠️ Claude cancelled a message before reading it and it could not be queued again: "${(entry.historyText || '').slice(0, 80)}"`);
    return;
  }
  requeueSteeredMessages(target, [entry]);
  if (!target.busy && !target.waitingForAnswer) flushPendingSessionQueue(target);
}

// Use the same delivery failure notice for queued and unstarted stdin input.
function notifyUndeliveredQueue(session, entries) {
  if (!entries?.length) return;
  const count = entries.reduce((total, entry) => total + (entry.queuedEntries?.length || 1), 0);
  journalPublishNotice(journalConvoIdFor(session), plain('queueUndelivered', { count }) ?? (count > 1
    ? `⚠️ Couldn't deliver ${count} queued messages — the session ended before they were sent.`
    : "⚠️ Couldn't deliver your queued message — the session ended before it was sent."));
}

// killSession and close can both run for the same final exit. Count all input
// once, including messages requeued by a stdin error before the exit arrived.
function notifyFinalUndeliveredQueue(session, orphanSteers) {
  if (session._undeliveredQueueNotified) return;
  const entries = [...orphanSteers, ...(CLAUDE_STEER_ENABLED && !session._queueTransferred ? session.queuedMessages || [] : [])];
  if (!entries.length) return;
  session._undeliveredQueueNotified = true;
  notifyUndeliveredQueue(session, entries);
}

function retireSupersededQuestionCard(session, promptId) {
  const card = session.questionPromptCards?.get(promptId);
  if (!card?.superseded || !Number.isInteger(card.seq)) return;
  journalPublisher.publishPromptReply(journalConvoIdFor(session), {
    target_seq: card.seq,
    choice: null,
    text: STEER_PROMPT_SUPERSEDED_NOTICE,
  });
  session.questionPromptCards.delete(promptId);
}

// The journal assigns seq on append. If supersession beats the prompt echo,
// keep the retirement pending until we can name the card clients displayed.
function noteQuestionPromptEcho(frame) {
  if (frame?.type !== 'prompt' || !Number.isInteger(frame.seq)
    || typeof frame.sender !== 'string' || !frame.sender.startsWith('agent:')) return;
  const session = findSessionByClaudeSessionId(frame.convo_id);
  const promptId = frame.payload?.prompt_id;
  const card = session?.questionPromptCards?.get(promptId);
  if (!card) return;
  card.seq = frame.seq;
  retireSupersededQuestionCard(session, promptId);
}

// Stdin errors can precede close: only the current live session can retry.
function requeueFailedSteer(session, uuid, error) {
  // Exit can precede the write callback; close still owns the restart decision
  // and must retain unstarted input until it can carry it to the replacement.
  if (session.alive && !session._autoStopped && sessions.get(session.roomId) === session
    && (session.proc?.exitCode != null || session.proc?.signalCode != null)
    && shouldAutoRestart(session.proc.exitCode, session, shuttingDown)) return;
  const entry = takeFailedSteer(session, uuid);
  if (!entry) return;
  if (!session.alive || session._autoStopped || sessions.get(session.roomId) !== session
    || session.proc?.exitCode != null || session.proc?.signalCode != null) {
    notifyUndeliveredQueue(session, [entry]);
    return;
  }
  console.warn('[steer] write into running turn failed, room %s: %s — queued instead', session.roomId, error?.message || error);
  requeueSteeredMessages(session, [entry]);
  if (!session.busy && !session.waitingForAnswer) flushPendingSessionQueue(session);
}

// A result that ends on a question or a plan while a steered message still
// waits in the CLI: the CLI runs that message next, so the card must not stay
// answerable (a "build" or an answer would be written into the running turn).
// Clear the prompt state and say why. Runs before the result's text flush and
// plan card, which is what keeps them from re-arming it.
function supersedePromptsForSteerHold(session, event) {
  const hadQuestion = !!session.waitingForAnswer;
  const planDenial = (event?.permission_denials || []).some(d => d?.tool_name === 'ExitPlanMode');
  if (hadQuestion) {
    for (const promptId of session.questionPromptIds || []) {
      const card = session.questionPromptCards?.get(promptId);
      if (card) card.superseded = true;
      retireSupersededQuestionCard(session, promptId);
    }
    session.questionPromptIds = [];
    session.waitingForAnswer = null;
    session.pendingQuestions = null;
    session.currentQuestionIndex = 0;
    session.questionAnswers = [];
  }
  if (planDenial) {
    session.pendingPlan = null;
    session.pendingPlanDenialId = null;
    if (session.claudeSessionId) {
      persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { pendingPlanDenialId: null });
    }
  }
  if (hadQuestion || planDenial) journalPublishNotice(journalConvoIdFor(session), STEER_PROMPT_SUPERSEDED_NOTICE);
}

// Called from the result handler in place of the turn-end release once
// decideSteerHold said the CLI will run a turn for a steered message: keep the
// session busy (the turn record, with its merged causes, stays too) and arm a
// backstop that falls back to the normal turn end if the CLI never starts it.
function beginHeldSteerTurn(session) {
  // The turn that just ended resolved any interrupt armed for it.
  clearPendingInterrupt(session);
  session.responseBuffer = '';
  session._responseModel = undefined;
  session.toolCalls = [];
  bumpTurnGeneration(session);
  // The CLI has not opened the held turn yet (its system/init does).
  session._turnInitSeen = false;
  // No inflightMarker.noteTurnStart: the result path skipped noteTurnEnd, so
  // the marker written when this turn started still covers the held turn.
  journalActivity(session, 'thinking');
  beginSteerHold(session, {
    onBackstop: (dropped) => {
      settleDroppedSteers(session, dropped);
      releaseStaleSteerHold(session);
    },
  });
}

// Backstop for beginHeldSteerTurn: the CLI never started the steered message's
// turn. Run the print-mode turn-end release so the session cannot stay busy.
function releaseStaleSteerHold(session, why = 'steered message never started a turn') {
  if (!session.alive || !session.busy) return;
  console.warn('[steer] %s, room %s — releasing busy', why, session.roomId);
  resetClaudeSteer(session);
  session.busy = false;
  foreignSessions.end(session);
  endTurn(session);
  inflightMarker.noteTurnEnd(journalConvoIdFor(session), { hasWork: true });
  dropBackgroundMarkerWhenNoWork(session);
  clearPendingInterrupt(session);
  journalSessionState(session, 'waiting');
  journalActivity(session, 'idle');
  maybeSummarizeAtTurnEnd(session);
  if (dispatchDeferredCommand(session)) return;
  let queueDispatched = false;
  if (session.queuedMessages && session.queuedMessages.length > 0 && !session.waitingForAnswer) {
    queueDispatched = flushPendingSessionQueue(session) === true;
  }
  if (!queueDispatched) maybeFlushRoomDelivery(session);
}

// `causes` are the user's replies that answered it (lib/codex-prompts.js
// collects one per question): the message carries them like any queued
// entry, so the turn it starts or joins is credited to the user's answer.
function submitCodexAsyncAnswer(session, text, causes = null, note = null) {
  if (!session.alive || session._autoStopped) return false;
  const entry = tagCauses(markJournalOrigin([{ type: 'text', text }]), causes);
  tagSentNote(entry, note);
  // Use the normal acknowledged steering / turn-start path so answers are
  // retained on a delivery race and enter history only when dispatched.
  // Never retry a previously uncertain send merely because an answer arrived.
  if (session._codexUncertainSteer) {
    (session.queuedMessages ||= []).push(entry);
    (session.queueNotifications ||= []).push({});
    journalPublishNotice(journalConvoIdFor(session), 'Your answer is queued with messages whose delivery is unconfirmed. Check the response before choosing Send or Cancel.');
    return true;
  }
  // This answer is independent of existing queued messages and their cards.
  const sent = flushQueue(session, [entry], { convoId: journalConvoIdFor(session), entries: [], notifications: [{}] });
  return sent === true || sent === 'deferred' || session.queuedMessages?.includes(entry) === true;
}

// Begin holding outgoing messages for a freshly-resumed iv session and start
// watching for the moment claude is idle-and-ready to receive them. Called
// from the auto-resume branch right after the PTY is spawned. No-op for
// non-iv sessions (print mode feeds stdin JSON, which claude buffers fine).
function enterResumeHold(session) {
  if (!session.iv) return;
  session._awaitingInputReady = true;
  session._resumeOutbox = [];
  // No typing indicator here: a resume may surface the "Resume from summary"
  // picker, and showing "Claude is typing…" while we're actually asking the
  // user a question reads wrong. The "Auto-resuming…" notice already conveys
  // what's happening; the real send (on flush) starts typing normally.
  startResumeReadyWatcher(session);
}

// Watch a resuming iv session's PTY output; once it goes quiet AND the screen
// shows the idle input box, flush any held messages (merged, in order) via the
// normal send path. A hard cap guarantees the held message is eventually sent
// even if readiness is never cleanly detected — but it defers while a TUI
// prompt (e.g. the resume-summary picker) is awaiting the user's answer, so
// the held message is never typed into a menu.
function startResumeReadyWatcher(session) {
  const iv = session.iv;
  if (!iv) return;
  let buf = '';
  let quietTimer = null;
  let hardCap = null;
  let settled = false;

  const finish = (reason) => {
    if (settled) return;
    settled = true;
    if (quietTimer) clearTimeout(quietTimer);
    if (hardCap) clearTimeout(hardCap);
    iv.removeListener('pty-data', onData);
    session._awaitingInputReady = false;
    // The hold window accumulated the resume's full-screen transcript repaint
    // in the prompt detector's buffer. Old chat re-rendered there is a
    // minefield of phantom prompts — `> hi` user-message lines, numbered
    // lists inside assistant prose — that classify as menus on the next idle
    // check (the "hi / 1 agent type available" card). The screen is idle by
    // definition at release, so nothing real is lost by flushing it.
    if (iv.detector) iv.detector.reset();
    const outbox = session._resumeOutbox || [];
    session._resumeOutbox = null;
    // A queue carried across a restart (recreateSession and the crash-restart
    // paths copy queuedMessages; a parked /restart's turn-end seam skipped
    // its flush deliberately) has no later seam on this fresh session — it's
    // idle, so no turn-end will ever fire to flush it. This release IS its
    // seam. Merge the hold-window messages onto the queue's TAIL (queue
    // entries were sent earlier so they keep first place, and the
    // queueNotifications alignment is prefix-based, so appending preserves
    // it) and send everything as ONE flush below — back-to-back sends would
    // cancel each other's pending Enter (see lib/interactive-session.js).
    const carriedQueue = (session.queuedMessages?.length ?? 0) > 0;
    if (carriedQueue && outbox.length > 0) {
      session.queuedMessages.push(...outbox);
      outbox.length = 0;
    }
    debug(`iv resume-ready (${reason}); flushing ${outbox.length} held message(s)${carriedQueue ? ` + ${session.queuedMessages.length} carried queued` : ''}`);
    // A /login- or /logout-initiated mode switch parked its command here:
    // type it the moment the TUI is ready, via iv.sendText — no busy,
    // because no claude turn runs (see the '!login' case in handleCommand).
    // Only when nothing else is held: back-to-back sendText calls cancel
    // each other's pending Enter (see lib/interactive-session.js), and once
    // the login dialog opens, flushed text would be typed INTO it — there
    // is no safe interleave, so held user messages win and the user is
    // asked to re-run the command.
    const parkedSlash = session._postReadySlashCommand;
    session._postReadySlashCommand = null;
    // A resume that isn't about to type /logout has no logout in flight:
    // clear any stale mark copied across a crash-restart (a crash mid-logout
    // means the logout did NOT complete — a completed one exits 0), so a
    // later ordinary clean exit isn't misreported as "👋 Logged out"
    // (Bugbot, PR #162).
    if (parkedSlash !== '/logout') session._accountLogoutPending = false;
    // Set ONLY where sendText actually typed the parked command: the other
    // parked branches (held messages won, session died) typed nothing, so
    // there is no pending Enter for a room flush to garble — suppressing the
    // flush there would just strand the inbox (whole-branch review, M4).
    let parkedSlashTyped = false;
    if (parkedSlash) {
      if ((outbox.length > 0 || carriedQueue) && session._effortFlowReturnToPrint
          && parkedSlash === `/effort ${session._effortFlowReturnToPrint}`) {
        // An /effort-from-print flow is not abandoned like an account flow:
        // the held messages still go first (no safe interleave, as above),
        // and the command re-parks on the deferred-command stash, which the
        // turn they start replays at its end through the interactive
        // !effort path (it arms the same auto-confirm and return).
        debug(`re-parking ${parkedSlash} behind held/queued message(s)`);
        session._deferredCommandText = `!effort ${session._effortFlowReturnToPrint}`;
        const note = `Your held message(s) go first — effort switches to ${effortLabel(session._effortFlowReturnToPrint)} right after.`;
        if (session.sendCallback) session.sendCallback(note);
      } else if (outbox.length > 0 || carriedQueue) {
        debug(`dropping parked ${parkedSlash}: held/queued message(s) take priority`);
        // The account flow is abandoned along with the parked command —
        // don't leave the flags armed to hijack a later unrelated login or
        // to mislabel an ordinary exit as a logout.
        session._accountFlowReturnToPrint = false;
        session._accountLogoutPending = false;
        session._effortFlowReturnToPrint = null;
        const note = `Your held message(s) were sent first — type ${parkedSlash} again to continue.`;
        if (session.sendCallback) session.sendCallback(note);
      } else if (session.alive && session.iv && typeof session.iv.sendText === 'function'
                 && session.iv.sendText(parkedSlash) !== false) {
        parkedSlashTyped = true;
        debug(`typed parked ${parkedSlash} into ready TUI`);
        if (parkedSlash === DESIGN_LOGIN_COMMAND) armDesignLoginWatch(session);
        // An /effort-from-print flow: record the write like any bridge-typed
        // /effort (lib/effort-tracker.js), accept its confirmation on the
        // user's behalf (they asked for this level in so many words), and
        // arm the return to print — on commit, or after a timeout if the
        // write never settles.
        if (session._effortFlowReturnToPrint && parkedSlash === `/effort ${session._effortFlowReturnToPrint}`) {
          noteEffortWrite(session, session._effortFlowReturnToPrint);
          guardEffortDefault(session);
          scheduleEffortSettle(session);
          armEffortFlowWrite(session);
        }
      } else {
        // The user was promised the command would run when the TUI was
        // ready; if the session died in the gap, say so instead of going
        // silent.
        session._accountFlowReturnToPrint = false;
        session._accountLogoutPending = false;
        session._effortFlowReturnToPrint = null;
        const note = `Couldn't run ${parkedSlash} — the session went away before it was ready. Try ${parkedSlash} again.`;
        if (session.sendCallback) session.sendCallback(note);
      }
    }
    // Merge everything the user sent during the hold into ONE send — the
    // gate is now disarmed, so this reaches the real send path via the same
    // merged-send + out-of-band-mirror path flushQueue uses (see
    // dispatchMergedFlush / lib/queue-flush.js planQueueFlush): splitting a
    // mixed-origin hold into separate sendToSession calls is what garbled
    // iv-mode input in the first place (Bugbot finding #1).
    // Carried queue present: flush through the one true queue path
    // (summary tile, notification retire, compact priority — a queued
    // /compact still goes out alone, and its boundary routes back to
    // onTurnEnd which flushes the rest). Otherwise the plain hold flush.
    const sent = carriedQueue
      ? session.alive && flushPendingSessionQueue(session) === true
      : session.alive && outbox.length > 0 && dispatchMergedFlush(session, outbox);
    if (!sent) {
      // Nothing actually went out (session died, hold was empty, or the
      // send itself failed) — don't leave a typing indicator spinning with
      // no turn behind it.
      session.busy = false;
      // Same reasoning applies to the marker: this branch asserts there is no
      // turn behind the busy flag, so any marker left over is stale.
      inflightMarker.noteTurnEnd(journalConvoIdFor(session));
      // Room messages that arrived during the hold coalesced into the pending
      // inbox (isBusy counts _awaitingInputReady). With no held user message
      // there is no turn — and so no turn-end seam — to flush them, so flush
      // here; when something WAS sent, that turn's end seam flushes instead.
      // EXCEPT when a parked slash command was ACTUALLY typed into the ready
      // TUI just now: a back-to-back sendText would cancel its pending Enter
      // and submit `/login` and the room block as ONE garbled line (Task 6
      // review, I3). The couldn't-run branch typed nothing, so it flushes
      // like any other dead-end (whole-branch review, M4). The composite
      // gate inside maybeFlushRoomDelivery also skips if a TUI prompt opened
      // mid-hold.
      if (!parkedSlashTyped) maybeFlushRoomDelivery(session);
    }
  };

  const evaluate = () => {
    if (settled || !session.alive) return finish('dead');
    // A surfaced TUI prompt (e.g. the resume-summary picker) means claude
    // wants a structured answer, not a free message — let the prompt flow
    // handle it and keep holding; the user's answer produces more PTY data
    // that re-arms this check.
    if (session.pendingInteractivePrompt) return;
    if (isIdleReadyScreen(buf)) finish('idle');
  };

  const onData = (data) => {
    buf += data;
    if (buf.length > 32768) buf = buf.slice(-32768);
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(evaluate, RESUME_READY_QUIET_MS);
  };

  const onHardCap = () => {
    if (settled) return;
    // If the user still hasn't answered a surfaced prompt, don't dump the
    // held message into it — give them another window.
    if (session.pendingInteractivePrompt) {
      hardCap = setTimeout(onHardCap, RESUME_READY_HARDCAP_MS);
      if (typeof hardCap.unref === 'function') hardCap.unref();
      return;
    }
    finish('timeout');
  };

  hardCap = setTimeout(onHardCap, RESUME_READY_HARDCAP_MS);
  if (typeof hardCap.unref === 'function') hardCap.unref();
  iv.on('pty-data', onData);
}

function formatQueueSummary(queued) {
  const lines = [];
  for (let i = 0; i < queued.length; i++) {
    const blocks = queued[i];
    const isTextOnly = blocks.every(b => b.type === 'text');
    if (isTextOnly) {
      const text = blocks.map(b => b.text).join('\n');
      const preview = text.length > 200 ? text.slice(0, 197) + '…' : text;
      lines.push({ index: i + 1, text: preview });
    } else {
      const types = blocks.filter(b => b.type !== 'text').map(b => b.type === 'image' ? 'image' : b.type === 'audio' ? 'audio' : 'file');
      lines.push({ index: i + 1, text: `[${types.join(', ')}]` });
    }
  }
  const plain = lines.map(l => `  ${l.index}. ${l.text}`).join('\n');
  return { plain };
}

// Merge/grouping rules live in lib/queue-flush.js (pure, unit-tested):
// ALWAYS one merged sendToSession call for the whole queue, regardless of
// origin (Bugbot finding #1 — splitting a mixed-origin queue into one send
// per origin run, as a prior version of this did, garbles iv-mode input:
// lib/interactive-session.js sendText's pending-Enter cancellation means two
// back-to-back sendToSession calls paste twice into the same input line and
// submit as one concatenated message). The send itself always carries
// skipJournalMirror: true; journal mirroring happens out-of-band afterward,
// once we know the send actually went out — the non-journal-origin text subset
// via journalPublishUserItem, and any media blocks' deferred journal mirror
// (Bugbot finding #4 — see lib/media-mirror.js) via journalMirrorUserMedia.
// A queue entry that never reaches here (cancelled, or the whole queue
// cleared) simply never has its pending media mirror read — no upload, no
// publish, no markRead.
function dispatchMergedFlush(session, queued) {
  const { blocks, mirrorText } = planQueueFlush(queued);
  if (blocks.length === 0) return false;
  // One turn for the whole batch: it was started by everything in it.
  if (!sendToSession(session, blocks, { skipJournalMirror: true, causes: queueCauses(queued), queuedEntries: queued })) return false;
  // The text is already with the agent. A throw from the journal mirror must not
  // read as a failed send, or flushQueue would restore the batch and send it twice.
  try {
    if (mirrorText) journalPublishUserItem(session, 'publishText', { body: mirrorText, from: 'user' });
    for (const entry of queued) {
      for (const payload of pendingMediaMirror(entry)) journalMirrorUserMedia(session, payload);
    }
  } catch (e) {
    console.log(`[QUEUE] journal mirror of a delivered batch failed (room ${session.roomId}): ${e?.message ?? String(e)}`);
  }
  return true;
}

function queuedReleaseItemIds(session, queued) {
  const batchSize = Array.isArray(queued) ? queued.length : 0;
  return new Set(
    (session.queueNotifications || [])
      .slice(0, batchSize)
      .map(notification => notification?.id)
      .filter(Boolean),
  );
}

function liveQueuedReleaseEntries(convoId, itemIds) {
  return journalInputConsumer.queueRelease.listLive(convoId)
    .filter(entry => itemIds.has(entry.itemId));
}

function snapshotQueuedReleaseBatch(session, queued) {
  const convoId = journalConvoIdFor(session);
  return {
    convoId,
    entries: liveQueuedReleaseEntries(
      convoId,
      queuedReleaseItemIds(session, queued),
    ),
  };
}

// The prefix of session.queuedMessages the NEXT flush will actually send —
// the whole queue normally, or just a leading /compact when one is jumping
// (lib/compact-priority.js). Every release-registry seam has to be scoped to
// that batch: handed the whole queue instead, finalizeSentQueue would emit
// `send` releases for messages still sitting in the queue, retiring their
// cards while they wait for the compaction to finish.
function pendingFlushBatch(session) {
  const queue = session.queuedMessages || [];
  return queue.slice(0, compactBatchSize(queue));
}

function queueReleaseForBatch(session, queued) {
  return scopedQueueRelease(journalInputConsumer.queueRelease, queuedReleaseItemIds(session, queued));
}

// action: 'send' for a batch that went out; 'expired' for one dropped
// because its session ended first — either way the batch's cards stop
// waiting on the user, and the release (a prompt_reply naming each card's
// prompt_id) is how the journal hears it.
function finalizeSentQueue(convoId, flushedSnapshot, action = 'send') {
  const liveByItemId = new Map(
    journalInputConsumer.queueRelease.listLive(convoId)
      .map(entry => [entry.itemId, entry]),
  );
  for (const { itemId } of flushedSnapshot || []) {
    const liveEntry = liveByItemId.get(itemId);
    if (!liveEntry) continue;
    // Fail-closed (F2): retire the live entry ONLY when the durable write-ahead
    // committed. If emitRelease fail-closed (write-ahead disk fault, e.g.
    // ENOSPC), keep the live registry entry so a later release attempt / boot
    // reconcile can still recover the card — dropping it unconditionally here
    // would leave a permanently dead card with no durable record, silently.
    if (emitRelease(convoId, {
      promptId: liveEntry.promptId,
      action,
      releasedIds: [itemId],
    })) {
      journalInputConsumer.queueRelease.dropItem(convoId, itemId);
      liveByItemId.delete(itemId);
    }
  }
}

// Put a batch back on the queue, ahead of what queued since. A /compact that
// queued meanwhile keeps index 0: it only runs from there, and anywhere else
// it would be merged into the text (lib/compact-priority.js). Returns the
// index the batch went to.
function restoreQueuedBatch(session, queued) {
  const pending = session.queuedMessages || [];
  if (pending === queued) return 0;
  const at = pending.length && isCompactEntry(pending[0]) && !isCompactEntry(queued?.[0]) ? 1 : 0;
  session.queuedMessages = [...pending.slice(0, at), ...queued, ...pending.slice(at)];
  return at;
}

// The plain text of a batch made only of single text blocks and the user's
// media entries (judged by their caption), or null: anything else is never
// steered.
function steerableBatchText(queued) {
  if (!Array.isArray(queued) || !queued.length) return null;
  const parts = [];
  for (const entry of queued) {
    if (Array.isArray(entry) && entry.noSteer) return null;
    const text = steerableEntryText(entry);
    if (text === null) return null;
    if (text || !entry.queuedMedia) parts.push(text);
  }
  return parts.join('\n\n');
}

// True when `queued` can be written into the session's running print-mode
// Claude turn right now: every entry is the user's own text of a kind whose
// switch is on (judged by the causes it carries, lib/claude-steer.js), and
// canSteerClaude agrees about the session's state.
function claudeSteerEligible(session, queued, { logRefusal = false } = {}) {
  // One line per refused attempt (callers pass logRefusal only for a user
  // message arriving mid-turn). Never the message text.
  const refuse = (reason, extra = '') => {
    if (logRefusal) console.log(`[steer] not steered, room ${session?.roomId}: ${reason}${extra}`);
    return false;
  };
  if (!CLAUDE_STEER_ENABLED) return refuse('steer-disabled');
  if (session?.agent !== AGENT_CLAUDE) return refuse(`agent=${String(session?.agent)}`);
  if (!session.busy) return refuse('not-busy');
  // A reply that must start a turn of its own never joins a turn anything
  // but the user started (lib/turn-cause.js).
  if (ownTurnMustWait(session, queued)) return refuse('own-turn');
  const text = steerableBatchText(queued);
  if (text === null) return refuse('not-steerable-text');
  const origin = steerOriginFromCauses(queued, CLAUDE_STEER_CAUSE_KINDS);
  const verdict = canSteerClaude(session, {
    enabled: CLAUDE_STEER_ENABLED, origin, text, media: queued.some((entry) => entry?.queuedMedia),
    passQueuedText: CLAUDE_CHAT_STEER_ENABLED,
    inputHeld: effortFlowHoldsInput(session), batch: queued,
  });
  if (verdict.ok) return true;
  if (!logRefusal) return false;
  let extra = '';
  if (verdict.reason === 'queue-not-empty') {
    const kinds = (session.queuedMessages?.[0]?.cause || []).map((c) => c?.kind).filter(Boolean);
    extra = ` (queue length ${session.queuedMessages?.length ?? 0}, first entry causes [${kinds.join(',')}])`;
  } else if (verdict.reason === 'awaiting-answer') {
    const flags = [
      session.waitingForAnswer && 'waitingForAnswer',
      session.pendingQuestions?.length && 'pendingQuestions',
      session.pendingPlan && 'pendingPlan',
      session.pendingPlanDenialId && 'pendingPlanDenialId',
    ].filter(Boolean);
    extra = ` (${flags.join(',')})`;
  }
  return refuse(verdict.reason === 'not-user-text' ? 'not-user-cause' : verdict.reason, extra);
}

// A message that queued only because the turn was not open yet (a session
// just woken by another message, or the moment between a turn's result and
// the next turn's init) would otherwise wait out the whole turn. Once the CLI
// opens the turn, the queue goes into it when every entry could have steered
// on its own, through the same path as tapping Send on the queued card. A
// queue holding anything that cannot steer (a command, media, a bridge-made
// turn) stays queued, in order, as before.
function steerQueuedIntoOpenTurn(session) {
  const queued = session?.queuedMessages;
  if (!Array.isArray(queued) || !queued.length) return false;
  if (!claudeSteerEligible(session, queued)) return false;
  // The front message is held for editing: nothing can go yet, and the Send
  // path would answer with an "is being edited" reply nobody asked for.
  if (!pendingFlushBatch(session).length) return false;
  const ctx = journalSessionCommandCtx(session);
  handleBusyQueueMagicWord(session, 'send', {
    sendReply: ctx.sendReply,
    sendQueueNotice: ctx.sendQueueNotice,
    formatQueueSummary,
    flushQueue,
    stripQueueNotificationLinks: clearQueueNotifications,
    queueRelease: queueReleaseForBatch(session, pendingFlushBatch(session)),
    convoId: journalConvoIdFor(session),
    emitRelease,
  }).catch((e) => console.warn(`[steer] queued messages could not go into the opened turn (room ${session.roomId}): ${e?.message ?? e}`));
  return true;
}

// A message typed (or an item reply) while a turn runs: steer it into the
// turn through flushQueue, the shared send path. True when it went in. False
// means nothing was sent and nothing is left behind, so the caller queues it
// the usual way (flushQueue puts a refused batch back, which is undone here).
//
// `card` describes the "📨 Queued" card the caller would have posted
// ({ preview, fullText, source, editMode }); a Codex steer that fails after
// this returned true uses it to put the card up (restoreAutoSteerCard).
function trySteerEntry(session, entry, card = null) {
  if (session?.agent === AGENT_CODEX) return tryCodexSteerEntry(session, entry, card);
  if (!claudeSteerEligible(session, [entry], { logRefusal: true })) return false;
  const sent = flushQueue(session, [entry], { convoId: journalConvoIdFor(session), entries: [] });
  if (sent === true) return true;
  console.log(`[steer] not steered, room ${session.roomId}: flush-refused`);
  if (Array.isArray(session.queuedMessages)) {
    session.queuedMessages = session.queuedMessages.filter(e => e !== entry);
    if (!session.queuedMessages.length) session.queuedMessages = null;
  }
  return false;
}

// The Codex half of trySteerEntry. Codex confirms a steer asynchronously, so
// flushQueue answers 'deferred' and the entry is in flight, not refused: true
// here. If Codex then refuses it (or never confirms), flushQueue's restore()
// puts the entry back at the front of the queue together with `placeholder`
// (which keeps queueNotifications aligned with queuedMessages) and its notice
// says so; onSteerRestored then replaces the placeholder with the card the
// message would have had if it had queued in the first place.
function tryCodexSteerEntry(session, entry, card = null) {
  if (!codexSteerEligible(session, [entry], { logRefusal: true })) return false;
  const placeholder = {};
  const sent = flushQueue(session, [entry], {
    convoId: journalConvoIdFor(session),
    entries: [],
    notifications: [placeholder],
    onSteerRestored: () => restoreAutoSteerCard(session, entry, placeholder, card),
  });
  if (sent === true || sent === 'deferred') return true;
  console.log(`[steer] not steered, room ${session.roomId}: flush-refused`);
  // A synchronous refusal restored the entry and its placeholder; undo both so
  // the caller queues the message (and posts its card) the usual way.
  if (Array.isArray(session.queuedMessages)) {
    session.queuedMessages = session.queuedMessages.filter(e => e !== entry);
    if (!session.queuedMessages.length) session.queuedMessages = null;
  }
  if (Array.isArray(session.queueNotifications)) {
    session.queueNotifications = session.queueNotifications.filter(n => n !== placeholder);
  }
  return false;
}

// True when `queued` can go into the session's running Codex app-server turn
// through native steering right now (lib/claude-steer.js canSteerCodex).
function codexSteerEligible(session, queued, { logRefusal = false } = {}) {
  const refuse = (reason) => {
    if (logRefusal) console.log(`[steer] not steered, room ${session?.roomId}: ${reason}`);
    return false;
  };
  if (!CLAUDE_STEER_ENABLED) return refuse('steer-disabled');
  if (hasQueuedCompact(queued)) return refuse('compact');
  if (ownTurnMustWait(session, queued)) return refuse('own-turn');
  const text = steerableBatchText(queued);
  if (text === null) return refuse('not-steerable-text');
  const verdict = canSteerCodex(session, {
    enabled: CLAUDE_STEER_ENABLED, origin: steerOriginFromCauses(queued, CLAUDE_STEER_CAUSE_KINDS), text,
    media: queued.some((entry) => entry?.queuedMedia), batch: queued,
  });
  if (verdict.ok) return true;
  return refuse(verdict.reason === 'not-user-text' ? 'not-user-cause' : verdict.reason);
}

// An auto-steered Codex message came back to the queue (Codex refused or did
// not confirm the steer, or a restart took the session mid-steer). Give it the
// "📨 Queued" card it never got, in its own slot, so the user sees it waiting
// and can Send or Cancel it like any queued message.
function restoreAutoSteerCard(session, entry, placeholder, card = null) {
  const index = (session.queuedMessages || []).indexOf(entry);
  if (index < 0) return;
  const text = steerableEntryText(entry) || '';
  const fullText = card?.fullText ?? text;
  const fallback = text || (entry.queuedMedia ? '📎 attachment' : '');
  const preview = card?.preview ?? (fallback.length > 40 ? fallback.slice(0, 37) + '…' : fallback);
  const source = card?.source ?? entry.steerSource ?? null;
  const ctx = journalSessionCommandCtx(session);
  const before = (session.queueNotifications || []).length;
  // The card's slot is reserved synchronously; publishing it is not.
  const published = notifyQueuedMessage(session, preview, {
    sendReply: ctx.sendReply,
    queueRelease: journalInputConsumer.queueRelease,
    convoId: journalConvoIdFor(session),
    fullText,
    // Always false here (a Codex session), written like every call site.
    allowSendOne: session.agent !== AGENT_CODEX,
    source,
    editMode: card?.editMode ?? null,
    editHoldMs: QUEUE_EDIT_HOLD_MS,
    insertAt: index,
    edited: false,
  });
  // The new card took the slot: the placeholder that held it goes.
  if ((session.queueNotifications || []).length > before) {
    session.queueNotifications = session.queueNotifications.filter(n => n !== placeholder);
  }
  const settled = Promise.resolve(published);
  settled.catch((e) => console.warn(`[steer] queued card for a returned message failed (it is queued): ${e?.message ?? e}`));
  // flushQueue waits on this before a turn-end flush can retire the card.
  return settled;
}

// The session ended (stop, idle reap, exit) without carrying its queue over
// while Codex still owed an answer for a steer: the messages may or may not
// have reached the turn, and nothing will retry them. Said once per steer.
function notifyUnconfirmedSteer(session, steerPending, count) {
  if (!steerPending || steerPending.reported || !count) return;
  steerPending.reported = true;
  journalPublishNotice(journalConvoIdFor(session), count > 1
    ? `⚠️ ${count} messages sent into the running turn may not have been delivered: the session ended before Codex confirmed them.`
    : '⚠️ Your message sent into the running turn may not have been delivered: the session ended before Codex confirmed it.');
}

// A reply or tap on a tracker item starts a turn of its own in the
// Coordinator's session: the journal lets a Coordinator act for the user
// (a carry-on to a box only the user sends work to, approving its own asks)
// only in a turn the user started, and a reply that joined a turn a room
// message or a routine started would not count. Other sessions keep the
// default: the reply goes into the running turn.
function itemReplyStartsOwnTurn(session, cause) {
  if (!isUsersOwn(cause ? [cause].flat() : null)) return false;
  const convoId = journalConvoIdFor(session);
  return session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId);
}

function flushQueue(session, queued, releaseSnapshot = null) {
  const snapshot = releaseSnapshot || snapshotQueuedReleaseBatch(session, queued);
  const restore = () => {
    const at = restoreQueuedBatch(session, queued);
    // A separately submitted async answer has no queue card yet. Preserve the
    // queue/notification alignment if it must join the queue for a retry.
    if (snapshot.notifications) {
      const current = session.queueNotifications || [];
      const missing = snapshot.notifications.filter(n => !current.includes(n));
      session.queueNotifications = [...current.slice(0, at), ...missing, ...current.slice(at)];
    }
  };
  // A Coordinator role is waiting for this free session to respawn (see
  // applyPendingCoordinatorRole), and this send did not come through
  // flushPendingSessionQueue: a Send now on a queued card, the "send now"
  // word. Nothing may be typed into the session that still has the old role.
  // The batch goes back, the caller puts its cards back as for any deferred
  // send, and the whole queue then goes through the usual flush, which
  // respawns first.
  if (session._coordinatorPending && coordinatorRoleRespawnDue(session)) {
    restore();
    setImmediate(() => queueEditHoldReleased(session));
    return 'deferred';
  }
  // A parked restart must keep the queue for the replacement, including
  // native Codex steering; never send into a process about to be replaced.
  if (typeof session._deferredCommandText === 'string' && session._deferredCommandText.startsWith('!restart')) {
    restore();
    journalPublishNotice(journalConvoIdFor(session), plain('restartPending') ?? '⏳ A restart is pending for this session — queued messages go to the restarted session instead.');
    return false;
  }
  // A turn another person started has a thread of its own: nothing the user
  // types is steered into it or interrupts it. It stays queued for the turn's end.
  if (session.codex?.guestActive) { restore(); return false; }
  // A Codex steer still waiting for its answer goes first: nothing may be sent
  // past it, into the turn or (once the turn ended) as a new one, until it
  // settles and either lands or comes back to the front of the queue.
  if (session._codexSteerPending) { restore(); return false; }
  // A reply that must start a turn of its own (lib/turn-cause.js) waits for
  // a running turn the user did not start, even when asked to go now: sent
  // into it, the turn would no longer count as the user's.
  if (ownTurnMustWait(session, queued)) {
    restore();
    journalPublishNotice(journalConvoIdFor(session), '⏳ That reply waits for the running turn to end, so that it starts a turn of its own.');
    return false;
  }
  session._codexUncertainSteer = false; // an explicit retry may release held input
  if (session.codex?.transport === 'app-server' && session.busy && !hasQueuedCompact(queued)) {
    const { blocks: plainBlocks, mirrorText } = planQueueFlush(queued);
    const notifications = snapshot.notifications || (session.queueNotifications || []).slice(0, queued.length);
    // The steered entries join the running turn: their causes merge into it
    // (lib/turn-cause.js) before the dispatch, so an unconfirmed steer the
    // model may still have seen is counted too. Never replaced.
    const steerCauses = queueCauses(queued);
    if (steerCauses) mergeIntoTurn(session, steerCauses);
    // onSteerRestored: an auto-steered message (tryCodexSteerEntry), which has
    // no queue card until it comes back to the queue.
    const onRestored = typeof snapshot.onSteerRestored === 'function' ? snapshot.onSteerRestored : null;
    const steerPending = { queued, handedOff: false, onRestored, auto: !!onRestored, reported: false };
    session._codexSteerPending = steerPending;
    // The turn-end flush a refused steer owes an idle session. With a card to
    // publish first it waits for that publish to settle (a flush retires the
    // card it sends with a `send` release, which must not overtake the card),
    // and input stays held meanwhile so nothing typed now overtakes the batch.
    const turnEndFlush = () => {
      if (!session.alive || sessions.get(session.roomId) !== session) return;
      if (session.busy || session._codexUncertainSteer || session._codexSteerPending) return;
      if (!dispatchDeferredCommand(session) && !flushPendingSessionQueue(session)) maybeFlushRoomDelivery(session);
    };
    const afterCard = (published) => {
      if (!published || typeof published.then !== 'function' || session.busy) { turnEndFlush(); return; }
      const cardHold = { queued: [], handedOff: false, cardHold: true };
      session._codexSteerPending = cardHold;
      const release = () => {
        if (session._codexSteerPending === cardHold) session._codexSteerPending = false;
        turnEndFlush();
      };
      published.then(release, release);
    };
    const blocks = session.foreignTurn ? plainBlocks : planQueueFlush(queued, agentBlocks).blocks;
    void session.codex.steer(blocks).then(sent => {
      session._codexSteerPending = false;
      if (!session.alive || sessions.get(session.roomId) !== session) {
        // The replacement session may still hold these entries (restart with
        // preserveQueue); only clean up ones nobody retains.
        // handedOff: killSession gave this batch to the replacement, which may
        // already have sent it; never delete files the new turn was told to read.
        const retained = new Set(sessions.get(session.roomId)?.queuedMessages || []);
        if (!sent && !steerPending.handedOff) {
          const lost = queued.filter(entry => !retained.has(entry));
          for (const entry of lost) runQueuedCleanup(entry);
          if (lost.length) notifyUnconfirmedSteer(session, steerPending, lost.length);
        }
        return;
      }
      if (sent) {
        commitDispatchedUserTurn(session, plainBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n'), null);
        if (mirrorText) journalPublishUserItem(session, 'publishText', { body: mirrorText, from: 'user' });
        for (const entry of queued) for (const payload of pendingMediaMirror(entry)) journalMirrorUserMedia(session, payload);
        finalizeSentQueue(snapshot.convoId, snapshot.entries);
        session.queueNotifications = (session.queueNotifications || []).filter(n => !notifications.includes(n));
        // An item reply that went straight in never had a queued card: tell
        // the journal Codex has it, so the item stops saying the reply waits.
        if (steerPending.auto) for (const entry of queued) {
          const src = entry?.steerSource;
          if (typeof src?.item_id === 'string' && typeof src?.comment_id === 'string') {
            journalPublisher.itemTaken?.(snapshot.convoId, src.item_id, src.comment_id);
          }
        }
        turnEndFlush();
        return;
      }
      restore();
      const published = onRestored?.();
      session._codexUncertainSteer = session.codex.steerUncertain === true;
      journalPublishNotice(snapshot.convoId, session._codexUncertainSteer
        ? 'Codex did not confirm delivery. Your messages are retained, but will not resend automatically. Check the response before choosing Send or Cancel.'
        : session.busy
          ? 'Codex could not steer this turn. Your messages are still queued for its end.'
          : 'Codex could not steer the turn before it ended. Your messages go out as the next turn.');
      afterCard(published);
    }).catch(() => {
      session._codexSteerPending = false;
      if (!session.alive || sessions.get(session.roomId) !== session) {
        const retained = new Set(sessions.get(session.roomId)?.queuedMessages || []);
        if (steerPending.handedOff) return;
        const lost = queued.filter(entry => !retained.has(entry));
        for (const entry of lost) runQueuedCleanup(entry);
        if (lost.length) notifyUnconfirmedSteer(session, steerPending, lost.length);
        return;
      }
      restore();
      onRestored?.();
      session._codexUncertainSteer = true;
      journalPublishNotice(snapshot.convoId, plain('codexDeliveryUncertain') ?? 'Could not confirm Codex delivery. Messages retained; check before resending.');
    });
    return 'deferred';
  }
  if (session.agent === AGENT_CODEX && session.busy) {
    // Claude's stream-json stdin can accept a forced follow-up while the
    // current process is alive; codex exec cannot. Preserve the detached
    // batch, interrupt the active child, and let finishCodexTurn dispatch it
    // after that child has exited and released the adapter's process slot.
    restore();
    session._codexInterrupted = true;
    if (session.codex?.interrupt('SIGINT')) return 'deferred';
    session._codexInterrupted = false;
    console.log(`[QUEUE] could not interrupt active Codex turn; kept ${queued.length} queued message(s)`);
    return false;
  }
  let delivered;
  const wasBusy = session.busy;
  try {
    delivered = dispatchMergedFlush(session, queued);
  } catch (e) {
    // The batch was detached from the queue before the send; if the send
    // throws it would be lost, so put it back for a later flush.
    restore();
    // The send began a turn that no agent output will ever end: close it, or
    // the restored batch waits on a turn end that never comes.
    if (!wasBusy && session.busy) {
      session.busy = false;
      if (session.currentTurn) endTurn(session);
      inflightMarker.noteTurnEnd(journalConvoIdFor(session));
    }
    console.log(`[QUEUE] dispatch threw; kept ${queued.length} queued message(s) for retry (room ${session.roomId}): ${e?.message ?? String(e)}`);
    return false;
  }
  if (!delivered) {
    // dispatchMergedFlush fails in two distinct situations that must NOT be
    // handled the same way:
    //   1. The session is gone (dead / auto-stopped). There is nothing to
    //      retry against, so retaining would strand the batch forever. Every
    //      entry was acknowledged with a success-style "📨 Queued" tile, so a
    //      silent server-side drop leaves the user believing it was delivered
    //      (the misleading-success bug PR #150 fixed for attachments, #161 for
    //      queued messages). Notify + drop — matching merged master.
    //   2. The session is ALIVE but refused this flush (iv non-text-only
    //      queue, Codex validation/spawn failure, stdin write error). Each of
    //      those already surfaced its specific reason via
    //      reportSessionSendFailure, and the session is still there to retry
    //      against, so retain the batch for a later flush rather than dropping.
    if (!session.alive || session._autoStopped) {
      console.log(`[QUEUE] dropped queued message(s) (room ${session.roomId})`);
      // Their cards would otherwise sit offering Send / Cancel for messages
      // that no longer exist, and read as unanswered in the journal.
      for (const entry of queued) runQueuedCleanup(entry);
      finalizeSentQueue(snapshot.convoId, snapshot.entries, 'expired');
      // journalPublishNotice already no-ops on a falsy convo id and fails
      // open like every journal call.
      const count = Array.isArray(queued) ? queued.length : 0;
      journalPublishNotice(journalConvoIdFor(session), plain('queueUndelivered', { count }) ?? (count > 1
        ? `⚠️ Couldn't deliver ${count} queued messages — the session ended before they were sent.`
        : "⚠️ Couldn't deliver your queued message — the session ended before it was sent."));
      return false;
    }
    restore();
    console.log(`[QUEUE] could not send queued message(s); kept ${queued.length} queued message(s) for retry (room ${session.roomId})`);
    return false;
  }
  finalizeSentQueue(snapshot.convoId, snapshot.entries);
  return true;
}

function splitMessage(text) {
  if (text.length <= MAX_MSG_LENGTH) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= MAX_MSG_LENGTH) {
      chunks.push(remaining);
      break;
    }

    let splitAt = remaining.lastIndexOf('\n', MAX_MSG_LENGTH);
    if (splitAt < MAX_MSG_LENGTH * 0.5) {
      splitAt = remaining.lastIndexOf(' ', MAX_MSG_LENGTH);
    }
    if (splitAt < MAX_MSG_LENGTH * 0.5) {
      splitAt = MAX_MSG_LENGTH;
    }

    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }

  return chunks;
}

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

// A bridge line in the session's chat, tagged payload.notice = {kind, icon,
// summary} (lib/system-notice.js) so a client can recognise it without
// matching the wording. Same delivery as session.sendCallback (sendToRoom),
// plus the tag. Returns false when the session has no room to send through,
// so the caller keeps its existing untagged path.
function sendKindNotice(session, kind, plain, meta = noticeMeta(kind, plain)) {
  if (!meta || !session?.roomId) return false;
  try {
    Promise.resolve(sendToRoom(session.roomId, plain, { notice: meta }))
      .catch((e) => { try { debug(`sendKindNotice(${kind}) failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ } });
    return true;
  } catch {
    return false;
  }
}

// Journal bodies are raw markdown: Matron clients render GFM themselves
// (the Mac timeline lays out pipe tables natively as of matron-apple #134,
// iOS/Android via their markdown views), so nothing here may rewrite
// message text for presentation. Don't reintroduce a fallback that fences
// and pads pipe tables for monospace: it downgrades every table to a code
// block on all clients.

// --- File Helpers ---

function deduplicateFilename(dir, filename) {
  let target = path.join(dir, filename);
  if (!fs.existsSync(target)) return target;

  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let i = 1;
  while (fs.existsSync(target)) {
    target = path.join(dir, `${base}-${i}${ext}`);
    i++;
  }
  return target;
}

// --- Send to Session ---

// skipJournalMirror: set by the journal input consumer's echoes
// (e.g. "📱 alice (Matron): <body>") and resolved-answer notices. Publishing
// them into the journal as a fresh from:'assistant' text event would be
// exactly the re-publish loop the return path must avoid (the journal
// already has the user's own row for that content), so with the flag set
// sendToRoom publishes nothing.
// The causes of the reply flushResponse is sending right now (null
// otherwise): set around its synchronous sendCallback loop.
let flushingReplyCauses = null;

async function sendToRoom(roomId, text, { skipJournalMirror = false, notice = null, failed = notice?.failed, silenceKind = notice?.kind } = {}) {
  // Journal mirror: every session reply and bridge notice that flows through
  // here is fine to mirror as-is (v1 doesn't distinguish the two). Rooms with
  // no active session (control-room chatter) are silently skipped.
  if (!skipJournalMirror) {
    const journalSession = sessions.get(roomId);
    if (journalSession) {
      const payload = { body: text, from: 'assistant', ...journalSession._journalMessageModel, ...(notice ? { notice } : {}), ...(noticeSilent(silenceKind, { failed }) ? { silent: true } : {}) };
      // An agent reply names what started its turn, so a client can show the
      // replies to the user's own messages apart from the rest. Only a reply
      // flushResponse is sending carries them (bridge lines that come through
      // here without a notice tag do not), and they are the causes of the
      // session that produced it, read when it flushed.
      if (!notice && flushingReplyCauses) payload.turn_causes = flushingReplyCauses;
      // Thread the streaming overlay's ref into the durable message so a
      // viewing client retires its overlay by ref (payload.message_ref is the
      // only channel the server exposes to a client — the durable event shape
      // strips idem_key). Armed single-shot by flushResponse right before this
      // call, so the FIRST chunk of a streamed assistant turn carries the ref;
      // later chunks and unrelated notices publish without it. Consuming it
      // also discards any still-pending coalesced stream frame for that ref, so
      // a stale in-progress frame can't land after this finalized message and
      // resurrect the overlay.
      const ref = journalSession._journalDurableRef;
      if (ref) {
        payload.message_ref = ref;
        journalSession._journalDurableRef = null;
        const convoId = journalConvoIdFor(journalSession);
        if (convoId) {
          journalPublisher.endStream(convoId, ref);
        }
        journalSession._journalStreamRef = null;
        journalSession._journalStreamMsgId = null;
      }
      journalPublish(journalSession, 'publishText', payload);
      return ref || null;
    }
  }
  return null;
}

async function sendLiveOutputEvent(session, { command }) {
  // 'tool' activity, detail = the command — this is the one place index.js
  // knows the command string at tool-start time. The DURABLE tool_output
  // journal event is now published at COMPLETION (stopAndFinalizeToolStream),
  // not here: live viewers get the command from the stream meta frames, and
  // history gets it from the finalize payload (spec §5.3). No viewer_url /
  // expires_at anywhere — live output rides the journal protocol.
  journalActivity(session, 'tool', truncateActivityDetail(claudePublish.text(command)));
  return true;
}

// Completion seam for a journal-streamed Bash command: stop the pump, flush
// any pending work, read a bounded log, redact complete records (withhold
// incomplete ones), upload the safe bytes, and publish the durable tool_output
// completion (spec §5.3) whose payload.message_ref retires the live overlay
// on viewing clients and frees the server-side buffer. Called from the
// tool_result handler (normal end, denied included) and killSession
// (exit_code: null) — every stream ends in exactly one finalize; a second
// call for the same ref is a no-op (the registry entry is gone).
// Fire-and-forget async: the upload is HTTP, and journal problems must never
// block the session's event handling (uploadMedia and finalizeToolOutput
// both already fail open).
const TOOL_LOG_UPLOAD_MAX_BYTES = 10 * 1024 * 1024; // well under the server's 50 MB media cap
const TOOL_SNIPPET_READ_BYTES = 64 * 1024; // decode only the tail we snippet from

// Guts of the completion seam, keyed off an already-looked-up registry entry
// rather than re-deriving anything from the (mutable) session. Synchronously
// retires the entry (delete + pump.stop()) so a concurrent caller sees it
// gone immediately, then fires the upload/finalize off async — every stream
// ends in exactly one finalize; the sync retirement is what makes a second
// call for the same key a no-op.
function finalizeToolStreamEntry(key, entry, { exitCode = null, denied = false, truncated = false } = {}) {
  toolStreamPumps.delete(key);
  entry.pump.stop();
  const toolUseId = entry.messageRef;
  (async () => {
    try {
      // Bounded final flush BEFORE the durable finalize publish below: bytes
      // written after stop()'s last pass (stop() is synchronous and never
      // flushes — see lib/tool-stream-pump.js) never streamed as live
      // appends. Must be awaited HERE, in this order: the server frees the
      // stream buffer on finalize, so a stream_append arriving after
      // finalize would recreate a zombie buffer. Code order — not timing —
      // is what guarantees flush-then-finalize. flushFinal never throws.
      await entry.pump.flushFinal();

      // Positioned tail read: stat first, then read only the last
      // min(size, TOOL_LOG_UPLOAD_MAX_BYTES) bytes at that offset, instead
      // of reading the whole log into heap just to keep the last 10 MiB — a
      // multi-GB log would otherwise be read fully every time a command
      // finishes. `logSize` is the true on-disk size (needed below to know
      // whether this tail read was actually capped).
      let logBuf = null;
      let logSize = 0;
      // Only the user's own file at that name counts as the log
      // (lib/live-log-dir.js openOwnLiveLog); anything else reads as no log.
      const handle = await openOwnLiveLog(entry.logPath);
      if (handle) {
        try {
          const st = await handle.stat();
          logSize = st.size;
          const readLen = Math.min(st.size, TOOL_LOG_UPLOAD_MAX_BYTES);
          if (readLen > 0) {
            const buf = Buffer.alloc(readLen);
            const { bytesRead } = await handle.read(buf, 0, readLen, st.size - readLen);
            logBuf = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
          } else {
            logBuf = Buffer.alloc(0);
          }
        } catch { /* unreadable: finalize without it */ } finally {
          await handle.close().catch(() => {});
        }
      } /* else denied / tee disabled at spawn: no log file — finalize anyway */
      // A tail slice can begin inside a secret whose key/header was discarded.
      // Withhold incomplete logs; otherwise redact the complete record BEFORE
      // producing either a download or a snippet. Never upload raw log bytes.
      if (logBuf) {
        logBuf = Buffer.from(claudePublish.log(logBuf, {
          complete: exitCode !== null && !truncated && logSize <= TOOL_LOG_UPLOAD_MAX_BYTES && logBuf.length === logSize,
        }), 'utf8');
      }
      let blobRef = null;
      if (logBuf && logBuf.length > 0) {
        const media = await journalPublisher.uploadMedia({
          bytes: logBuf,
          contentType: 'text/plain; charset=utf-8',
          name: `tool-output-${toolUseId}.log`,
        });
        if (media) blobRef = media.media_id;
      }
      // Snippet from the decoded tail only. An arbitrary tail cut can start
      // mid-character; decodeByteExact turns those leading continuation
      // bytes into '?', which a snippet tolerates.
      const tail = logBuf && logBuf.length > 0
        ? logBuf.subarray(Math.max(0, logBuf.length - TOOL_SNIPPET_READ_BYTES))
        : null;
      const text = tail ? decodeByteExact(tail).text : '';
      journalPublisher.finalizeToolOutput(entry.convoId, toolUseId, {
        message_ref: toolUseId,
        command: claudePublish.text(entry.command),
        exit_code: exitCode,
        denied,
        truncated,
        snippet: toolOutputSnippet(text),
        blob_ref: blobRef,
        live_log: true,
      }, blobRef);
    } catch (e) {
      try { console.warn(`[journal] tool-output finalize failed: ${e.message}`); } catch { /* logging must never throw */ }
    }
  })();
}

function stopAndFinalizeToolStream(session, toolUseId, opts = {}) {
  const convoId = journalConvoIdFor(session);
  if (!JOURNAL_ENABLED || !convoId) return;
  const key = toolStreamKey(convoId, toolUseId);
  const entry = toolStreamPumps.get(key);
  if (!entry) return; // not a streamed command, or already finalized
  finalizeToolStreamEntry(key, entry, opts);
}

// Sweep every still-open tool-output stream belonging to `session` and
// finalize each with exit_code: null (the command's real exit will never be
// observed). Called from killSession and from both claude-process close
// handlers (proc.on('close') and the interactive-view 'exit' seam) so a
// process that exits on its own — crash mid-Bash — doesn't orphan a pump: no
// finalize would otherwise be sent (a viewing client's live overlay dangles
// until the server's 30-min idle sweep) and the Map entry + its fs.watch
// handle would leak forever, pinning the dead session object. Keyed off
// `entry.session === session` rather than session.claudeSessionId so it
// works even if the id was nulled by a failed resume. Deleting the current
// key during Map iteration is safe (Map iterators tolerate deletes).
function sweepToolStreams(session) {
  if (!JOURNAL_ENABLED) return;
  for (const [key, entry] of toolStreamPumps.entries()) {
    if (entry.session === session) {
      finalizeToolStreamEntry(key, entry, { exitCode: null });
    }
  }
}

// Publishes a prompt card: `payload` when the caller built a structured one,
// otherwise the classic { question, options, mode } shape.
async function sendButtonMessage(roomId, prompt, buttons, mode, payload = null) {
  console.log(`[BUTTONS] Sending button message: mode=${mode}, buttons=${buttons.length}, prompt=${prompt.substring(0, 50)}`);
  const journalSession = sessions.get(roomId);
  if (journalSession) {
    journalPublish(journalSession, 'publishPrompt', payload || { question: prompt, options: buttons, mode });
    return true;
  }
  return null;
}

// --- Room Management ---

// Mint a globally-unique conversation id for a new session. Journal convention
// is a UUID (see matron-journal protocol.md: bridges MUST mint globally-unique
// convo ids). This id doubles as the in-memory session key (`roomId`, a
// historical name).
function newSessionConvoId() {
  return randomUUID();
}

async function updateRoomName(roomId, name) {
  // Single choke point for every title change (initial naming, media-file
  // naming, and the LLM-driven rename in maybeUpdatePinnedSummary all call
  // through here) — mirror it once, here, rather than at each call site.
  const journalSession = sessions.get(roomId);
  if (journalSession) journalUpsertConvo(journalSession, { title: name });
}

// Title and summary pass (lib/title-summary.js).
const { maybeSummarizeAtTurnEnd } = createTitleSummary({
  SERVER_LABEL,
  applyFallbackTitle,
  summaryModel,
  summaryModelNag,
  updateRoomName,
  getPersistedSession,
  persistSession,
  journalConvoIdFor,
  journalUpsertConvo,
  journalPublish,
  debug,
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
});

// Path of a session's on-disk transcript. Extraction + bounded reading live
// in lib/session-summary.js (see its header for why the old synchronous
// whole-file getSessionSummary was replaced); this stays here because it
// depends on DEFAULT_WORKDIR.
function sessionTranscriptPath(sessionId, workdir) {
  return transcriptPathFor(workdir || DEFAULT_WORKDIR, sessionId);
}

// Async, bounded replacement for the old sync getSessionSummary — same
// (sessionId, workdir) signature and same output, but reads only a bounded
// head chunk of the transcript via fs.promises. Callers await it (both call
// sites are inside handleCommand's async cases).
function getSessionSummary(sessionId, workdir) {
  return readSessionSummary(sessionTranscriptPath(sessionId, workdir));
}

/**
 * Check if the session's JSONL history already contains a tool_result for the given tool_use_id.
 * This prevents sending duplicate tool_results which cause API 400 errors.
 */
function hasToolResultInHistory(sessionId, workdir, toolUseId) {
  const filePath = transcriptPathFor(workdir || DEFAULT_WORKDIR, sessionId);
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');
    // Scan from end (most recent) for efficiency
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      // Quick string check before parsing JSON
      if (!line.includes(toolUseId)) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.type === 'user' && Array.isArray(record.message?.content)) {
        for (const block of record.message.content) {
          if (block.type === 'tool_result' && block.tool_use_id === toolUseId) {
            return true;
          }
        }
      }
    }
  } catch {}
  return false;
}

// --- Media Handling ---

// Basename-safe a media filename used as a path segment for workdir/upload
// saves: strips directory components a malicious/odd name might carry
// (mirrors resolveUploadMeta in lib/iv-uploads.js; '.'/'..' survive basename,
// so fold them — and the empty case — into the 'file' fallback).
function safeMediaFilename(name) {
  const base = path.basename(typeof name === 'string' && name ? name : 'file');
  return base === '' || base === '.' || base === '..' ? 'file' : base;
}

// Build the claude content blocks for an already-materialized (fetched from
// the journal blob store) NON-audio media buffer: saves the bytes to the right
// place (iv upload dir vs. per-repo matron files dir) and produces the same save-path
// text + inline image/document blocks the media path has always produced.
// Called by the journal media path (journalOnMedia, whose bytes come from
// journalPublisher.fetchMedia) so a file sent from Matron feels identical to
// claude. Audio is NOT handled here — the caller surfaces transcription
// progress itself, so it runs transcribeAudio directly. `isImage` selects the
// image branch by msgtype rather than mime — an image-mime file still falls
// through the file branch's inline-image sub-case. `ivFilename` names the iv
// upload; `workdirName` names the SDK-mode save.
//
// `caption` is what the user typed alongside the attachment in the composer.
// BOTH modes fold it in, each in its own idiom: iv mode passes it to the
// upload annotation (caption above the path), SDK mode leads with it as its
// own text block. It used to be `ivCaption`, hardcoded `null` by the only
// caller — so a caption reached this function from nowhere and left for
// nowhere, and claude never saw one. `ivHandled` went the same way: it was
// returned to tell a caller not to double-append the caption, but no caller
// ever read it.
//
// `inline` is an optional prepareInlineImage decision governing the base64
// image block only (downscaled copy / skip); the buffer written to disk and
// the pending-media mirror always carry the full-resolution original.
function buildSavedMediaBlocks(session, { buffer, mime, dims, isImage, ivFilename, caption, workdirName, inline }) {
  const blocks = [];
  let saved;
  const save = (dir, name) => {
    saved = writeSavedMediaFile(deduplicateFilename(dir, name), buffer, {
      reselectPath: () => deduplicateFilename(dir, name),
    });
    return saved.path;
  };
  const result = (ivHandled) => ({
    blocks, ivHandled,
    cleanup: saved ? makeIdentityAwareCleanup(saved.path, saved.identity, { tmpPath: saved.tmpPath }) : null,
  });
  if (session.iv) {
    // iv-mode: the PTY is text-only. Save the file OUTSIDE the repo and type
    // only an absolute-path annotation; Claude reads it with its Read tool.
    // No base64 blocks and no inline content dump (SDK mode keeps those).
    const dir = ivUploadDir(session.roomId);
    const savePath = save(dir, ivFilename);
    blocks.push({ type: 'text', text: ivUploadAnnotation({ msgtype: isImage ? 'm.image' : 'm.file', savePath, caption }) });
    // Journal mirror (upload + publish + markRead) is deferred to actual
    // dispatch time — see lib/media-mirror.js. Attaching it here (rather
    // than calling journalMirrorUserMedia now) is what stops a queued
    // attachment that later gets cancelled from leaving a phantom journal
    // entry / advanced read marker for something Claude never saw. (The
    // journal media path never reads these back — its blob is already in the
    // journal — so the tag is simply inert there.)
    attachPendingMediaMirror(blocks, { buffer, mime, name: ivFilename, dims });
    return result(true);
  }
  // SDK mode: lead with the caption so claude reads the user's words before
  // the "Image saved to …" bookkeeping and the image itself — the order a
  // person would say it in. Everything below appends to the same `blocks`
  // array, i.e. the same single user turn. Saves land OUTSIDE the workdir
  // (in ~/matron-files/<repo>/<conversation>/) so received files never end
  // up committed; the absolute save path in the text block is how claude
  // finds them. The conversation folder is also what lets this session attach
  // the file to an item or a room later (lib/send-attachment.js).
  const saveDir = sessionDownloadDir(session) || matronFilesDir(session.workdir);
  if (caption) blocks.push({ type: 'text', text: caption });
  if (isImage) {
    const imgPath = save(saveDir, workdirName);
    blocks.push({ type: 'text', text: `Image saved to ${imgPath}` });
    appendInlineImageBlocks(blocks, { buffer, mime, inline, savePath: imgPath });
    attachPendingMediaMirror(blocks, { buffer, mime, name: workdirName, dims });
  } else {
    const savePath = save(saveDir, workdirName);
    blocks.push({ type: 'text', text: `File saved to ${savePath}` });
    attachPendingMediaMirror(blocks, { buffer, mime, name: workdirName, dims });

    if (mime === 'application/pdf') {
      blocks.push({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') }
      });
    } else if (mime.startsWith('image/')) {
      appendInlineImageBlocks(blocks, { buffer, mime, inline, savePath });
    } else if (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript', 'application/csv'].includes(mime)) {
      blocks.push({ type: 'text', text: `Contents of ${workdirName}:\n${buffer.toString('utf-8')}` });
    } else {
      blocks.push({ type: 'text', text: `Binary file (${mime}) saved to ${savePath}. Use the Read tool to inspect it if needed.` });
    }
  }
  return result(false);
}

// --- Command Handler ---

// Auth status and the rare subscription probe are bounded one-shots. Only
// allowlisted status fields or a classified error escape their output buffers.
function runClaudeLoginCommand(cwd, args, timeoutMs) {
  return new Promise(resolve => {
    let proc;
    try {
      proc = spawn('claude', args, {
        cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: stripJournalCreds({ ...process.env, CLAUDECODE: '' }),
      });
    } catch { resolve(null); return; }
    usageFetchProcs.add(proc);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      usageFetchProcs.delete(proc);
      resolve(value);
    };
    const timer = setTimeout(() => {
      void killProcessTree(proc.pid, 'SIGKILL', { kill: sig => { try { proc.kill(sig); } catch { /* gone */ } } });
      finish(null);
    }, timeoutMs);
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('error', () => finish(null));
    proc.on('close', code => {
      if (code === null) { finish(null); return; }
      if (args[0] !== 'auth') {
        finish({ code, kind: classifyClaudeAuthText(stdout + '\n' + stderr) });
        return;
      }
      if (code !== 0 && code !== 1) { finish(null); return; }
      try {
        const { loggedIn, authMethod, loginExpiresAt } = JSON.parse(stdout);
        if (typeof loggedIn !== 'boolean') { finish(null); return; }
        const expiry = typeof loginExpiresAt === 'string' ? Date.parse(loginExpiresAt) : NaN;
        finish({ loggedIn, authMethod: typeof authMethod === 'string' ? authMethod : undefined,
          expires_at: Number.isFinite(expiry) ? expiry : undefined });
      } catch { finish(null); }
    });
  });
}

function readClaudeLogin(cwd) {
  return runClaudeLoginCommand(cwd, ['auth', 'status', '--json'], 20_000);
}

// Run `claude -p "/usage"` as a one-shot (USAGE_PROBE_ARGS: no MCP servers)
// and return its stdout. stdin is
// ignored (not a pipe) so Claude Code doesn't wait ~3s for stdin data. Rejects
// on spawn error, non-zero exit, or a timeout (usageFetchTimeoutMs: 180 s by
// default, USAGE_FETCH_TIMEOUT_MS to change it). Used by the /limits command
// and the status-frame refresh.
function fetchUsageLimitsText(cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn('claude', [...USAGE_PROBE_ARGS], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Every other claude spawn in this file clears CLAUDECODE (Bugbot
      // finding #6) — without it, a `claude` child inherits CLAUDECODE from
      // this process's own environment and can behave as though it's
      // nested inside another Claude Code session. This is a global,
      // session-less one-shot (no roomId/workdir session to speak of), so
      // it doesn't replicate the rest of the session spawns' env shape
      // (BRIDGE_ROOM_ID, MATRON_BRIDGE_API_PORT, MATRON_BASH_TEE_ENABLED —
      // all meaningless here); it just needs the same CLAUDECODE treatment.
      // A `/usage` one-shot never touches the journal: no journal credential,
      // no bridge-only secrets (lib/journal-cred-scope.js).
      env: stripJournalCreds({ ...process.env, CLAUDECODE: '' }),
    });
    usageFetchProcs.add(proc);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); usageFetchProcs.delete(proc); fn(arg); } };
    const timer = setTimeout(() => {
      void killProcessTree(proc.pid, 'SIGKILL', { kill: (sig) => { try { proc.kill(sig); } catch { /* already gone */ } }, log: debug });
      finish(reject, new Error('timed out'));
    }, usageFetchTimeoutMs());
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (e) => finish(reject, e));
    proc.on('close', (code) => {
      if (code === 0) finish(resolve, stdout);
      else finish(reject, new Error(stderr.trim() || `claude exited with code ${code}`));
    });
  });
}

// --model takes a Claude model alias (lib/model-aliases.js). Codex model ids
// are a different namespace — validating one against Claude's aliases would
// reject every real Codex model, and skipping validation would hand an
// unchecked string to the spawn. Codex sessions set their model the way they
// always have: `/model <model-id>` once the session is running.
const CODEX_MODEL_FLAG_REFUSAL =
  '--model selects a Claude model alias and is Claude-only. Start Codex without --model, then use /model <model-id> in the new conversation (or /model default for your Codex config default).';

function runCodexControl(session, text, reply) {
  return handleCodexControl(session, text, {
    beforeDispatch: () => journalPublisher.flushCursor(),
    reply: reply || journalSessionCommandCtx(session).sendReply,
    status: journalStatus,
    persist: extra => persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, extra),
    send: body => sendTextToSession(session, body, { skipJournalMirror: true }),
  });
}

async function availableCodexThreads(workdir, { cached = false, roomId = '' } = {}) {
  const key = `${roomId}:${workdir || '*'}`;
  if (cached && codexThreadLists.has(key)) return codexThreadLists.get(key);
  const persisted = listPersistedAgentSessions(AGENT_CODEX, workdir);
  if (!CODEX_APP_SERVER) return persisted;
  const merged = mergeCodexThreads(await listCodexThreads(workdir), persisted);
  const items = workdir ? merged.slice(0, 15) : merged;
  if (codexThreadLists.size >= 100) codexThreadLists.delete(codexThreadLists.keys().next().value);
  codexThreadLists.set(key, items);
  return items;
}

// The approval card for a worktree's setup script: a tracker question on the
// new session's conversation. The conversation row can trail the session's
// start, so a refused create is retried a few times; if it never lands the
// user is told the script did not run.
async function fileWorktreeConsentCard(session, started) {
  const spec = worktreeSetup.consentCard(started.entry, started.plan);
  const convoId = journalConvoIdFor(session);
  for (let attempt = 0; attempt < 4 && convoId; attempt++) {
    try {
      const res = await itemsClient.create({ ...spec, convo_id: convoId, awaiting: 'user' });
      const id = res?.data?.item?.id;
      if (res?.status >= 200 && res.status < 300 && id) {
        worktreeSetup.rememberCard(started.entry.path, id);
        return;
      }
    } catch { /* retried below */ }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  try { session.sendCallback?.('Could not file the approval card for the worktree setup script, so it did not run.'); } catch { /* best effort */ }
}

async function handleCommand(roomId, text, sendReply) {
  const nativeSession = sessions.get(roomId);
  if (nativeSession?.alive && await runCodexControl(nativeSession, text, sendReply)) return;
  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase();

  // A box with approval keys starts sessions only on the user's signed
  // approval (the app's New Chat, or an approved spawn). A typed command
  // carries none, and the journal cannot check one for it.
  if (approvalGate.enabled && (cmd === '!start' || cmd === '!workdir')) {
    await sendReply(plain('signedApprovalOnly') ?? '🔒 This box starts sessions only with your signed approval. Start one from New Chat in the app.');
    return;
  }

  switch (cmd) {
    case '!start': {
      const { bypass: startBypass, rest: afterBypass } = extractBypassFlag(parts.slice(1));
      const { extras: mcpExtras, rest: afterMcp } = extractMcpExtraFlags(afterBypass, KNOWN_MCP_EXTRAS);
      const agentFlags = extractAgentFlag(afterMcp);
      if (agentFlags.error) {
        await sendReply(agentFlags.error);
        return;
      }
      const startModelFlag = extractModelFlag(agentFlags.rest);
      const selectedAgent = resolveAgent({ option: agentFlags.agent, fallback: defaultAgentNow() });
      if (selectedAgent === AGENT_CODEX && !CODEX_APP_SERVER && mcpExtras.some((extra) => extra !== CONNECTORS_EXTRA)) {
        await sendReply('--browser is a Claude-only session extra. Start Codex without --browser; Codex uses MCP servers from its own config.');
        return;
      }
      // --model names a CLAUDE model alias. Codex model ids are a different
      // namespace entirely, so refuse the flag rather than validate a Codex
      // id against Claude's aliases (or pass an unvalidated one through) —
      // same shape of refusal as --browser above.
      if (selectedAgent === AGENT_CODEX && startModelFlag.present) {
        await sendReply(CODEX_MODEL_FLAG_REFUSAL);
        return;
      }
      if (startModelFlag.error) {
        await sendReply(startModelFlag.error);
        return;
      }
      const startModel = startModelFlag.model;
      // --worktree <name>: opt-in, per start. Never remembered for the repo.
      const worktreeFlag = extractWorktreeFlag(startModelFlag.rest);
      if (worktreeFlag.error) {
        await sendReply(worktreeFlag.error);
        return;
      }
      const arg = worktreeFlag.rest[0];
      const forceFresh = arg === 'now' || arg === 'fresh';
      const explicitWorkdir = arg && !forceFresh ? arg : null;
      let workdir = DEFAULT_WORKDIR;
      if (explicitWorkdir) {
        const resolved = path.resolve(expandHome(explicitWorkdir));
        try {
          const stat = fs.statSync(resolved);
          if (!stat.isDirectory()) {
            await sendReply(`Not a directory: ${resolved}`);
            return;
          }
        } catch {
          await sendReply(`Directory not accessible: ${resolved}`);
          return;
        }
        workdir = resolved;
      }

      let startedWorktree = null;
      if (worktreeFlag.present) {
        // Everything that can refuse (name, limits, disk, fetch, taken
        // branch) happens here, before any session exists. The slow rest
        // (submodules, LFS, an approved setup script) runs after the session
        // has started.
        try {
          startedWorktree = await worktreeService.start({ workdir, name: worktreeFlag.name });
        } catch (e) {
          startedWorktree = { ok: false, error: e?.message || String(e) };
        }
        if (!startedWorktree.ok) {
          await sendReply(`Worktree not created: ${startedWorktree.error}`);
          return;
        }
        workdir = startedWorktree.cwd;
      }

      // Mint a fresh conversation id for this session
      const sessionRoomId = newSessionConvoId();

      const sessionSendReply = (reply, options) => sendToRoom(sessionRoomId, reply, options);
      const sessionSendButtons = (prompt, buttons, mode, payload) =>
        sendButtonMessage(sessionRoomId, prompt, buttons, mode, payload);

      const session = createSession(sessionRoomId, workdir, undefined, {
        agent: selectedAgent, mcpExtras,
        ...(startModel ? { model: startModel } : {}),
        ...(startBypass != null ? { bypass: startBypass } : {}),
      });
      session.originRoomId = roomId;
      session.sendCallback = sessionSendReply;
      session.sendButtonMessage = sessionSendButtons;
      // The requested model IS this session's model from the first turn — the
      // spawn already carries --model, so say so rather than waiting for the
      // first assistant event to observe it (same move applyModelSwitch makes
      // on its replacement session). persistSession's live snapshot reads
      // currentModel, so this must be set BEFORE persisting.
      if (startModel) session.currentModel = startModel;
      // claudeSessionId is known immediately (pre-assigned in both modes),
      // so persist mcpExtras/model now — otherwise a bridge restart before
      // the first transcript-driven persist would lose the user's opt-in.
      // model goes through the explicit `extra` argument: persistSession
      // auto-carries mcpExtras but deliberately not model (in-TUI /model
      // picks are session-scoped and must not be persisted).
      if ((mcpExtras.length > 0 || startModel) && session.claudeSessionId) {
        persistSession(sessionRoomId, session.claudeSessionId, session.workdir, roomId,
          startModel ? { model: startModel, ...explicitModelFlag(startModel) } : undefined);
      }

      // Confirm in the origin room/convo. No link to the new conversation:
      // it appears in Matron on its own.
      // Show what the session actually got: machine defaults plus its own flags.
      const shownStartExtras = effectiveExtras(mcpExtras, DEFAULT_MCP_EXTRAS).filter((e) => !session.skippedMcpExtras?.includes(e));
      const extrasNote = shownStartExtras.length > 0 ? ` (extras: ${shownStartExtras.join(', ')})` : '';
      const permNote = permissionNote(session);
      const startModelNote = startModel ? ` on ${aliasLabel(startModel)}` : '';
      const worktreeNote = startedWorktree ? `\n${worktreeHeaderLine(session.worktree)}` : '';
      await sendReply(`${agentLabel(selectedAgent)} session started${startModelNote} in a new conversation${extrasNote}${permNote}.${matronMdNote(session)}${worktreeNote}`);
      if (startedWorktree) {
        if (startedWorktree.plan) void fileWorktreeConsentCard(session, startedWorktree);
        // Submodules, LFS and an approved setup script, after the start.
        startedWorktree.background().then((notes) => {
          if (notes.length) session.sendCallback?.(notes.join('\n'));
        }).catch((e) => {
          try { console.warn(`[worktree] background steps failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
        });
      }
      break;
    }

    case '!stop': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session.');
        return;
      }
      // A deliberate !stop is a turn END, not an interruption — there is
      // nothing to carry on, so drop the marker. This is NOT done inside
      // killSession: /restart and /switch reuse it and their turns genuinely
      // WERE interrupted, so those must keep the marker and get a card.
      // Note this class of turn-end never clears session.busy at all (the kill
      // path has no busy = false for print/iv), so it is invisible to a
      // `session.busy = false` grep.
      inflightMarker.noteTurnEnd(journalConvoIdFor(session));
      await stopSessionAndConfirm({
        sessions,
        roomId,
        kill: () => killSession(session),
        settle: () => {
          journalSessionState(session, 'done');
          journalActivity(session, 'idle');
          journalEvictConvoInput(session);
        },
        sendReply,
      });
      break;
    }

    case '!restart': {
      const existing = sessions.get(roomId);
      if (!existing || !existing.alive) {
        await sendReply('No active session. Use !start to begin.');
        return;
      }
      // /restart accepts the same MCP-extras flags as /start so you can
      // toggle browser tools on mid-conversation without losing the
      // session ID. Passing no flags preserves whatever extras the session
      // already has — set in-memory and falling back to the persisted
      // value if the bridge was restarted in between.
      const { force: restartForced, rest: restartArgs } = extractForceFlag(parts.slice(1));
      const { bypass: restartBypass, rest: restartAfterBypass } = extractBypassFlag(restartArgs);
      const { extras: restartFlagExtras, rest: restartAfterMcp } = extractMcpExtraFlags(restartAfterBypass, KNOWN_MCP_EXTRAS);
      const restartAgentFlags = extractAgentFlag(restartAfterMcp);
      if (restartAgentFlags.error) {
        await sendReply(restartAgentFlags.error);
        return;
      }
      if (restartAgentFlags.agent && restartAgentFlags.agent !== existing.agent) {
        await sendReply(`A ${agentLabel(existing.agent)} conversation can't be resumed by ${agentLabel(restartAgentFlags.agent)}. Use /start --${restartAgentFlags.agent} for a new conversation.`);
        return;
      }
      const restartModelFlag = extractModelFlag(restartAgentFlags.rest);
      if (existing.agent === AGENT_CODEX && restartModelFlag.present) {
        await sendReply(CODEX_MODEL_FLAG_REFUSAL);
        return;
      }
      if (restartModelFlag.error) {
        await sendReply(restartModelFlag.error);
        return;
      }
      if (existing.agent === AGENT_CODEX && !CODEX_APP_SERVER && restartFlagExtras.length > 0) {
        await sendReply('--browser is a Claude-only session extra. Codex uses MCP servers from its own config.');
        return;
      }
      // Mid-turn without --force: park the restart instead of killing the
      // in-flight turn (a /restart right after /compact used to cancel the
      // compaction). The stash replays the ORIGINAL args — forced, so it
      // can't re-defer — through handleCommand at whichever turn-end seam
      // fires first (iv onTurnEnd, print-mode 'result', finishCodexTurn);
      // see dispatchDeferredCommand. Validation above already ran, so a bad
      // flag combination is refused now, not at turn end. A repeat /restart
      // while one is parked just refreshes the stash with the newer args.
      if (existing.busy && !restartForced) {
        // One deferred slot, shared with /model: replacing a different
        // parked command says so, mirroring the /login parked-slash notices.
        const previousParked = existing._deferredCommandText;
        existing._deferredCommandText = ['!restart', '--force', ...restartArgs].join(' ');
        const replacedNote = previousParked && !previousParked.startsWith('!restart')
          ? ` (replacing the queued /${previousParked.slice(1).split(' ')[0]})`
          : '';
        await sendReply(`Waiting for turn to finish before restarting${replacedNote}. Send again with --force to restart immediately.`);
        return;
      }
      if (mediaGateActive(existing)) {
        await sendReply(INFLIGHT_MEDIA_REPLACE_REFUSAL);
        return;
      }
      // A forced restart discards any parked one along with `existing` —
      // recreateSession copies fields onto the replacement explicitly, and
      // _deferredCommandText is deliberately not among them.
      const carriedExtras = Array.isArray(existing.mcpExtras) ? existing.mcpExtras : null;
      const effectiveRestartExtras = restartFlagExtras.length > 0
        ? restartFlagExtras
        : (carriedExtras || []);
      const restartSessionId = existing.claudeSessionId;
      const restartWorkdir = existing.workdir;
      await sendReply(plain('restartingChat') ?? `🔄 Restarting ${agentLabel(existing.agent)} session...`);
      const restarted = recreateSession(roomId, {
        mcpExtras: effectiveRestartExtras,
        // No --model preserves the live model: recreateSession already
        // carries existing.currentModel across the swap.
        ...(restartModelFlag.model ? { model: restartModelFlag.model } : {}),
        // Pass undefined (not a coerced false) when nothing was persisted, so
        // a pre-feature session falls through to the box default instead of
        // being forced into auto mode by the coercion.
        bypass: restartBypass != null ? restartBypass
          : (typeof existing.bypassMode === 'boolean' ? existing.bypassMode : undefined),
      }, { sendReply });
      // Refused at teardown (an attachment arrived during the reply await):
      // recreateSession already said so; don't announce a restart.
      if (!restarted) return;
      // Persist AFTER the recreate: recreateSession persists mid-flight from
      // the replacement's live snapshot, which cannot know the new model yet.
      if (restartModelFlag.model && restarted) {
        restarted.currentModel = restartModelFlag.model;
        persistSession(roomId, restarted.claudeSessionId, restarted.workdir, restarted.originRoomId,
          { model: restartModelFlag.model, ...explicitModelFlag(restartModelFlag.model) });
      }
      const shownRestartExtras = effectiveExtras(effectiveRestartExtras, DEFAULT_MCP_EXTRAS).filter((e) => !restarted.skippedMcpExtras?.includes(e));
      const extrasLine = shownRestartExtras.length > 0
        ? `\nExtras: ${shownRestartExtras.join(', ')}`
        : '';
      const restartModelLine = restartModelFlag.model ? `\nModel: ${aliasLabel(restartModelFlag.model)}` : '';
      const restartPermNote = permissionNote(restarted);
      const restartedLine = `${agentLabel(existing.agent)} session restarted.\nSession: ${restartSessionId ? restartSessionId.slice(0, 8) + '...' : '(new)'}\nWorkdir: ${restartWorkdir}${matronMdNote(restarted)}${extrasLine}${restartModelLine}${restartPermNote}`;
      // Tagged for the apps (the summary is its first line); a restart with
      // no live replacement session keeps the plain reply.
      if (!restarted || !sendKindNotice(restarted, 'restart', restartedLine)) await sendReply(restartedLine);
      break;
    }

    case '!resume': {
      const { bypass: resumeBypass, rest: resumeAfterBypass } = extractBypassFlag(parts.slice(1));
      const { extras: resumeExtras, rest: resumeAfterMcp } = extractMcpExtraFlags(resumeAfterBypass, KNOWN_MCP_EXTRAS);
      const resumeAgentFlags = extractAgentFlag(resumeAfterMcp);
      if (resumeAgentFlags.error) {
        await sendReply(resumeAgentFlags.error);
        return;
      }
      // Parsed here so the session-id positional below is read from a token
      // list with the flag removed; the agent-dependent checks wait until
      // selectedAgent is final (an id prefix can pick the agent for you).
      const resumeModelFlag = extractModelFlag(resumeAgentFlags.rest);
      const resumeArg = resumeModelFlag.rest[0]?.replace(/\.+$/, '') || undefined;

      if (!resumeArg) {
        // A --model typed with nothing to resume must be answered, not
        // dropped: without this the sessions list below is the reply to
        // `/resume --model`, `/resume --model gpt-5` and a perfectly valid
        // `/resume --model opus` alike (Bugbot, PR #243). There is no session
        // id here to infer an agent from, so the flag is judged against the
        // room's own agent — the same inputs the full resume below starts
        // from, minus the id-prefix inference it has and this branch cannot.
        if (resumeModelFlag.present) {
          const listAgent = resolveAgent({
            option: resumeAgentFlags.agent,
            persisted: sessions.get(roomId)?.agent || getPersistedSession(roomId)?.agent,
            fallback: defaultAgentNow(),
          });
          if (listAgent === AGENT_CODEX) {
            await sendReply(CODEX_MODEL_FLAG_REFUSAL);
            return;
          }
          if (resumeModelFlag.error) {
            await sendReply(resumeModelFlag.error);
            return;
          }
          // Valid alias, nothing to apply it to. Say so, then still show the
          // list — it is what you need in order to name a session.
          await sendReply(`--model applies to the session you resume, so it needs one: /resume <n|id> --model ${resumeModelFlag.model}.`);
        }
        // No arg — show sessions list inline
        const flag = resumeAgentFlags.agent ? ` --${resumeAgentFlags.agent}` : '';
        await handleCommand(roomId, `!sessions${flag}`, sendReply);
        return;
      }

      const currentSession = sessions.get(roomId);
      const prev = getPersistedSession(roomId);
      const resumeWorkdir = currentSession?.workdir || prev?.workdir || DEFAULT_WORKDIR;
      let resumeSessionId;
      let actualWorkdir = resumeWorkdir;
      let resumePersisted = null;
      let selectedAgent = resolveAgent({
        option: resumeAgentFlags.agent,
        persisted: currentSession?.agent || prev?.agent,
        fallback: defaultAgentNow(),
      });
      const num = /^\d+$/.test(resumeArg) ? parseInt(resumeArg, 10) : NaN;
      const rejectAmbiguousResume = async () => {
        await sendReply(
          `Session prefix ${resumeArg} matches multiple sessions. Use a longer ID and specify --claude or --codex.`,
        );
      };

      // An explicit ID prefix can identify a persisted Codex thread even
      // when the caller omitted --codex. Numeric selection remains scoped to
      // the selected/default agent because numbers are list-relative.
      if (!resumeAgentFlags.agent && isNaN(num)) {
        const codexMatches = matchSessionIdPrefix(
          listPersistedAgentSessions(AGENT_CODEX),
          resumeArg,
        ).matches;
        const persistedClaudeMatches = matchSessionIdPrefix(
          listPersistedAgentSessions(AGENT_CLAUDE),
          resumeArg,
        ).matches;
        const inferredClaudeDir = projectDirFor(resumeWorkdir);
        const localClaudeMatches = await pathExists(inferredClaudeDir)
          ? matchSessionIdPrefix(await listSessionIdsByMtime(inferredClaudeDir), resumeArg).matches
          : [];
        const claudeMatches = new Set([
          ...localClaudeMatches,
          ...persistedClaudeMatches.map(entry => entry.sessionId),
        ]);
        if (codexMatches.length + claudeMatches.size > 1) {
          await rejectAmbiguousResume();
          return;
        }
        if (codexMatches.length === 1) selectedAgent = AGENT_CODEX;
        else if (claudeMatches.size === 1) selectedAgent = AGENT_CLAUDE;
      }

      if (selectedAgent === AGENT_CODEX && resumeModelFlag.present) {
        await sendReply(CODEX_MODEL_FLAG_REFUSAL);
        return;
      }
      if (resumeModelFlag.error) {
        await sendReply(resumeModelFlag.error);
        return;
      }
      if (selectedAgent === AGENT_CODEX) {
        if (!CODEX_APP_SERVER && resumeExtras.length > 0) {
          await sendReply('--browser is a Claude-only session extra. Codex uses MCP servers from its own config.');
          return;
        }
        let localEntries;
        try { localEntries = await availableCodexThreads(isNaN(num) ? null : resumeWorkdir, { cached: !isNaN(num), roomId }); }
        catch { localEntries = listPersistedAgentSessions(AGENT_CODEX, isNaN(num) ? null : resumeWorkdir); }
        if (!isNaN(num)) {
          if (num < 1 || num > localEntries.length) {
            await sendReply(`Codex session number not found: ${resumeArg}\nUse /sessions --codex to list bridge-owned Codex sessions.`);
            return;
          }
          resumePersisted = localEntries[num - 1];
        } else {
          const resolution = matchSessionIdPrefix(
            localEntries,
            resumeArg,
          );
          if (resolution.ambiguous) {
            await rejectAmbiguousResume();
            return;
          }
          resumePersisted = resolution.match;
        }
        if (!resumePersisted) {
          await sendReply(`Codex session not found: ${resumeArg}\nUse /sessions --codex to list bridge-owned Codex sessions.`);
          return;
        }
        resumeSessionId = resumePersisted.sessionId;
        actualWorkdir = resumePersisted.workdir || resumeWorkdir;
      } else {
        const projectDir = projectDirFor(resumeWorkdir);

        // Async id resolution (issue #102): metadata is statted once per
        // transcript and sorted without synchronous work in the comparator.
        // A missing current-workdir directory is not terminal for an ID
        // lookup: bridge persistence may point to the transcript's original
        // workdir. Numeric selections remain scoped to the current workdir.
        const files = await pathExists(projectDir)
          ? await listSessionIdsByMtime(projectDir)
          : [];
        if (!isNaN(num)) {
          if (num < 1 || num > files.length) {
            await sendReply(`Claude session number not found: ${resumeArg}\nUse /sessions --claude to list available sessions.`);
            return;
          }
          resumeSessionId = files[num - 1];
        } else {
          const currentMatches = matchSessionIdPrefix(files, resumeArg).matches;
          const persistedMatches = matchSessionIdPrefix(
            listPersistedAgentSessions(AGENT_CLAUDE),
            resumeArg,
          ).matches;
          const candidateIds = new Set([
            ...currentMatches,
            ...persistedMatches.map(entry => entry.sessionId),
          ]);
          if (candidateIds.size > 1) {
            await rejectAmbiguousResume();
            return;
          }
          const matchId = [...candidateIds][0] || null;
          const foundEntry = persistedMatches.find(entry => entry.sessionId === matchId) || null;
          if (matchId && currentMatches.includes(matchId)) {
            resumeSessionId = matchId;
            resumePersisted = foundEntry;
          } else if (matchId && foundEntry?.workdir) {
            const altDir = projectDirFor(foundEntry.workdir);
            const altFile = path.join(altDir, `${foundEntry.sessionId}.jsonl`);
            if (await pathExists(altFile)) {
              resumeSessionId = foundEntry.sessionId;
              actualWorkdir = foundEntry.workdir;
              resumePersisted = foundEntry;
            }
          }
          if (!resumeSessionId) {
            await sendReply(`Claude session not found: ${resumeArg}\nUse /sessions --claude to list available sessions.`);
            return;
          }
        }
      }

      // Resolve the bridge-owned record by provider-specific state before
      // checking live rooms or creating a replacement room. The top-level
      // sessionId only names whichever provider was active when that record
      // was last written; the requested native ID may live in agentSessions.
      resumePersisted ||= findPersistedAgentSession(selectedAgent, resumeSessionId);
      const resumeConvoId = resumePersisted?.journalConvoId || null;

      // Check if there's already an active room for this agent session.
      for (const activeSession of sessions.values()) {
        if (activeSession.claudeSessionId === resumeSessionId && activeSession.alive) {
          await sendReply(`Session ${resumeSessionId.slice(0, 8)}… is already active in another conversation.`);
          return;
        }
        if (resumeConvoId && journalConvoIdFor(activeSession) === resumeConvoId && activeSession.alive) {
          await sendReply(`Conversation ${resumeConvoId.slice(0, 8)}… is already active in another room.`);
          return;
        }
      }

      // Mint a fresh conversation id for the resumed session
      const sessionRoomId = newSessionConvoId();

      const shortId = resumeSessionId.slice(0, 8);
      const summary = selectedAgent === AGENT_CODEX
        ? (resumePersisted?.summary || '')
        : await getSessionSummary(resumeSessionId, actualWorkdir);
      // Prefix with the id being resumed — session.claudeSessionId isn't set
      // until the agent's first event, well after this rename runs. The 🐣
      // marker is inferred from the persisted record's title: the live
      // spawnedByAgent flag died with the original process.
      // A conversation that already earned its LLM title keeps it (the title
      // is generated once): the persisted flag, or for a record from before
      // the flag, its last title read the careful way.
      const resumedHint = resumePersisted?.journalTitleHint;
      const resumedTitleEarned = recordTitleEarned(resumePersisted, { serverLabel: SERVER_LABEL });
      const roomName = resumedTitleEarned && typeof resumedHint === 'string' && resumedHint.trim()
        ? resumedHint
        : withSessionShort(resumeSessionId, summary
          ? `${summary.slice(0, 50)}${summary.length > 50 ? '…' : ''}`
          : `Resumed ${shortId}`,
        titleMarkerFor({ _journalTitleHint: resumedHint }));

      const sessionSendReply = (reply, options) => sendToRoom(sessionRoomId, reply, options);
      const sessionSendButtons = (prompt, buttons, mode, payload) =>
        sendButtonMessage(sessionRoomId, prompt, buttons, mode, payload);

      // Inherit the resumed session's previously persisted extras unless the
      // user is explicitly overriding via the command line; this lets a
      // resume "just work" if /start --browser was used originally.
      const resumeHistory = Array.isArray(resumePersisted?.chatHistory)
        ? resumePersisted.chatHistory
        : [];
      const resumeState = getPersistedAgentState(
        resumePersisted,
        selectedAgent,
        resumeHistory.length,
      );
      const inheritedAgentSessions = mergeAgentStates(resumePersisted?.agentSessions, {
        [selectedAgent]: {
          ...resumeState,
          sessionId: resumeSessionId,
        },
      });
      const effectiveResumeExtras = resumeExtras.length > 0
        ? resumeExtras
        : resumeState.mcpExtras;
      // A removed bridge-made worktree cannot be resumed (see createSession).
      const removedWorktree = worktreeRemovedForResume(actualWorkdir, selectedAgent, resumeSessionId);
      if (removedWorktree) {
        await sendReply(new WorktreeRemovedError(removedWorktree).message);
        return;
      }
      const session = createSession(sessionRoomId, actualWorkdir, resumeSessionId, {
        agent: selectedAgent,
        // An explicit --model overrides what this session last ran on.
        model: resumeModelFlag.model || resumeState.model,
        mcpExtras: effectiveResumeExtras,
        journalConvoId: resumePersisted?.journalConvoId,
        agentSessions: inheritedAgentSessions,
        ...(selectedAgent === AGENT_CLAUDE
          ? { interactive: resumeState.interactiveMode, effort: resumePersisted?.claudeEffort }
          : {}),
        // Same undefined-not-false rule as the /restart site above. Read
        // back from the sessions file, so it may only lower permissions
        // (trustedPersistedBypass); a bypass above an auto box default
        // falls to that default here.
        bypass: resumeBypass != null ? resumeBypass
          : trustedPersistedBypass(resumePersisted?.bypassMode, DEFAULT_BYPASS_MODE).bypass,
      });
      session.originRoomId = roomId;
      session.firstMessageCaptured = true; // don't re-rename on first message
      session.lastUserZone = resumedZone(resumePersisted, session.journalConvoId);
      session.chatHistory = resumeHistory;
      session.pinnedSummaryText = resumePersisted?.pinnedSummaryText || '';
      session.pinnedSummaryEventId = resumePersisted?.pinnedSummaryEventId || null;
      session.lastSummaryMsgCount = resumePersisted?.lastSummaryMsgCount || 0;
      // Set before the rename below persists the record: false when the
      // resume title is not an LLM one, so the next pass earns one.
      session._llmTitleEarned = resumedTitleEarned;
      session.lastRosterText = resumePersisted?.lastRosterText || '';
      session.sendCallback = sessionSendReply;
      session.sendButtonMessage = sessionSendButtons;
      session._agentSessions = inheritedAgentSessions;
      // The model this session just spawned with IS its current model — the
      // spawn already carries --model. Without this the persist below writes
      // `model: session.currentModel || null` as null and the selection is
      // dropped on the next resume, --model flag or carried value alike.
      const resumedModel = resumeModelFlag.model || resumeState.model || null;
      if (resumedModel) session.currentModel = resumedModel;
      hydrateAgentState(session, {
        ...(resumePersisted || {}),
        agent: selectedAgent,
        agentSessions: inheritedAgentSessions,
      });
      // Rename after the session exists (not before) so updateRoomName's
      // roomId -> session lookup — used to journal-mirror the title — finds it.
      await updateRoomName(sessionRoomId, roomName);

      // Persist immediately — we already know the agent session ID.
      // session.workdir, not actualWorkdir: createSession may have degraded a
      // missing workdir to a fallback, and persisting the missing path would
      // re-trigger the fallback warning on the next spawn (every other
      // persistSession site already passes session.workdir).
      persistSession(sessionRoomId, resumeSessionId, session.workdir, roomId, {
        agent: selectedAgent,
        agentSessions: inheritedAgentSessions,
        journalConvoId: session.journalConvoId,
        chatHistory: session.chatHistory,
        pinnedSummaryText: session.pinnedSummaryText,
        pinnedSummaryEventId: session.pinnedSummaryEventId,
        lastSummaryMsgCount: session.lastSummaryMsgCount || 0,
        lastRosterText: session.lastRosterText || '',
        llmTitleEarned: session._llmTitleEarned,
        model: session.currentModel || null,
        // Only a --model typed now is a fresh pick; resumeState.model may be
        // a model Claude merely reported, so it must not be marked explicit
        // on that basis. But !resume always mints a new room id, so this
        // persistSession call has no prior record at that id to merge over —
        // without carrying resumePersisted.modelExplicit forward, an
        // explicit pick made before the resume is silently lost.
        ...explicitModelFlagForResume(resumeModelFlag.model, resumePersisted),
        interactiveMode: selectedAgent === AGENT_CLAUDE ? !!session.iv : undefined,
        mcpExtras: session.mcpExtras,
        totalUsage: session.totalUsage,
        turnCount: session.turnCount,
      });

      const resumePermNote = permissionNote(session);
      const resumeModelLine = resumeModelFlag.model ? `\nModel: ${aliasLabel(resumeModelFlag.model)}` : '';
      await sendReply(`Resuming ${agentLabel(selectedAgent)} session ${shortId}… in a new conversation${resumePermNote}.`);
      const resumePlain = `Resuming ${agentLabel(selectedAgent)} session ${shortId}…\nWorkdir: ${session.workdir}${matronMdNote(session)}${resumeModelLine}${resumePermNote}\n\nSend any message to continue.`;
      await sessionSendReply(resumePlain);
      break;
    }

    case '!workdir': {
      const { bypass: workdirBypass, rest: workdirAfterBypass } = extractBypassFlag(parts.slice(1));
      const { extras: workdirExtras, rest: workdirAfterMcp } = extractMcpExtraFlags(workdirAfterBypass, KNOWN_MCP_EXTRAS);
      const workdirAgentFlags = extractAgentFlag(workdirAfterMcp);
      if (workdirAgentFlags.error) {
        await sendReply(workdirAgentFlags.error);
        return;
      }
      const workdirModelFlag = extractModelFlag(workdirAgentFlags.rest);
      const selectedAgent = resolveAgent({ option: workdirAgentFlags.agent, fallback: defaultAgentNow() });
      if (selectedAgent === AGENT_CODEX && !CODEX_APP_SERVER && workdirExtras.length > 0) {
        await sendReply('--browser is a Claude-only session extra. Start Codex without --browser; Codex uses MCP servers from its own config.');
        return;
      }
      if (selectedAgent === AGENT_CODEX && workdirModelFlag.present) {
        await sendReply(CODEX_MODEL_FLAG_REFUSAL);
        return;
      }
      if (workdirModelFlag.error) {
        await sendReply(workdirModelFlag.error);
        return;
      }
      const workdirModel = workdirModelFlag.model;
      // Joined, not [0]: a workdir may contain spaces.
      const newDir = workdirModelFlag.rest.join(' ');
      if (!newDir) {
        const session = sessions.get(roomId);
        const current = session?.workdir || DEFAULT_WORKDIR;
        await sendReply(`Current workdir: ${current}\n\nUsage: !workdir <path>`);
        return;
      }

      const resolved = path.resolve(expandHome(newDir));

      try {
        const stat = fs.statSync(resolved);
        if (!stat.isDirectory()) {
          await sendReply(`Not a directory: ${resolved}`);
          return;
        }
      } catch {
        await sendReply(`Directory not accessible: ${resolved}`);
        return;
      }

      // Mint a fresh conversation id for this session
      const sessionRoomId = newSessionConvoId();

      const sessionSendReply = (reply, options) => sendToRoom(sessionRoomId, reply, options);
      const sessionSendButtons = (prompt, buttons, mode, payload) =>
        sendButtonMessage(sessionRoomId, prompt, buttons, mode, payload);

      const session = createSession(sessionRoomId, resolved, undefined, {
        agent: selectedAgent, mcpExtras: workdirExtras,
        ...(workdirModel ? { model: workdirModel } : {}),
        ...(workdirBypass != null ? { bypass: workdirBypass } : {}),
      });
      session.originRoomId = roomId;
      session.sendCallback = sessionSendReply;
      session.sendButtonMessage = sessionSendButtons;
      // Same rule as !start: set currentModel before persisting (the live
      // snapshot reads it) and pass model through the explicit `extra`.
      if (workdirModel) session.currentModel = workdirModel;
      if ((workdirExtras.length > 0 || workdirModel) && session.claudeSessionId) {
        persistSession(sessionRoomId, session.claudeSessionId, session.workdir, roomId,
          workdirModel ? { model: workdirModel, ...explicitModelFlag(workdirModel) } : undefined);
      }

      const workdirPermNote = permissionNote(session);
      const workdirModelLine = workdirModel ? `\nModel: ${aliasLabel(workdirModel)}` : '';
      await sendReply(`${agentLabel(selectedAgent)} session started in a new conversation${workdirPermNote}.\nWorkdir: ${resolved}${workdirModelLine}`);
      const wdPlain = `${agentLabel(selectedAgent)} session started.\nWorkdir: ${resolved}${matronMdNote(session)}${workdirModelLine}${workdirPermNote}\n\nSend any message to interact with ${agentLabel(selectedAgent)}.`;
      await sessionSendReply(wdPlain);
      break;
    }

    case '!status': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Send !start to begin.');
        return;
      }
      let codexDetails = '';
      if (session.agent === AGENT_CODEX) {
        await Promise.all([refreshCodexMetadata(session), refreshCodexTelemetry(session)]);
        const options = codexSessionOptions(session);
        const u = codexUsageFor(session);
        codexDetails = `\nModel: ${options.model || 'config default'}\nEffort: ${options.effort || 'config default'}` +
          `\nTokens: ${(u.input_tokens + u.output_tokens).toLocaleString()}`;
        if (session._lastContextTokens != null && session._codexContextWindow) {
          codexDetails += `\nContext: ${session._lastContextTokens.toLocaleString()} / ${session._codexContextWindow.toLocaleString()}`;
        }
      }
      const uptimeMs = Date.now() - session.startedAt;
      const shortId = session.claudeSessionId ? session.claudeSessionId.slice(0, 8) + '…' : '(pending)';
      const busyText = session.busy ? 'yes' : 'no';

      const plainStatus =
        `Session active\nAgent: ${agentLabel(session.agent)}\nWorkdir: ${session.workdir}${matronMdNote(session)}${session.worktree ? `\n${worktreeHeaderLine(session.worktree)}` : ''}\nSession ID: ${shortId}\n` +
        `Uptime: ${formatDuration(uptimeMs)}\nRestarts: ${session.restartCount}/3\nBusy: ${busyText}${codexDetails}`;

      await sendReply(plainStatus);
      break;
    }

    case '!show':
    case '!show_working':
    case '!working': {
      const session = sessions.get(roomId);
      if (!session) {
        await sendReply('No active session.');
        break;
      }
      session.showWorking = !session.showWorking;
      await sendReply(`Tool call visibility: ${session.showWorking ? 'ON — will show working' : 'OFF — hidden'}`);
      break;
    }

    case '!sessions': {
      const currentSession = sessions.get(roomId);
      const prev = getPersistedSession(roomId);
      const workdir = currentSession?.workdir || prev?.workdir || DEFAULT_WORKDIR;
      const sessionAgentFlags = extractAgentFlag(parts.slice(1));
      if (sessionAgentFlags.error) {
        await sendReply(sessionAgentFlags.error);
        break;
      }
      if (sessionAgentFlags.rest.length > 0) {
        await sendReply('Usage: /sessions [--claude|--codex]');
        break;
      }
      const selectedAgent = resolveAgent({
        option: sessionAgentFlags.agent,
        persisted: currentSession?.agent || prev?.agent,
        fallback: defaultAgentNow(),
      });

      let items;
      if (selectedAgent === AGENT_CODEX) {
        try { items = (await availableCodexThreads(workdir, { roomId })).slice(0, 15); }
        catch {
          await sendReply('Could not list native Codex threads; showing bridge-recorded sessions only.');
          items = listPersistedAgentSessions(AGENT_CODEX, workdir).slice(0, 15);
          codexThreadLists.set(`${roomId}:${workdir}`, items);
        }
      } else {
        const projectDir = projectDirFor(workdir);
        if (!(await pathExists(projectDir))) {
          await sendReply('No Claude sessions found for this workdir.');
          break;
        }
        // Bounded listing (lib/session-summary.js): stat + sort by mtime
        // first, then read summaries for only the 15 newest transcripts.
        items = await listSessionSummaries(projectDir, { limit: 15 });
      }

      if (items.length === 0) {
        await sendReply(`No ${agentLabel(selectedAgent)} sessions found for this workdir.`);
        break;
      }

      const activeId = currentSession?.claudeSessionId;

      const plainList = items.map((s, i) => {
        const date = sessionDate(s.modified, zoneFor(currentSession));
        const shortId = s.sessionId.slice(0, 8);
        const active = s.sessionId === activeId ? ' ⚡' : '';
        const desc = s.summary ? ` — ${s.summary}` : '';
        return `${i + 1}. ${shortId} ${date}${active}${desc}`;
      }).join('\n');

      const agentFlag = `--${selectedAgent}`;
      const plainText = `${agentLabel(selectedAgent)} sessions for ${workdir}:\n\n${plainList}\n\nUse /resume ${agentFlag} <number> or /resume ${agentFlag} <id> to resume.`;
      await sendReply(plainText);
      break;
    }

    case '!help': {
      const plainHelp =
        `Available commands:\n\n` +
        `/start [--claude|--codex] — Start a new session (creates a new room)\n` +
        `/start [--claude|--codex] <workdir> — Start in a specific directory\n` +
        `/start --browser [workdir] — Add the chrome-devtools MCP (browser tools); off by default to save ~400M\n` +
        `/start --worktree <name> [workdir] — Start in a fresh git worktree (.claude/worktrees/<name>, branch wt/<name>); off unless asked\n` +
        `/start --auto [workdir] — Run with auto permission mode + Matron permission cards instead of the default --dangerously-skip-permissions (--bypass switches back); also accepted by /restart, /resume, /workdir\n` +
        `/start --model <alias> [workdir] — Start on a specific Claude model (${VALID_ALIAS_HINT}, or a full claude-* name); also accepted by /restart, /resume, /workdir. Claude only\n` +
        `/stop — Stop the current session\n` +
        `/restart — Restart the session once the current turn finishes; --force restarts immediately (--browser/--bypass/--auto also accepted)\n` +
        `/resume [--claude|--codex] <n|id> — Resume a session from that agent\n` +
        `/sessions [--claude|--codex] — List past sessions for an agent\n` +
        `/workdir [--claude|--codex] <path> — Start a session in a different directory\n` +
        `/status — Show current session info\n` +
        `/agent — Show the current agent\n` +
        `/switch <claude|codex> — Hand this conversation to the other agent\n` +
        `/working — Toggle tool call visibility\n` +
        `/mcp — Show MCP server status\n` +
        `/model — Show current model\n` +
        `/effort [level] — Show or set effort level\n` +
        `/mode [interactive|print] — Show or switch interactive vs non-interactive\n` +
        `/login — Log in to your Anthropic account (auto-switches to interactive mode)\n` +
        `/logout — Log out of your Anthropic account (auto-switches to interactive mode)\n` +
        `/design-login — Authorize Claude Design access (auto-switches to interactive mode)\n` +
        `/cost — Show session cost\n` +
        `/usage — Show token usage\n` +
        `/limits — Show subscription usage limits (session & weekly)\n` +
        `/timer <duration|time> <message> — Send a message to this chat later (e.g. /timer 2h hey, /timer 30m /compact, /timer 09:00 standup, /timer 12:10am ping); /timer lists, /timer cancel <id|all> cancels\n` +
        `/tools — List available tools\n` +
        `/sleep — Stop this machine now, with a confirmation button (needs MATRON_SLEEP_COMMAND)\n` +
        `/permissions — List session-allowed tools; /permissions revoke <name> (or all) removes a grant\n` +
        `/help — Show this help message\n\n` +
        `Each /start, /resume, and /workdir creates a new session.\n` +
        `Room names show the server (${SERVER_LABEL}) and first message summary.\n\n` +
        `While the agent is working:\n` +
        `  Messages are queued automatically\n` +
        `  Send "interrupt" to force interrupt\n` +
        `  !esc — cancel the current turn without killing the session\n\n` +
        `Send any other text to chat with the selected coding agent.\n` +
        `You can also send photos and documents (PDFs, images, text files).`;

      await sendReply(plainHelp);
      break;
    }

    case '!agent': {
      const session = sessions.get(roomId);
      const arg = normalizeAgent(parts[1]);
      if (!session || !session.alive) {
        await sendReply(`Default agent: ${agentLabel(defaultAgentNow())}\n\nStart one with /start --codex or /start --claude.`);
        break;
      }
      if (!parts[1]) {
        await sendReply(`Agent: ${agentLabel(session.agent)}\n\nUse /switch ${otherAgent(session.agent)} to hand this conversation to ${agentLabel(otherAgent(session.agent))}.`);
        break;
      }
      if (!arg) {
        await sendReply('Usage: /agent [claude|codex]');
        break;
      }
      if (arg === session.agent) {
        await sendReply(`Already using ${agentLabel(session.agent)}.`);
        break;
      }
      await sendReply(`Use /switch ${arg} to hand this conversation from ${agentLabel(session.agent)} to ${agentLabel(arg)}.`);
      break;
    }

    case '!switch': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Start a session first.');
        break;
      }
      if (!parts[1]) {
        await sendReply(
          `Currently using ${agentLabel(session.agent)}.\n\nUsage: /switch ${otherAgent(session.agent)}`,
        );
        break;
      }
      if (parts.length > 2) {
        await sendReply('Usage: /switch <claude|codex>');
        break;
      }
      const target = normalizeAgent(parts[1].replace(/^--/, ''));
      await switchAgentSession(roomId, target, { sendReply });
      break;
    }

    case '!mcp': {
      const session = sessions.get(roomId);
      if (session?.agent === AGENT_CODEX) {
        await sendReply('Codex programmatic sessions use MCP servers from the local Codex config. Live MCP status is not included in codex exec JSON events.');
        break;
      }
      if (session?.initData?.mcp_servers) {
        const servers = session.initData.mcp_servers;
        const plainList = servers.map(s => {
          const icon = s.status === 'connected' ? '🟢' :
                       s.status === 'failed' ? '🔴' :
                       s.status === 'needs-auth' ? '🟡' : '⚪';
          return `${icon} ${s.name} — ${s.status}`;
        }).join('\n');
        await sendReply(`MCP Servers (live):\n\n${plainList}`);
      } else {
        // No initData.mcp_servers. In iv-mode there is no system/init event, so
        // live server status is never exposed — fall back to the bridge's
        // configured servers, but don't claim "no active session" when one is
        // actually running. The live set may also include servers from the
        // user's own Claude config that the bridge can't enumerate here.
        const live = !!session?.alive;
        try {
          const configPath = path.join(__dirname, 'mcp-config.json');
          const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
          const names = Object.keys(config.mcpServers || {});
          if (names.length === 0) {
            await sendReply(live
              ? "Live MCP status isn't available in interactive mode, and the bridge configures no servers."
              : 'No MCP servers configured.');
          } else {
            const list = names.map(n => `⚪ ${n} — configured`).join('\n');
            await sendReply(live
              ? `Live MCP status isn't available in interactive mode.\nBridge-configured servers:\n\n${list}\n\n(Other servers from your Claude config may also be connected.)`
              : `MCP Servers (from config, no active session):\n\n${list}\n\nStart a session to see live status.`);
          }
        } catch {
          await sendReply(live
            ? "Live MCP status isn't available in interactive mode."
            : 'No MCP config found and no active session.');
        }
      }
      break;
    }

    case '!model': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Start a session to see model info.');
        break;
      }
      const arg = parts[1];
      if (arg) {
        // `--implicit` is how a Coordinator model switch parked mid-turn
        // (applyModelSwitch explicit:false) replays without turning into a
        // user pick. A person can type it too, but there's no reason to —
        // it only downgrades this room's own pick to non-explicit.
        const implicit = parts.slice(2).includes('--implicit');
        // `--no-offer`: a switch someone else asked for (the Coordinator's
        // session_set_model) parked mid-turn — no "for new chats too?" card.
        const offer = !implicit && !parts.slice(2).includes('--no-offer');
        applyModelSwitch(roomId, session, arg, { sendReply, explicit: !implicit, offer });
        break;
      }
      const current = session.currentModel || session.initData?.model || null;
      const extra = session.initData
        ? `\nClaude Code: v${session.initData.claude_code_version || '(unknown)'}\nFast mode: ${session.initData.fast_mode_state || 'off'}`
        : '';
      const currentLine = current
        ? `Current model: ${current}`
        : (session.agent === AGENT_CODEX ? 'Current model: Codex config default' : 'Current model: (appears after the first reply)');
      if (session.agent === AGENT_CODEX) {
        const metadata = await refreshCodexMetadata(session);
        const options = codexSessionOptions(session);
        const plain = `Current model: ${options.model || 'Codex config default'}\n\n` +
          options.modelOptions.map(o => `${o.label}: /model ${o.value}`).join('\n') +
          (metadata.modelsError ? `\n\n${metadata.modelsError}\nYou can still type /model <model-id>.` : '');
        if (session.sendButtonMessage) {
          session.sendButtonMessage(codexModelCardQuestion(options, metadata), options.modelOptions.map((o, i) => ({
            id: `codex-model-${i}`, label: o.label, value: `model:${o.value}`,
          })), 'pick_one');
        } else await sendReply(plain);
      } else if (session.iv) {
        // A live TUI means switching works. Prefer buttons, but fall back to a
        // typed-command hint when no button channel is wired (e.g. some
        // auto-started sessions) — never claim "needs interactive mode" here.
        if (session.sendButtonMessage) {
          session.sendButtonMessage(`${currentLine}${extra}`, modelButtons(), 'pick_one');
        } else {
          await sendReply(`${currentLine}${extra}\n\nType /model <name> to switch (e.g. /model sonnet). Options: ${VALID_ALIAS_HINT}.`);
        }
      } else if (session.sendButtonMessage) {
        session.sendButtonMessage(`${currentLine}${extra}`, modelButtons(), 'pick_one');
      } else {
        await sendReply(`${currentLine}${extra}\n\nType /model <name> to switch (restarts to apply). Options: ${VALID_ALIAS_HINT}.`);
      }
      break;
    }

    case '!mode': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Start a session first.');
        break;
      }
      if (session.agent === AGENT_CODEX) {
        await sendReply('Mode: programmatic (codex exec --json). Interactive Codex mode is not part of this first integration.');
        break;
      }
      const currentInteractive = !!session.iv;
      const arg = parts[1];
      if (!arg) {
        const line = `Mode: ${modeLabel(currentInteractive)}`;
        if (session.sendButtonMessage) {
          session.sendButtonMessage(line, modeButtons(currentInteractive), 'pick_one');
        } else {
          await sendReply(`${line}\n\nType /mode interactive or /mode print to switch.`);
        }
        break;
      }
      const target = normalizeModeArg(arg);
      if (!target) {
        await sendReply('Usage: /mode interactive | /mode print');
        break;
      }
      const wantInteractive = target === 'interactive';
      applyModeSwitch(roomId, session, wantInteractive, { sendReply });
      break;
    }

    // /login and /logout are claude-native TUI commands — the bridge only
    // intercepts them because they're unusable from print mode (stream-json
    // input has no login dialog). An interactive session gets the command
    // typed straight into its PTY; a print session is switched to
    // interactive first and the command runs once the resumed TUI is
    // idle-ready (parked on _postReadySlashCommand, consumed by
    // startResumeReadyWatcher's finish). Typing uses iv.sendText directly,
    // NOT sendToSession: account commands run no claude turn, so no Stop
    // hook would ever clear `busy` — the same failure class /effort works
    // around (see lib/effort-command.js).
    case '!design-login':
    case '!login':
    case '!logout': {
      const cmdWord = cmd.slice(1);
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply(`No active session. /${cmdWord} runs inside a session — start one first.`);
        break;
      }
      const isDesign = cmdWord === 'design-login';
      if (isDesign && session.agent === AGENT_CODEX) {
        await sendReply('/design-login is a Claude Code command. Switch this chat to Claude (/switch claude) to run it.');
        break;
      }
      if (isDesign && session._accountFlowReturnScheduled) {
        await sendReply('Still finishing the login — send /design-login again in a few seconds.');
        break;
      }
      // Typed mid-turn, the TUI may hold the command until the turn ends, and the
      // no-sign-in-screen window would run out first. A re-run while a dialog is
      // already open (its watch exists) is let through: a pasted code can leave
      // busy set until the watch releases it.
      if (isDesign && session.busy && !session._designLoginWatch) {
        await sendReply('A turn is running — send /design-login again when it finishes.');
        break;
      }
      session._designLoginWatch?.stop();
      session._designLoginFlow = null;
      // Any session.iv — even a dead one — takes this branch: falling
      // through to the mode switch would hit planModeSwitch's "already
      // interactive" no-op (it only checks iv truthiness) and silently do
      // nothing. A dead PTY makes sendText return false, which produces the
      // explicit /restart hint instead.
      if (session.iv) {
        // Mid-resume hold: the TUI is still loading, so typing now would be
        // dropped (the same window planModeSwitch refuses /mode in). Park
        // the command instead — startResumeReadyWatcher types it the moment
        // the TUI is idle-ready.
        if (session.iv.alive && session._awaitingInputReady) {
          const previouslyParked = session._postReadySlashCommand;
          session._postReadySlashCommand = `/${cmdWord}`;
          // A parked /logout still exits claude when the watcher types it —
          // without this mark the exit-0 handler falls into the generic
          // "session ended" branch instead of confirming the logout
          // (Bugbot, PR #162). Same non-borrowing rule as the immediate
          // path: _accountFlowReturnToPrint stays whatever the flow that
          // created this iv session set it to.
          session._accountLogoutPending = cmdWord === 'logout';
          if (previouslyParked === `/${cmdWord}`) {
            await sendReply(`/${cmdWord} is already queued — it will run as soon as the session is ready.`);
          } else if (previouslyParked) {
            await sendReply(`Queued /${cmdWord} (replacing the queued ${previouslyParked}) — it will run as soon as the session is ready.`);
          } else {
            await sendReply(`The session is still resuming — /${cmdWord} will run as soon as it's ready.`);
          }
          break;
        }
        if (session.iv.sendText(`/${cmdWord}`) === false) {
          await sendReply(accountCommandNotTypedNotice(session, cmdWord));
          break;
        }
        // This branch used to be silent on success — the TUI shows the
        // command running, but a Matron user can't see the TUI, so
        // /logout appeared to do nothing (live-test round 2). Acknowledge,
        // and mark the /logout so the exit-0 handler confirms it instead of
        // reporting a generic session end. Deliberately does NOT set
        // _accountFlowReturnToPrint (Bugbot, PR #162): that flag means the
        // bridge BORROWED interactive mode from a print session and owes a
        // switch back — a user who chose interactive mode keeps it after
        // /login//logout. If this iv session IS a borrowed one, the print
        // branch below already set the flag and it stays set.
        // Assignment, not a conditional set: /login must CLEAR a stale
        // logout mark left by an earlier /logout attempt that never
        // finished, or a later clean exit would be misreported as a logout.
        session._accountLogoutPending = cmdWord === 'logout';
        if (isDesign) armDesignLoginWatch(session);
        await sendReply(isDesign ? 'Signing in to Claude Design…' : cmdWord === 'logout' ? 'Logging out…' : 'Logging in…');
        break;
      }
      // A zero-turn print chat used to be turned away here with "send any
      // message first": planModeSwitch refused to switch an unconfirmed session
      // to interactive, so the flow had nowhere to go. That refusal is gone —
      // recreateSession demotes the unresumable id to a fresh spawn on the same
      // id — and this guard has to go with it, because "say hi first" is worst
      // exactly when it bites hardest: a box whose Claude is not logged in
      // CANNOT complete a turn, so the one instruction we gave was one the user
      // could not follow. /login is now a legitimate first thing to say.
      //
      // Print mode: one concise announcement covering the whole flow — the
      // mode switch is an implementation detail, so don't narrate it in two
      // separate messages. On refusal (busy, mid-resume, no session id yet)
      // applyModeSwitch sends planModeSwitch's own message instead and
      // nothing is parked.
      const next = applyModeSwitch(roomId, session, true, {
        sendReply,
        announcement: isDesign
          ? 'Signing in to Claude Design — switching to interactive mode to complete…'
          : cmdWord === 'logout'
          ? 'Logging out — switching to interactive mode to complete…'
          : 'Logging in — switching to interactive mode to complete…',
      });
      if (next) {
        next._postReadySlashCommand = `/${cmdWord}`;
        // The bridge (not the user) chose interactive mode here, so it also
        // owns switching back: when the login-success screen is detected the
        // session returns to print mode automatically (see the auto-Enter
        // branch in handleInteractiveScreenUpdate). Survives the TUI's own
        // exit-and-restart after /logout via the auto-restart copy block.
        next._accountFlowReturnToPrint = true;
        // Logout-specific: the parked /logout exits claude; the exit-0
        // handler uses this to confirm the logout (and, with the flag
        // above, persist print mode).
        next._accountLogoutPending = cmdWord === 'logout';
      }
      break;
    }

    case '!effort': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Start a session to set the effort level.');
        break;
      }
      if (session.agent === AGENT_CODEX) {
        await refreshCodexMetadata(session);
        if (parts[1]) {
          switchEffortAndTrack(session, parts[1], sendReply);
        } else {
          const options = codexSessionOptions(session);
          const plain = `Codex effort: ${options.effort || 'config default'}\n\n` +
            options.effortLevels.map(o => `/effort ${o.value}`).join('\n');
          if (session.sendButtonMessage) {
            session.sendButtonMessage(codexEffortCardQuestion(options), options.effortLevels.map((o, i) => ({
              id: `codex-effort-${i}`, label: o.label, value: `effort:${o.value}`,
            })), 'pick_one');
          } else await sendReply(plain);
        }
        break;
      }
      const arg = parts[1];
      if (arg) {
        // A person's /effort: once it commits, offer it for new chats too.
        noteEffortDefaultOffer(roomId, arg);
        if (!session.iv) applyPrintEffortSwitch(roomId, session, arg, { sendReply });
        else if (switchEffortAndTrack(session, arg, sendReply)
                 && session._effortFlowReturnToPrint === normalizeEffortArg(arg)) {
          // The re-parked half of an /effort-from-print flow, replayed after
          // held messages (see the resume-ready watcher).
          armEffortFlowWrite(session);
        }
        break;
      }
      // No-arg: offer buttons. Bare /effort in the TUI opens a "Change effort
      // level?" arrow-menu the bridge can't drive (paste+Enter just opens it
      // and leaves it hanging), so present the levels as picker buttons and
      // dispatch the pick back through switchEffortInSession (which sends
      // `/effort <level>` inline — no picker).
      if (session.iv) {
        if (session.sendButtonMessage) {
          session.sendButtonMessage('Effort level', effortButtons(), 'pick_one');
        } else {
          await sendReply(`Type /effort <level> to set the effort level. Options: ${VALID_EFFORT_HINT}.`);
        }
      } else {
        await sendReply(`Type /effort <level> to set it: the session switches to interactive mode to apply it, then comes back (history preserved). Options: ${VALID_SPAWN_EFFORT_HINT}.`);
      }
      break;
    }

    case '!cost': {
      const session = sessions.get(roomId);
      if (!session) {
        await sendReply('No active session.');
        break;
      }
      if (session.agent === AGENT_CODEX) {
        await sendReply(`Codex exec does not report monetary cost.\nTurns: ${session.turnCount}\nUse /usage for token counts.`);
        break;
      }
      const cost = session.totalUsage.cost_usd;
      await sendReply(`Session cost: $${cost.toFixed(4)}\nTurns: ${session.turnCount}`);
      break;
    }

    case '!usage': {
      const session = sessions.get(roomId);
      if (!session) {
        await sendReply('No active session.');
        break;
      }
      if (session.agent === AGENT_CODEX) {
        await refreshCodexTelemetry(session, { force: true });
        const u = codexUsageFor(session);
        const context = session._lastContextTokens != null && session._codexContextWindow
          ? `\nContext: ${session._lastContextTokens.toLocaleString()} / ${session._codexContextWindow.toLocaleString()}` : '';
        const plain = `Codex token usage (${session._codexNativeUsage ? 'native thread' : 'bridge-recorded turns'}):\n\n` +
          `Input: ${u.input_tokens.toLocaleString()} (includes cached input)\n` +
          `Cached input: ${u.cache_read.toLocaleString()}\n` +
          `Output: ${u.output_tokens.toLocaleString()}\n` +
          (u.reasoning_tokens != null ? `Reasoning: ${u.reasoning_tokens.toLocaleString()} (included in output)\n` : '') +
          `Total: ${(u.input_tokens + u.output_tokens).toLocaleString()}\n` +
          `Bridge turns: ${session.turnCount}${context}`;
        await sendReply(plain);
        break;
      }
      const u = session.totalUsage;
      const plainUsage =
        `Token usage (cumulative):\n\n` +
        `Input: ${u.input_tokens.toLocaleString()}\n` +
        `Output: ${u.output_tokens.toLocaleString()}\n` +
        `Cache read: ${u.cache_read.toLocaleString()}\n` +
        (session.agent === AGENT_CODEX ? '' : `Cache create: ${u.cache_create.toLocaleString()}\n`) +
        `Turns: ${session.turnCount}` +
        (session.agent === AGENT_CODEX ? '' : `\nCost: $${u.cost_usd.toFixed(4)}`);
      await sendReply(plainUsage);
      break;
    }

    case '!limits': {
      // Subscription rate limits (5-hour session + weekly) aren't in the
      // stream-json the bridge parses and there's no `claude usage` subcommand,
      // so shell out to `claude -p "/usage"` and let Claude Code report them.
      // This is a global query — no active session required.
      try {
        const active = sessions.get(roomId);
        if ((active?.agent || defaultAgentNow()) === AGENT_CODEX) {
          const metadata = active
            ? await refreshCodexMetadata(active, { force: true })
            : await codexAccountReader.read(DEFAULT_WORKDIR, { force: true });
          const fallback = metadata.limitsError || 'No Codex subscription limits were returned for this account. API-key accounts may not have subscription limits.';
          const { plain } = formatLimits({ ok: metadata.limits.length > 0, lines: metadata.limits }, fallback, zoneFor(active));
          await sendReply(plain);
          break;
        }
        const cwd = active?.workdir || DEFAULT_WORKDIR;
        const raw = await fetchUsageLimitsText(cwd);
        const parsed = parseUsageLimits(raw);
        const { plain } = formatLimits(parsed, raw, zoneFor(active));
        await sendReply(plain);
      } catch (e) {
        await sendReply(`Couldn't fetch usage limits: ${e.message}`);
      }
      break;
    }

    case '!timer': {
      const session = sessions.get(roomId);
      // Deliberately NO session.alive gate (Bugbot, PR #171): timers are
      // persisted per-convo and outlive the session process, so every
      // subcommand only needs a resolvable convo id. In the window between
      // an idle reap and the process-close handler removing the map entry,
      // the session object is still here but dead — list/cancel must keep
      // working on it, and a timer SET on it is fine too (fireTimer
      // auto-resumes a dead session at delivery time anyway).
      if (!session) {
        await sendReply('No active session. Start a session to set a timer.');
        break;
      }
      const convoId = journalConvoIdFor(session);
      if (!convoId) {
        // Fresh print-mode sessions only learn their convo id from the first
        // transcript event — without one the timer would have no address to
        // fire into (or auto-resume) later.
        await sendReply("This session doesn't have a conversation id yet — send one message first, then set the timer.");
        break;
      }
      // Slice (don't rejoin parts): the scheduled message must keep the
      // user's original spacing.
      const parsed = parseTimerCommand(text.slice(parts[0].length), Date.now(), zoneFor(session));
      if (parsed.kind === 'error') {
        await sendReply(parsed.message);
        break;
      }
      if (parsed.kind === 'set') {
        const record = timerStore.add({ convoId, roomId, text: parsed.message, delayMs: parsed.delayMs });
        // See formatTimerFireAt for why the timezone name and (sometimes)
        // the date ride along.
        const at = formatTimerFireAt(record, zoneFor(session));
        const summary =
          `⏰ Timer #${record.id} set — will send "${parsed.message}" in ${formatTimerDuration(parsed.delayMs)} (at ${at}). ` +
          `It survives session restarts and idle reaping.`;
        if (session.sendButtonMessage) {
          // Confirmation card with Send-now + Cancel buttons. Taps round-trip
          // as seq-proven picker replies (timer:send:<id> / timer:cancel:<id>
          // -> lib/picker-dispatch.js -> sendTimerNowFromButton /
          // cancelTimerFromButton); /timer cancel <id> stays the typed path.
          await session.sendButtonMessage(
            summary,
            [timerSendNowButton(record.id), timerCancelButton(record.id)],
            'pick_one', timerCardPayload(record, summary));
        } else {
          await sendReply(`${summary} /timer lists, /timer cancel ${record.id} cancels.`);
        }
        break;
      }
      if (parsed.kind === 'cancel') {
        const cancelled = timerStore.cancel(convoId, parsed.which);
        if (!cancelled.length) {
          await sendReply(parsed.which === 'all'
            ? 'No timers set for this conversation.'
            : `No timer #${parsed.which} in this conversation. /timer lists the active ones.`);
          break;
        }
        // Daily check-ins (reminder_create repeat: "daily") end for good
        // here, so `cancel all` names them rather than folding them into a
        // count the user may read as one-shot timers.
        const daily = cancelled.filter(t => t.repeat).length;
        await sendReminderCancelled(roomId, sendReply, cancelled, cancelled.length === 1
          ? `🚫 Cancelled timer #${cancelled[0].id} ("${cancelled[0].text}").${cancelled[0].repeat ? ' It will not repeat.' : ''}`
          : `🚫 Cancelled ${cancelled.length} timers${daily ? ` (including ${daily} daily check-in${daily === 1 ? '' : 's'})` : ''}.`);
        break;
      }
      // 'list'
      const active = timerStore.listForConvo(convoId);
      if (!active.length) {
        await sendReply('No timers set. Usage: /timer <duration|time> <message> — e.g. /timer 2h hey, /timer 30m /compact, or /timer 09:00 standup.');
        break;
      }
      // A daily reminder the agent set (reminder_create repeat: "daily") shows
      // up here too; say it repeats, and that "in" is its next fire.
      const zone = zoneFor(session);
      const lines = active.map(t => timerListLine(t, zone));
      await sendReply(`⏰ Timers for this conversation:\n${lines.join('\n')}\n\n/timer cancel <id|all> to cancel.`);
      break;
    }

    case '!sleep': {
      // Box-scoped, not session-scoped — but the confirmation card is a
      // picker frame, and sendButtonMessage can only publish one into a
      // convo that HAS a session (it returns null otherwise). So /sleep is
      // offered from a session's convo; the control convo gets a pointer
      // instead of a button that could never be tapped.
      const { command, wakeHint } = sleepConfig();
      if (!command) {
        await sendReply(SLEEP_NOT_CONFIGURED);
        break;
      }
      const session = sessions.get(roomId);
      if (!session || !session.sendButtonMessage) {
        await sendReply('Run /sleep from a session\'s convo — the confirmation card needs one.');
        break;
      }
      // Every live session, not just this convo's: sleeping stops the whole
      // machine, so a turn running in ANOTHER chat is just as interrupted.
      let busyCount = 0;
      for (const [, s] of sessions) if (s.alive && s.busy) busyCount++;
      const card = sleepCardText({ wakeHint, busyCount });
      await session.sendButtonMessage(
        card, sleepButtons(), 'pick_one');
      break;
    }

    case '!tools': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Start a session first.');
        break;
      }
      if (session.agent === AGENT_CODEX) {
        await sendReply('Codex exec does not include an authoritative tool inventory in its JSON event stream. Tools come from the installed Codex CLI, sandbox, skills, and local MCP configuration.');
        break;
      }
      if (!session.initData?.tools) {
        // iv-mode has no system/init event, so the authoritative tool list is
        // never exposed to the bridge. Be honest rather than implying there's
        // no session (the on-disk transcript only carries partial tool deltas).
        await sendReply("The tool list isn't available in interactive mode.");
        break;
      }
      const tools = session.initData.tools;
      const mcpTools = tools.filter(t => t.startsWith('mcp__'));
      const builtIn = tools.filter(t => !t.startsWith('mcp__'));

      let plainMsg = `Built-in tools (${builtIn.length}):\n${builtIn.join(', ')}\n\n`;
      const grouped = {};
      for (const t of mcpTools) {
        const tParts = t.split('__');
        const server = tParts[1] || 'unknown';
        if (!grouped[server]) grouped[server] = [];
        grouped[server].push(tParts[2] || t);
      }
      if (mcpTools.length > 0) {
        plainMsg += `MCP tools:\n`;
        for (const [server, serverTools] of Object.entries(grouped)) {
          plainMsg += `  ${server} (${serverTools.length}): ${serverTools.join(', ')}\n`;
        }
      }

      await sendReply(plainMsg);
      break;
    }

    case '!permissions': {
      const session = sessions.get(roomId);
      if (!session || !session.alive) {
        await sendReply('No active session. Start a session first.');
        break;
      }
      const sub = (parts[1] || '').toLowerCase();
      if (sub === 'revoke') {
        const target = parts[2];
        if (!target) {
          await sendReply('Usage: /permissions revoke <tool-name> (exact name, e.g. mcp__webflow__pages_update). /permissions lists current grants.');
          break;
        }
        if (target.toLowerCase() === 'all') {
          const count = session.permAllowedTools?.size ?? 0;
          session.permAllowedTools?.clear();
          await sendReply(count > 0
            ? `Revoked all ${count} session grant${count === 1 ? '' : 's'}.`
            : 'No session grants to revoke.');
          break;
        }
        const removed = revokeSessionGrant(session.permAllowedTools, target);
        await sendReply(removed
          ? `Revoked session grant: ${target}. Claude will be re-prompted next time it uses this tool.`
          : `${target} isn't a current session grant. /permissions lists what's granted.`);
        break;
      }
      // Bare /permissions — list the session's "Always allow" grants.
      const grants = listSessionGrants(session.permAllowedTools);
      if (grants.length === 0) {
        await sendReply('No tools are session-allowed. Tap "Always allow" on a permission card to grant one for this session (cleared on restart).');
        break;
      }
      const plain = `Session-allowed tools (${grants.length}) — cleared on restart:\n` +
        grants.map(t => `  ${t}`).join('\n') +
        `\n\nRevoke with /permissions revoke <name> (or /permissions revoke all).`;
      await sendReply(plain);
      break;
    }

    default:
      break;
  }
}

// --- Journal Input Consumer (Matron -> bridge; the return path) ---
//
// lib/journal-input-router.js owns the filter/dispatch skeleton: the
// sender-based loop-prevention filter (only user:* is input — agent:*
// echoes of our own publishes, the common case, are ignored silently),
// control-convo-vs-session dispatch, and the liberal prompt-choice resolver.
// It's unit-tested in isolation against fakes; everything below is
// index.js-specific glue wired in as its injectable interfaces.

// Publish a short assistant-flavored notice directly into a journal convo,
// bypassing the session-keyed journalPublish buffering — used when there may
// be no live session object for the target convo (e.g. a reply for a
// session that no longer exists) or for control-convo replies (which have no
// session at all). Fails open like every other journal call.
// `notice` ({kind, icon, summary}, lib/system-notice.js) marks a notice the
// apps may show as one compact row that expands to `body`.
// silenceKind preserves the original notification policy when a tag changes.
// Use null for a line that previously had no tag.
// `silent` marks a line that is only a record (see timerCardPayload): the
// journal and the apps show it and tell nobody.
function journalPublishNotice(convoId, body, notice = null, { silent = false, failed = notice?.failed, silenceKind = notice?.kind } = {}) {
  body = claudePublish.text(body);
  // An empty body is no notice (a retried resume note's later attempts ask for none).
  if (!JOURNAL_ENABLED || !convoId || !body) return;
  try {
    // The tag's fields are redacted like the body (they are cut from it).
    if (notice) notice = claudePublish.fields(notice);
    journalPublisher.publishText(convoId, { body, from: 'assistant', ...(notice ? { notice } : {}), ...(silent || noticeSilent(silenceKind, { failed }) ? { silent: true } : {}) });
  } catch (e) {
    try { console.warn(`[journal-input] notice publish failed: ${e.message}`); } catch { /* logging must never throw */ }
  }
}

// Keep the notification policy for a line that was published without a tag.
function noticeOptions(kind, text, options) {
  return { notice: noticeMeta(kind, claudePublish.text(text), options), failed: options.failed, silenceKind: null };
}

function announceCrashRestart(session, exitCode) {
  const text = plain('sessionCrashRestart', { exitCode, attempt: session.restartCount })
    ?? `[Session crashed (exit ${exitCode}), restarted automatically — attempt ${session.restartCount}/3]`;
  const summary = plain('sessionCrashRestart') ?? '[Session crashed]';
  session.sendCallback(text, noticeOptions('error', text, { summary, icon: '⚠️', failed: true, recovered: true }));
}

// A "sending the queued batch" line, tagged with how many messages it sends.
function journalPublishQueueSending(convoId, text, queueCount) {
  const { notice, ...publishOptions } = noticeOptions('queue', text, { queueEvent: 'sending', queueCount });
  journalPublishNotice(convoId, text, notice, publishOptions);
}

// Whether a tagged bridge notice goes out silent (MATRON_SILENT_NOTICE_KINDS,
// or the display mode when MATRON_DISPLAY_MODE_NOTICES is on). The one place
// that decides it: journalPublishNotice and sendToRoom, the two paths a tagged
// notice is published through, both ask here.
function noticeSilent(kind, { failed = false } = {}) {
  return silentNotices.isSilent({ kind }, { failed });
}

// Publish a picker card into a convo that has NO live session — the restart
// carry-on case, where the session is dead by construction. journalPublish /
// sendButtonMessage both key off a live session object, so this goes straight
// to the publisher; the upsert first is the protocol requirement described at
// journalPublish (the server hard-rejects publishes to convos it doesn't know).
// The frame registers itself as a picker on the way back in via the router's
// onJournalEvent observer, so nothing here has to touch pickerFrames.
//
// Returns whether the prompt actually got enqueued for send — the caller
// (publishRestartCarryOnCards) uses this to log honestly instead of assuming
// success. Both upsertConvo and safePublish (which backs publishPrompt) only
// report enqueue-time acceptance, not that the journal server received or
// accepted the frame — that's the best signal available synchronously, and
// is what "succeeded" means here. An exception (caught below) or a queue
// eviction is reported as failure; the caller's marker is already cleared by
// then (see takeStale above), so a false here means that card's interruption
// is now permanently lost — accepted, documented fire-once behavior, not
// something this function tries to fix.
function journalPublishCardForConvo(convoId, { question, options, mode = 'pick_one' }) {
  if (!JOURNAL_ENABLED || !convoId) return false;
  try {
    const upserted = journalPublisher.upsertConvo(convoId, {});
    const published = journalPublisher.publishPrompt(convoId, { question, options, mode });
    return upserted !== false && published !== false;
  } catch (e) {
    try { console.warn(`[inflight] card publish failed for convo=${convoId}: ${e.message}`); } catch { /* logging must never throw */ }
    return false;
  }
}

// "about 4 minutes ago" — deliberately coarse. The card is telling the user
// roughly how stale the interrupted work is so they can judge whether carrying
// on still makes sense, not timing it.
function formatInterruptedAgo(ageMs) {
  const mins = Math.round(ageMs / 60_000);
  if (mins < 1) return 'less than a minute ago';
  if (mins === 1) return 'about a minute ago';
  if (mins < 60) return `about ${mins} minutes ago`;
  const hours = Math.round(ageMs / 3_600_000);
  return hours === 1 ? 'about an hour ago' : `about ${hours} hours ago`;
}

// ctx for a session-scoped command dispatch (Deliverable 1/2, journal side):
// replies go through the NORMAL sendToRoom for the session's room id,
// which publishes them into the session's journal convo.
function journalSessionCommandCtx(session) {
  return {
    sendReply: (reply, options) => sendToRoom(session.roomId, reply, options),
    sendQueueNotice: (text, queueCount) => sendToRoom(session.roomId, text, noticeOptions('queue', text, { queueEvent: 'sending', queueCount })),
  };
}

// text -> session, in this order: bridge-intercepted !/ command dispatch
// (classifyBridgeCommand + handleCommand — Deliverable 1/2, see
// lib/command-dispatch.js), pending-TUI-prompt resolution
// (maybeResolveInteractivePrompt, parseOptionReply-driven), the
// detector-missed "unclassified prompt" menu guard, print-mode
// AskUserQuestion resolution, the plan-mode `build` keyword
// (dispatchPlanBuild + approvePlanBuild), iv-mode PTY rescue
// keystrokes (classifyRescueKeystroke), THEN busy-queueing (with the
// TUI-slash-passthrough bypass), THEN a normal turn — using the session
// state (queuedMessages, pendingInteractivePrompt,
// pendingUnclassifiedPrompt) every other input uses, rather than a second
// parallel queue. Every downstream call passes the mirror-bypass flag: the
// journal already has this text as the client's own `send` row, so nothing
// here may publish a duplicate agent-sourced echo of it.
//
// Scope note: the busy-queue magic words (bare "send"/"interrupt"/"cancel")
// are handled below via the shared lib/busy-queue.js implementation —
// feedback is a fresh text, and the "📨 Queued" tiles are maintained
// (cancel pops-and-edits the cancelled tile; send clears + strips the
// rest).

// The stripQueueNotificationLinks seam: lib/busy-queue.js's 'send'/'interrupt'
// flush paths call it to clear session.queueNotifications when the queue
// empties — skip it and a later re-queued message misaligns against stale
// notification entries. The 'cancel'/'cancel:<n>' paths pop their own entry.
function clearQueueNotifications(session) {
  session.queueNotifications = [];
}

// A manual /compact typed into an IDLE interactive session runs no Stop hook
// (hooks/stop-notify): the TUI compacts and returns to its prompt, so nothing
// calls onTurnEnd and `busy` would stay true until the next cue or turn,
// wedging every later message into the queue. The compact_boundary handler
// in handleClaudeEvent stands in as the turn-end when this marker is armed
// for the current turn (#73). Without it every iv /compact — the user's, a
// Coordinator compact, an auto-resume's, the pre-reap handoff's — left the
// session busy. Guards: idle only (a /compact typed mid-turn is ended by
// that turn's own Stop hook, and arming would let a later boundary clear busy
// under the next turn), stamped with the current turnCount so a stale boundary
// cannot stand in for a later turn's end, and self-disarmed after a generous
// window in case compaction fails and no boundary ever arrives. Print mode
// needs none of this: its compact run emits its own result event.
const OPERATOR_COMPACT_ARM_MS = 300_000;
function armOperatorCompact(session, text) {
  if (!session?.iv || session.busy || !isCompactCommand(text)) return false;
  session._operatorCompactPending = true;
  session._operatorCompactPendingTurn = session.turnCount;
  if (session._operatorCompactTimer) clearTimeout(session._operatorCompactTimer);
  session._operatorCompactTimer = setTimeout(() => {
    session._operatorCompactTimer = null;
    session._operatorCompactPending = false;
  }, OPERATOR_COMPACT_ARM_MS);
  if (typeof session._operatorCompactTimer.unref === 'function') session._operatorCompactTimer.unref();
  return true;
}

// Resolves false when the text went to the session directly and the session
// refused it (for instance, it stopped meanwhile); any other path
// (a dispatched command, an answered prompt, a busy queue) resolves to a
// non-false value. Only /wake reads this; other callers ignore it.
// causes: what started the turn this text starts (lib/turn-cause.js), or
// null when nothing identifiable did; a queued message keeps them on its
// queue entry for the flush.
async function journalRouteTextToSession(session, body, { keepRestartBudget = false, causes = null, note = null, bridgeOrigin = false, untilDelivered = false, onLateDelivery = null } = {}) {
  const trimmed = (body || '').trim();
  if (!trimmed) return;
  // The user is back in the loop, so restart_session gets a fresh budget.
  // Deliberately NOT in sendToSession: the auto-continue message a
  // self-restart queues flows through there, so a session would refresh its
  // own budget every time and the cap would never bind.
  if (!keepRestartBudget) session._agentRestartCount = 0;
  if (session.codex?.transport === 'app-server' && await runCodexControl(session, trimmed)) return;

  // Bridge-intercepted !/ commands run FIRST, before any prompt/menu
  // resolution below — so e.g. /stop always stops the session even while a
  // TUI menu is open. Replay
  // guard: flushCursor synchronously before dispatch (inside
  // dispatchJournalBridgeCommand), so a crash inside the cursor's debounce
  // window can't replay an already-dispatched destructive command
  // (!restart, !stop) on bridge restart — same guard journalOnPromptReply
  // and the control-convo route already have.
  const dispatchedCommand = await dispatchJournalBridgeCommand(trimmed, {
    flushCursor: () => journalPublisher.flushCursor(),
    runBridgeCommand: (normalizedCommand) => {
      const ctx = journalSessionCommandCtx(session);
      return handleCommand(session.roomId, normalizedCommand, ctx.sendReply);
    },
    // Safety net for JOURNAL_UNAVAILABLE_COMMANDS (currently empty — see
    // that constant's comment in lib/command-dispatch.js for the mapping):
    // never silently fall through to Claude as text, never crash.
    notAvailable: (cmdName) => {
      const ctx = journalSessionCommandCtx(session);
      return ctx.sendReply(`/${cmdName} isn't available from Matron.`);
    },
  });
  if (dispatchedCommand) return;

  if (session.codexPrompts?.active && !/^!(esc|escape)$/i.test(trimmed)) {
    const asyncQuestion = session.codexPrompts.active.kind === 'async-question';
    const answer = session.codexPrompts.answer({ text: trimmed, causes, note });
    if (answer && !asyncQuestion) joinHeldTurn(session, causes);
    if (answer && !asyncQuestion) recordUserAnswer(session, answer);
    if (!answer) {
      journalPublishNotice(journalConvoIdFor(session), plain('codexPickOption') ?? 'Choose one of Codex’s offered options, or use !esc to interrupt.');
      // Refused, not delivered: a caller that keeps what it sent until it
      // has been taken (a restart note, the Carry on of a held note) must
      // not count this as sent.
      return false;
    }
    return;
  }

  const interactiveAnswer = session.iv && maybeResolveInteractivePrompt(session, trimmed);
  if (interactiveAnswer) {
    if (interactiveAnswer === true) {
      session.pendingUnclassifiedPrompt = false;
      joinHeldTurn(session, causes);
    }
    // /wake reads false as "not delivered", and waits to know (untilDelivered).
    // 'refused' (a question drawn only in part got the notice, not the
    // text) is not delivered either: a restart note or a held note's Carry
    // on sent then must be kept.
    if (interactiveAnswer === 'blocked' || interactiveAnswer === 'refused') return false;
    const delivery = session._pendingPromptAnswerDelivery;
    // Told if the answer's Enter is held back and the user's !enter submits it.
    if (delivery && onLateDelivery) delivery.onLateDelivery = onLateDelivery;
    return untilDelivered ? delivery?.outcome : undefined;
  }

  if (session.pendingUnclassifiedPrompt && session.iv && session.iv.alive && !trimmed.startsWith('!')) {
    journalPublishNotice(journalConvoIdFor(session), INCOMPLETE_PROMPT_NOTICE);
    // Refused, not delivered (see the Codex branch above).
    return false;
  }

  if (session.waitingForAnswer) {
    const q = session.pendingQuestions?.[0];
    if (q?.options?.length > 0) {
      const answer = resolveQuestionAnswer(session, trimmed);
      const header = q.header ? `${q.header}: ` : '';
      submitAnswer(session, `${header}${answer}`, { causes, note });
    } else {
      submitAnswer(session, trimmed, { causes, note });
    }
    return;
  }

  // Plan-mode `build` keyword (dispatchPlanBuild + approvePlanBuild),
  // checked after prompt/menu/question resolution, before rescue keystrokes
  // and busy-queueing. With no pending plan, `build` falls through and routes
  // to Claude as ordinary text. The "▶️ Building..."
  // notice goes through the session ctx's sendReply (sendToRoom), which
  // mirrors into the journal like every other bridge reply.
  const dispatchedBuild = await dispatchPlanBuild(
    trimmed,
    !!(session.pendingPlan || session.pendingPlanDenialId),
    {
      approvePlan: () => {
        const ctx = journalSessionCommandCtx(session);
        return approvePlanBuild(session, { sendReply: ctx.sendReply, causes });
      },
    },
  );
  if (dispatchedBuild) return;

  // iv-mode PTY rescue keystrokes (!enter/!esc/!escape/!stop), checked
  // after prompt/menu/question resolution, before busy-queueing, so e.g. the
  // unclassified-menu guidance to "send !esc to cancel" works. Same
  // replay guard as the bridge-command dispatch above (inside
  // dispatchJournalRescueKeystroke): !esc/!enter have real side effects
  // (keystrokes into the TUI, clearing busy state). Print-mode sessions
  // route !esc/!escape to printModeInterrupt via the printActive branch
  // instead.
  const dispatchedRescue = await dispatchJournalRescueKeystroke(trimmed, !!(session.iv && session.iv.alive), {
    flushCursor: () => journalPublisher.flushCursor(),
    sendRescueKeystroke: async (rescue) => {
      const ctx = journalSessionCommandCtx(session);
      if (rescue === 'enter') {
        if (permissionDialogHidden(session)) {
          ctx.sendReply(permissionDialogNotice(session));
          return;
        }
        if (session.pendingInteractivePrompt?.questionComplete === false || session.pendingUnclassifiedPrompt) {
          ctx.sendReply(INCOMPLETE_PROMPT_NOTICE);
          return;
        }
        if (session._pendingPromptAnswerDelivery || session.iv.answerGoingIn) {
          ctx.sendReply(ANSWER_GOING_IN_NOTICE);
          return;
        }
        if (session.iv.menuUnread) {
          ctx.sendReply(PROMPT_SCREEN_CHANGING_NOTICE);
          return;
        }
        try {
          // This Enter also submits an answer left in the input box when its
          // own Enter was held back: the answer is recorded then.
          if (session.iv.sendKeystroke('enter', { submitsAnswer: true }) !== true) {
            ctx.sendReply(permissionDialogNotice(session));
            return;
          }
          ctx.sendReply('↵ Sent Enter to claude. If you had text queued in the input box, it should submit now.');
        } catch (err) {
          ctx.sendReply(`Could not send Enter: ${err.message}`);
        }
        return;
      }
      try {
        if (!cancelInteractivePrompt(session)) {
          ctx.sendReply('Could not send Esc: the interactive session is no longer running.');
          return;
        }
        if (session.busy) {
          session.busy = false;
          // Esc cancels the turn: the user deliberately ended it, so there is
          // nothing to carry on. (If the Stop hook still fires, onTurnEnd
          // writes a background-work marker, and the check that follows it
          // drops the marker when no work is left.) The turn's causes are cleared
          // here too, not left to the Stop hook — it does not run when the
          // user interrupts, and a later turn must not ask with these causes.
          inflightMarker.noteTurnEnd(journalConvoIdFor(session));
          endTurn(session);
        }
        ctx.sendReply(session.iv.detector?.cancelling
          ? '⎋ Sent Esc. Replies stay blocked until Claude confirms dismissal. If it does not, use /restart to recover.'
          : '⎋ Sent Esc to claude (cancels the current turn / dismisses prompts).');
      } catch (err) {
        ctx.sendReply(`Could not send Esc: ${err.message}`);
      }
    },
    printActive: !!(session.proc && session.alive && !(session.iv && session.iv.alive)),
    sendPrintInterrupt: async () => {
      const ctx = journalSessionCommandCtx(session);
      await printModeInterrupt(session, (m) => ctx.sendReply(m));
    },
  });
  if (dispatchedRescue) return;

  // An /effort-from-print flow holds input like a running turn until it
  // returns to print (effortFlowHoldsInput); the return carries the queue.
  // A Codex steer still waiting for its answer holds input like a running turn
  // (lib/agent-handoff.js treats it the same way): a message dispatched now
  // could overtake it if Codex then refuses it.
  if (session.busy || effortFlowHoldsInput(session) || session._codexSteerPending) {
    // TUI-native slash commands bypass queueing: it's PTY input for claude's
    // own command palette, not a new chat turn, so it must reach claude
    // immediately even mid-turn. `//` escapes this (queues like ordinary
    // text) — see isIvSlashPassthrough, lib/command-dispatch.js.
    // Not during an /effort-flow hold: typing now would cancel the flow's
    // pending Enter, so a TUI slash queues like text until the return.
    if (session.iv && !effortFlowHoldsInput(session) && isIvSlashPassthrough(trimmed)) {
      return sendTextToSession(session, trimmed, { skipJournalMirror: true, causes });
    }
    // Busy-queue magic words (lib/busy-queue.js), checked while busy and
    // after the TUI slash passthrough. Feedback goes through ctx.sendReply,
    // which mirrors into the journal like every other command reply; a flush
    // goes through the one flushQueue (single merged send + origin-aware
    // mirroring) and clears the notifications with clearQueueNotifications.
    const ctx = journalSessionCommandCtx(session);
    const handledMagicWord = !bridgeOrigin && await dispatchBusyQueueMagicWord(trimmed, session, {
      sendReply: ctx.sendReply,
      sendQueueNotice: ctx.sendQueueNotice,
      formatQueueSummary,
      flushQueue,
      stripQueueNotificationLinks: clearQueueNotifications,
      queueRelease: queueReleaseForBatch(session, pendingFlushBatch(session)),
      convoId: journalConvoIdFor(session),
      emitRelease,
    });
    if (handledMagicWord) return;
    // MATRON_CLAUDE_QUEUE_IN_MATRON=0: plain text the user typed goes into the
    // running turn through flushQueue (lib/claude-steer.js) instead of waiting
    // in the queue, for print-mode Claude and Codex app-server sessions.
    // Anything that cannot steer, and a refused write, falls through to the
    // queue below so nothing is lost; a Codex steer refused later comes back
    // to the queue with the card described here.
    const entry = tagCauses(markJournalOrigin([{ type: 'text', text: trimmed }]), causes);
    tagSentNote(entry, note);
    if (bridgeOrigin) markBridgeOrigin(entry);
    const steerCard = {
      preview: trimmed.length > 40 ? trimmed.slice(0, 37) + '…' : trimmed,
      fullText: trimmed,
      editMode: bridgeOrigin ? null : 'replace',
    };
    if (trySteerEntry(session, entry, steerCard)) {
      if (!bridgeOrigin) await ctx.sendReply(STEER_NOTICE);
      return;
    }
    // Queue it, marked journal-origin so the eventual flushQueue send skips
    // the journal mirror — the journal already has this text as the client's
    // own send row, and re-mirroring on flush would show a duplicate in Matron
    // (see lib/queue-flush.js).
    if (!session.queuedMessages) session.queuedMessages = [];
    // /compact jumps the queue and travels alone (lib/compact-priority.js).
    // Unshifting is what makes the jump real, and it also gives the flush side
    // its invariant: a queued compact is always at index 0, so the batch stays
    // a PREFIX of the queue and queuedMessages/queueNotifications keep
    // splitting on the same slice. `//compact` escapes this and queues as
    // ordinary text, same as everywhere else.
    const compactJump = isCompactCommand(trimmed);
    // Only ONE /compact may wait: flushes send the front compact ALONE, so a
    // second queued compact wouldn't merge — it would run a second compaction
    // right after the first. Refuse the repeat before the entry, the "📨
    // Queued" tile, and the release registration exist for it.
    if (compactJump && hasQueuedCompact(session.queuedMessages)) {
      if (bridgeOrigin) return;
      await ctx.sendReply('🗜️ /compact is already queued — it will run as soon as this turn finishes.');
      return;
    }
    if (compactJump) session.queuedMessages.unshift(entry);
    else session.queuedMessages.push(entry);
    // Post the "📨 Queued" tile (shared notifyQueuedMessage,
    // lib/busy-queue.js) — session.sendButtonMessage journal-publishes the
    // prompt, so the app renders the notification card. Without it a Matron
    // send would queue silently. No signed-link fallback here: journal
    // feedback degrades to the plain ctx.sendReply text, which also
    // mirrors into the journal.
    const preview = trimmed.length > 40 ? trimmed.slice(0, 37) + '…' : trimmed;
    await notifyQueuedMessage(session, preview, {
      sendReply: ctx.sendReply,
      queueRelease: journalInputConsumer.queueRelease,
      convoId: journalConvoIdFor(session),
      fullText: trimmed,
      compactJump,
      bridgeOrigin,
      // A typed message can be edited in place while it waits. Not a jumping
      // /compact: it is a command, and holding it would hold the whole queue.
      editMode: compactJump || bridgeOrigin ? null : 'replace',
      editHoldMs: QUEUE_EDIT_HOLD_MS,
      // Codex can't be handed a single queued message while a turn is live:
      // flushQueue interrupts and returns 'deferred', then the turn-end flush
      // sends the whole queue — so "send just this one" would silently mean
      // "send all". Withhold the action rather than offer one that lies.
      allowSendOne: session.agent !== AGENT_CODEX,
    });
    return;
  }

  // An idle iv /compact gets its stand-in turn-end (armOperatorCompact).
  armOperatorCompact(session, trimmed);
  return sendTextToSession(session, trimmed, { skipJournalMirror: true, causes, note });
}

// prompt_reply -> pending prompt. Resolves `choice`/`text` against whichever
// pending-prompt shape the session currently has, then answers through the
// SAME primitives a button tap or typed reply uses
// (session.iv.respondToPrompt / submitAnswer), none of which mirror the
// answer: the prompt_reply journal row already records it.
// Returns the resolved answer's label (for the echo), or null if
// nothing could be resolved (no pending prompt, or an unmatched choice with
// no usable free text). `causes` names the user's reply row: a raw
// tool_result answer takes it as its turn seam (submitAnswer), and an answer
// typed into a prompt the running turn is waiting on joins that turn
// (joinHeldTurn), so what the agent asks for next is credited to the tap.
function journalRoutePromptReply(session, { choice, text }, { causes = null, note = null } = {}) {
  if (session.codexPrompts?.active) {
    const asyncQuestion = session.codexPrompts.active.kind === 'async-question';
    const answer = session.codexPrompts.answer({ choice, text, causes, note });
    // A synchronous answer continues the turn that asked; an async one is
    // sent as a message of its own (submitCodexAsyncAnswer) that carries
    // the reply's causes.
    if (answer && !asyncQuestion) joinHeldTurn(session, causes);
    if (answer && !asyncQuestion) recordUserAnswer(session, answer);
    return answer;
  }
  if (session._codexBuildValue && choice === session._codexBuildValue && !session.busy) {
    session._codexBuildValue = null;
    void runCodexControl(session, 'build');
    return 'Build';
  }
  // iv-mode: a structured, button-shaped pending prompt. promptButtons(p)
  // reproduces the exact `options` shape journaled for the `prompt` event
  // (see lib/prompt-buttons.js) — matching against it is matching against
  // what Matron was actually shown.
  if (session.iv && session.pendingInteractivePrompt) {
    const p = session.pendingInteractivePrompt;
    if (p.questionComplete === false) return null;
    const built = promptButtons(p);
    if (built) {
      const resolved = resolveInteractivePromptChoice(p, choice);
      if (resolved) {
        const { submit } = resolved;
        const resp = submit ? null : promptResponseForButton(p, resolved.index);
        // The question stays open after a tick: Claude shows it again.
        if (resp && isTick(p, resolved.index)) {
          if (!sendPromptPick(session, resp)) return null;
          joinHeldTurn(session, causes);
          return resolved.option.label;
        }
        if (submit || resp) {
          const delivered = () => {
            // Same effort-confirmation settle as the typed-reply path.
            if (noteEffortConfirmationAnswer(session, p, resolved.option.label)) persistEffortLevel(session);
            recordUserAnswer(session, submit ? tickedAnswer(p) : resolved.option.label);
          };
          const sent = submit ? sendPromptSubmit(session, delivered) : sendPromptPick(session, resp, delivered);
          if (!sent) return null;
          joinHeldTurn(session, causes);
          session.pendingInteractivePrompt = null;
          session.pendingUnclassifiedPrompt = false;
          return resolved.option.label;
        }
      }
    }
    if (choice != null) return null;
    // No option match (or promptButtons() returned null — a free-text-only /
    // multi-select prompt that was never journaled as structured `prompt`
    // options in the first place). Fall back to the prompt's own free-text
    // slot when it has one and Matron sent usable free text.
    const hasFreeText = typeof p.freeTextIdx === 'number' && p.freeTextIdx >= 0 && p.freeTextIdx < p.options.length;
    if (hasFreeText && typeof text === 'string' && text.trim()) {
      const idx = p.freeTextIdx;
      const opt = p.options[idx];
      const ftResponse = p.kind === 'arrow-menu' ? { kind: 'arrow-menu', key: String(idx) } : { kind: p.kind, key: opt.key };
      const freeText = text.trim();
      const dispatched = sendDelayedPromptAnswer(session, {
        response: ftResponse,
        text: freeText,
        onDelivered: () => recordUserAnswer(session, freeText),
        onError: (error) => reportPromptAnswerDeliveryFailure(session, error),
      });
      if (!dispatched) return null;
      joinHeldTurn(session, causes);
      session.pendingInteractivePrompt = null;
      return freeText;
    }
    return null;
  }

  // print-mode: AskUserQuestion pending. Same option-id convention
  // sendAllQuestions uses when building reply buttons (opt_a, opt_b, …) so a
  // choice sent by id round-trips correctly.
  if (session.waitingForAnswer && session.pendingQuestions?.length) {
    const q = session.pendingQuestions[session.currentQuestionIndex] || session.pendingQuestions[0];
    const options = (q.options || []).map((opt, idx) => {
      const label = typeof opt.label === 'string' ? opt.label : String(opt);
      return { id: `opt_${String.fromCharCode(97 + idx)}`, label, value: label };
    });
    const freeText = typeof text === 'string' && text.trim() ? text.trim() : null;
    let answerText;
    if (options.length > 0 && q.multiSelect) {
      // pick_many: Matron sends every ticked option's value in one `choice`,
      // joined by ", ". Answer with all selected labels, comma-separated —
      // the shape Claude Code itself uses for a multiSelect answer. A choice
      // that does not fully resolve is still the user's answer: pass it on
      // as free text rather than dropping it.
      const resolved = resolvePromptChoices(options, choice);
      const rawChoice = choice != null && String(choice).trim() ? String(choice).trim() : null;
      answerText = resolved ? resolved.options.map(o => o.label).join(', ') : (freeText || rawChoice);
    } else if (options.length > 0) {
      const resolved = resolvePromptChoice(options, choice);
      answerText = resolved ? resolved.option.label : freeText;
    } else {
      answerText = freeText;
    }
    if (!answerText) return null;
    const header = q.header ? `${q.header}: ` : '';
    submitAnswer(session, `${header}${answerText}`, { causes, note });
    return answerText;
  }

  return null;
}

// Adapts journalRouteTextToSession to the router's routeTextToSession(session,
// body, {seq, convoId}) interface and routes the message in. The journal
// already holds the user's own row, so nothing is echoed back.
function journalOnText(session, body, ctx) {
  const { seq, convoId } = ctx;
  rearmPreReapHandoff(session);
  // journalRouteTextToSession is async (command dispatch awaits
  // handleCommand) — not awaited here, matching the router's fire-and-forget
  // contract for routeTextToSession, but errors must still be caught so a
  // thrown/rejected dispatch can never crash the consumer.
  // The message itself is what starts the turn (lib/turn-cause.js).
  const causes = seq != null && convoId ? [userMessageCause(convoId, seq)] : null;
  // In flight until delivered, queued or failed: a restart must not drop the
  // message before `busy` is set (lib/inflight-input.js).
  const finishInput = beginInflightInput(session);
  journalRouteTextToSession(session, body, { causes, note: sentNote(ctx, userSettings.timeZone()) }).catch((e) => {
    console.warn(`[journal-input] routing text to session failed: ${e.message}`);
    journalPublishNotice(journalConvoIdFor(session), plain('messageNotSent', { error: e.message }) ?? `⚠️ Could not deliver your message: ${e.message}`);
  }).finally(finishInput);
}

// media (file/image/voice-note) -> session. Thin wiring around the injectable
// lib/journal-media.js orchestrator: the router hands us a resolved
// {type, blobRef, contentType, name, size, dims}; the orchestrator fetches the
// blob back out of the journal blob store and feeds it to the session —
// audio transcribed and injected as if the user typed it, images/files saved
// to the same per-session location and attached to the next prompt.
// Fire-and-forget: the orchestrator's returned function never throws/rejects
// (it swallows internally), matching the router's contract for
// routeMediaToSession. Nothing here re-mirrors the blob into the journal — the
// client's own file/image event is already there — so file/image injection
// passes skipJournalMirror; a voice note's transcript IS published (as the
// user's message, via sendTextToSession) so it's visible in the journal too.
// Whether this box has whisper installed (model file + CLI). Local
// transcription is an opt-in fallback behind the journal; nothing here
// installs it.
const hasLocalWhisper = () => localWhisperAvailable({ modelPath: WHISPER_MODEL_PATH });
const journalMediaRouter = createJournalMediaRouter({
  beginInput: beginInflightInput,
  onIdle: flushAfterMediaIdle,
  fetchMedia: (blobRef) => journalPublisher.fetchMedia(blobRef),
  transcribe: async (buffer, mime) => transcribeAudio(buffer, mime, { modelPath: WHISPER_MODEL_PATH, language: WHISPER_LANGUAGE, prompt: await whisperPrompt() }),
  // The journal is the transcriber: it has the words already (transcribed at
  // upload) or is asked to try again. This box's whisper is an opt-in
  // fallback, used only where its model file and CLI actually exist — the
  // bridge never installs it.
  fetchTranscript: (blobRef, opts) => journalPublisher.fetchTranscript(blobRef, opts),
  requestTranscript: (blobRef) => journalPublisher.requestTranscript(blobRef),
  hasLocalWhisper,
  // A video becomes a directory of timestamped key-frame JPEGs plus one text
  // turn listing them — claude Reads frames selectively, so a long recording
  // costs context only for the frames actually opened. Frames land next to
  // where the file itself would have been saved (iv upload dir / matron
  // files dir).
  // Throws propagate to the router, which falls back to raw-file delivery.
  buildVideoBlocks: async (session, { buffer, mime, name, caption, narration: journalNarration = null }) => {
    const safeName = safeMediaFilename(name || 'video');
    const stem = safeName.replace(/\.[^.]+$/, '') || 'video';
    const baseDir = sessionDownloadDir(session) || matronFilesDir(session.workdir);
    const outDir = deduplicateFilename(baseDir, `${stem}-frames`);
    const result = await extractVideoFrames(buffer, mime, { outDir });
    console.log(`[journal-media] video frames: ${safeName} -> ${result.frames.length} (${result.kind}/${result.strategy}, ${Math.round(result.durationSeconds)}s, audio=${result.hasAudio}) in ${outDir}`);
    // Narration: the user's commentary track, timestamped to cross-reference
    // the frame names. The journal's (journalNarration, from the router) when
    // it has one; otherwise this box's whisper, only when it is installed and
    // the recording has audio (see chooseNarration).
    const narration = await chooseNarration({
      journalNarration,
      hasAudio: result.hasAudio,
      hasLocalWhisper,
      transcribeSegments: async () => transcribeAudioSegments(buffer, mime, { modelPath: WHISPER_MODEL_PATH, language: WHISPER_LANGUAGE, prompt: await whisperPrompt() }),
    });
    const blocks = [];
    if (caption) blocks.push({ type: 'text', text: caption });
    blocks.push({
      type: 'text',
      text: videoFramesMessage({
        name: safeName,
        durationSeconds: result.durationSeconds,
        kind: result.kind,
        frames: result.frames,
        dir: outDir,
        narration,
      }),
    });
    const cleanups = result.frames.map(({ path: filePath }) => {
      const { dev, ino } = fs.lstatSync(filePath, { bigint: true });
      return makeIdentityAwareCleanup(filePath, { dev, ino });
    });
    return { blocks, cleanup: () => {
      for (const cleanup of cleanups) cleanup();
      try { fs.rmdirSync(outDir); } catch { /* keep a nonempty directory */ }
    } };
  },
  buildSavedBlocks: async (session, { buffer, mime, isImage, name, dims, caption, onInlineSkip = null }) => {
    const safeName = safeMediaFilename(name);
    // Downscale/skip decision for the INLINE copy only (iv mode never inlines,
    // so don't burn a decode there). The original buffer still goes to disk.
    let inline = null;
    if (!session.iv && (isImage || (typeof mime === 'string' && mime.startsWith('image/')))) {
      inline = await prepareInlineImage(buffer, mime);
      if (inline.action === 'replace') {
        console.log(`[journal-media] inline image downscaled: ${buffer.length}B ${mime} -> ${inline.buffer.length}B ${inline.mediaType} ${inline.width}x${inline.height}`);
      } else if (inline.action === 'skip') {
        console.warn(`[journal-media] inline image skipped (${inline.reason}); full file still saved for Read`);
        if (typeof onInlineSkip === 'function') onInlineSkip(inline.reason);
      }
    }
    return buildSavedMediaBlocks(session, {
      buffer, mime, dims: dims || undefined, isImage,
      ivFilename: safeName, caption, workdirName: safeName, inline,
    });
  },
  // causes: the user's media message(s) that started the turn (lib/turn-cause.js).
  injectText: (session, text, opts) => sendTextToSession(session, text, opts),
  injectBlocks: (session, blocks, { causes = null, note } = {}) => sendToSession(session, tagSentNote(blocks, note), { skipJournalMirror: true, causes }),
  // A voice note sent with the typed draft or in a batch: its transcript
  // rides in an injectBlocks turn, so the words are mirrored on their own.
  mirrorText: (session, text) => journalPublishUserItem(session, 'publishText', { body: text, from: 'user' }),
  queueMedia: (session, entry) => journalQueueMedia(session, entry),
  isCanonicalSession: (session) => !!session?.alive && sessions.get(session.roomId) === session,
  publishNotice: journalPublishNotice,
  log: console,
});

// Queue a prepared media injection while the session is busy — the media
// counterpart of the journal text busy-queue branch (journalRouteTextToSession).
// Pushes the already-fetched/built blocks onto the SAME
// session.queuedMessages a journal-text message uses (never a second
// queue), so the shared flushQueue
// (one merged sendToSession at turn end) delivers them in arrival order with any
// interleaved queued text, and posts the SAME "📨 Queued" tile via the shared
// notifyQueuedMessage.
//
// The queued entry is a spread COPY of blocks: buildSavedMediaBlocks attaches a
// non-enumerable pending-media-mirror tag, and a spread drops it so the flush
// can't re-mirror a file the journal already recorded as the client's own
// event. mirrorToJournal picks the origin: a voice-note transcript stays
// unmarked so flushQueue's mirrorText journal-publishes it (matching the
// immediate sendTextToSession); a saved file/image is marked journal-origin so
// it never re-mirrors. Async: notifyQueuedMessage awaits the tile send, exactly
// like the text path. `cause` (one cause or a list: an item reply's, or a
// media message's) rides on the entry for the flush (lib/turn-cause.js).
async function journalQueueMedia(session, { blocks, mirrorToJournal, preview, fullText, cleanup, source = null, cause = null, note = null, bridgeOrigin = false, noSteer = false, ownTurn = false }) {
  const entry = tagCauses([...blocks], cause);
  if (ownTurn) markOwnTurn(entry);
  // Saved file paths and voice transcripts can be represented by text blocks.
  Object.defineProperty(entry, 'queuedMedia', { value: true });
  tagSentNote(entry, note);
  if (!mirrorToJournal) markJournalOrigin(entry);
  // Bridge-composed text queues silently: the card is for text a person wrote.
  if (bridgeOrigin) markBridgeOrigin(entry);
  attachQueuedCleanup(entry, cleanup);
  // An item reply keeps its item and comment, so a later steer of the queue
  // can tell the journal which reply went into the turn.
  if (!bridgeOrigin && source?.item_id && source?.comment_id) entry.steerSource = source;
  // An item turn the router would not steer (one with attachments, a
  // handover) must not steer later either, when the queue goes into a turn.
  if (noSteer) entry.noSteer = true;
  const ctx = journalSessionCommandCtx(session);
  // The user's own media goes into the running turn like typed text, under
  // the same gates (trySteerEntry); a tracker reply or a bridge-made turn
  // never does. A refused steer falls through to the queue unchanged. The
  // saved file stays for the CLI to read, so cleanup runs only on a discard.
  if (!bridgeOrigin && !source && trySteerEntry(session, entry, { preview, fullText, source: null, editMode: null })) {
    try { await ctx.sendReply(STEER_NOTICE); } catch (e) { console.warn(`[journal-media] steer notice failed (media was sent): ${e.message}`); }
    return;
  }
  if (!session.queuedMessages) session.queuedMessages = [];
  session.queuedMessages.push(entry);
  // The queued tile is cosmetic: the entry above IS queued and will flush at
  // turn end regardless, so a notify failure must not propagate — the
  // router's catch would otherwise publish a false "wasn't delivered" notice
  // for media that will in fact be delivered.
  try {
    await notifyQueuedMessage(session, preview, {
      sendReply: ctx.sendReply,
      queueRelease: journalInputConsumer.queueRelease,
      convoId: journalConvoIdFor(session),
      fullText,
      // Same capability gate as the text path above.
      allowSendOne: session.agent !== AGENT_CODEX,
      source,
      bridgeOrigin,
      // A tracker reply is edited by holding it, cancelling it (which
      // withdraws the comment) and posting the edited reply as a new
      // comment: the journal comment is the record, so the bridge can't
      // rewrite it in place. Other media can't be edited, and neither can
      // a bridge-composed turn.
      editMode: !bridgeOrigin && source?.item_id && source?.comment_id ? 'resend' : null,
      editHoldMs: QUEUE_EDIT_HOLD_MS,
    });
  } catch (e) {
    console.warn(`[journal-media] queued-tile notify failed (media is queued): ${e.message}`);
  }
}

// The secret-request turns ("secret submitted", "request expired") are written
// by the bridge, so they queue without a send/cancel card.
function queueSecretTurn(session, { text, preview }) {
  return journalQueueMedia(session, {
    blocks: [{ type: 'text', text }],
    mirrorToJournal: false,
    preview,
    fullText: text,
    bridgeOrigin: true,
  });
}

// A user-authored tracker marker (item comment / filed task / close / reopen)
// -> one synthetic 📌 user turn. Thin wiring around lib/items-turn.js, sharing
// every seam the media path already uses: the same blob fetch, the same
// whisper transcription, the same busy queue. Nothing here re-mirrors into the
// journal — the marker IS the durable record, so injecting passes
// skipJournalMirror and the queued entry passes mirrorToJournal:false; a
// mirror would show the user their own reply back as a second message.
// A file attached to a tracker item is downloaded for the agent — by the 📌
// turn and by item_get — into the same place a file sent in chat lands (iv
// upload dir for a PTY session, ~/matron-files/<repo>/<conversation>/
// otherwise), so the user never has to send an item's attachment a second
// time in chat.
const saveItemAttachments = createItemAttachmentSaver({
  fetchMedia: (blobRef) => journalPublisher.fetchMedia(blobRef),
  dirFor: (session) => sessionDownloadDir(session) || matronFilesDir(session?.workdir),
  log: console,
});

const itemTurnRouter = createItemTurnRouter({
  fetchMedia: (blobRef) => journalPublisher.fetchMedia(blobRef),
  saveAttachments: saveItemAttachments,
  transcribe: async (buffer, mime) => transcribeAudio(buffer, mime, { modelPath: WHISPER_MODEL_PATH, language: WHISPER_LANGUAGE, prompt: await whisperPrompt() }),
  // Same order as a chat voice note: the journal's words first (asked again
  // whenever the marker carries no words), this box's whisper only where it
  // is installed.
  requestTranscript: (blobRef) => journalPublisher.requestTranscript(blobRef),
  fetchTranscript: (blobRef, opts) => journalPublisher.fetchTranscript(blobRef, opts),
  hasLocalWhisper,
  injectBlocks: (session, blocks, { causes = null, note } = {}) => sendToSession(session, tagSentNote(blocks, note), { skipJournalMirror: true, causes }),
  // Item replies are the user's own words, same as chat; the thread is the
  // record. Steered through the same flushQueue seam, carrying the reply's cause.
  steerText: (session, { text, cause = null, note, source = null, preview = null }) => {
    const entry = tagCauses(markJournalOrigin([{ type: 'text', text }]), cause);
    tagSentNote(entry, note);
    entry.steerSource = source;
    if (itemReplyStartsOwnTurn(session, cause)) markOwnTurn(entry);
    const cardPreview = preview ?? (text.length > 40 ? text.slice(0, 37) + '…' : text);
    return trySteerEntry(session, entry, {
      preview: cardPreview, fullText: text, source,
      editMode: source?.item_id && source?.comment_id ? 'resend' : null,
    });
  },
  // A reply on the Coordinator's item that reaches a turn paused at a prompt
  // (busy clear, the turn still open) is queued like one that reaches a
  // running turn, when the user did not start that turn.
  queueWhenIdle: (session, cause) => itemReplyStartsOwnTurn(session, cause) && inTurnNotUsersOwn(session),
  queueText: (session, { text, preview, source, cause = null, note, bridgeOrigin = false, noSteer = false }) => journalQueueMedia(session, {
    blocks: [{ type: 'text', text }],
    mirrorToJournal: false,
    preview,
    fullText: text,
    source,
    cause,
    note,
    bridgeOrigin,
    noSteer,
    ownTurn: !bridgeOrigin && itemReplyStartsOwnTurn(session, cause),
  }),
  publishNotice: journalPublishNotice,
  // The journal strips any client-supplied transcript, so a voice note on an
  // item arrives with transcript:null and only the bridge can fill it in.
  setTranscript: (id, commentId, body) => itemsClient.setTranscript(id, commentId, body),
  getItem: (id) => itemsClient.get(id),
  retireActions: (id, replyId) => itemsClient.update(id, { retire_actions_for: replyId }),
  verifyTap: tapVerifier ? (payload) => tapVerifier.forMarker(payload) : null,
  // A turn held for the journal's transcript may outlive its session.
  resolveSession: (convoId) => findSessionByClaudeSessionId(convoId),
  log: console,
});

function journalOnItem(session, item, ctx) {
  // Another PERSON's comment on a tracker item (sharing phase 3: a mission
  // shared with contribute access). Never an ordinary 📌 turn: a foreign
  // one, scoped to the item's mission, exactly like a room message from
  // them. Not the user back in the loop either, so nothing below applies.
  if (ctx?.person) {
    deliverForeignItemTurn(session, item?.payload, ctx.person);
    return;
  }
  // Same reasoning as journalOnMedia: answering the agent's question is the
  // user back in the loop, so it refreshes the self-restart budget.
  session._agentRestartCount = 0;
  rearmPreReapHandoff(session);
  // An item carrying integration text (a script, a CI job, a monitor) is
  // never one of the bridge's own cards, so none of the shortcuts below may
  // act on it: a "build", an "Allow once" or a setup approval written or
  // tapped on such an item approves nothing. It goes to the agent as a
  // framed turn (lib/items-turn.js).
  const integrationText = !!markerIntegrationSource(item?.payload);
  // `build` typed on the plan's own tracker item is the same answer as
  // `build` in the conversation (lib/plan-approval-items.js): approve the
  // plan through the one shared path instead of handing the agent a
  // "📌 alice replied: build" turn it cannot act on. Same pending-plan gate
  // dispatchPlanBuild applies, so a stale item can never trigger a build.
  if (!integrationText && planItems.consumedReply(item?.payload)) return; // a replay of a build already acted on
  // A tap on an "Allow once" ask (foreign_action_request): the answer is the
  // bridge's to apply — one call, once, in a turn that stays restricted —
  // never an ordinary 📌 turn that would hand the agent an unrestricted turn
  // in the middle of another person's conversation.
  if (!integrationText && foreignSessions.onItemReply(session, item?.payload)) return;
  // A tap on the approval card of a worktree's setup script: the bridge's
  // to apply, never a turn for the agent.
  if (!integrationText && worktreeSetup.isCardReply(item?.payload)) {
    worktreeSetup.onCardReply(item.payload).then((out) => {
      if (!out) return;
      Promise.resolve(itemsClient.close(item.payload.item_id, out.close)).catch(() => {});
      try { session.sendCallback?.(out.message); } catch { /* best effort */ }
    }).catch((e) => {
      try { console.warn(`[worktree] setup approval failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
    });
    return;
  }
  const hasPendingPlan = !!(session.pendingPlan || session.pendingPlanDenialId);
  if (!integrationText && hasPendingPlan && planItems.isBuildReply(session, item?.payload)) {
    const cmdCtx = journalSessionCommandCtx(session);
    // The build reply itself is what the approval's turn is for, exactly as
    // for any other reply on an item (lib/items-turn.js).
    const buildCause = itemCause(item?.payload);
    approvePlanBuild(session, { sendReply: cmdCtx.sendReply, causes: buildCause ? [buildCause] : null }).catch((e) => {
      try { console.warn(`[plan-items] build from item reply failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
    });
    return;
  }
  // Fire-and-forget, matching routeMediaToSession's contract — the route
  // swallows its own failures, so this catch is belt-and-braces.
  const finishItemInput = beginInflightInput(session);
  itemTurnRouter(session, item, { ...ctx, note: sentNote(ctx, userSettings.timeZone()) }).catch((e) => {
    try { console.warn(`[items-turn] ${e?.message ?? e}`); } catch { /* logging must never throw */ }
  }).finally(finishItemInput);
}

// A journal `coordinator` event (spec 2026-09-23 §2a/§2e; router seam
// onCoordinatorEvent). The event is applied to the cache at once, then the
// journal is re-read and only a role it confirms is acted on
// (decideCoordinatorEvent) — so a replayed or reversed pair (A assigned, then
// B assigned, replayed on reconnect) never tells A it is the Coordinator.
// For a running session: an idle one is respawned through recreateSession —
// the /model and /restart path — so the block and the no-edit tools apply
// now, moving onto opus[1m] on the way when nobody picked a model; a busy one
// gets the model switch through applyModelSwitch (parked until the turn
// ends) and the role at its next spawn; one that is occupied but not busy
// is respawned when it is free, before its queue is flushed
// (applyPendingCoordinatorRole). Either way it is then told, as an
// injected turn (queued behind a running turn, never dropped). A Coordinator
// that is not running only has its persisted model updated; its next resume
// reads the role from the cache.
// A Coordinator that spawned while the role was unknown (lib/coordinator.js
// coordinatorNeedsAssigning) gets it now, through the same path as a live
// `assigned` event: re-checked against the journal, then a respawn when
// idle or a role queued for the next spawn when busy, and the assigned turn.
// Never throws: it runs behind fire-and-forget refreshes.
async function reconcileLiveCoordinator(truth) {
  try {
    const session = truth?.convoId ? findSessionByClaudeSessionId(truth.convoId) : null;
    if (!coordinatorNeedsAssigning({ truth, live: !!(session && session.alive), sessionCoordinator: session?.coordinator, pendingRole: session?._coordinatorPending ?? null })) return;
    console.warn(`[coordinator] ${truth.convoId} started as an ordinary session before the role was known — giving it the Coordinator role now`);
    await journalOnCoordinator(truth.convoId, { role: 'assigned' });
  } catch (e) {
    try { console.warn(`[coordinator] reconcile failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
  }
}

async function journalOnCoordinator(convoId, { role }) {
  coordinatorLookup.apply(convoId, role);
  const truth = await coordinatorLookup.refresh({ force: true });
  // A new Coordinator must respawn with its memories: refresh the cache
  // before recreateSession reads it (spec 2026-09-27 memories).
  if (role === 'assigned') await memoryLookup.refresh({ force: true });
  // Looked up after the await: the session may have been reaped or respawned
  // while the journal answered.
  if (shuttingDown) return;
  const session = findSessionByClaudeSessionId(convoId);
  const live = !!(session && session.alive);
  const verdict = decideCoordinatorEvent({
    role,
    convoId,
    truth,
    live,
    sessionCoordinator: !!session?.coordinator,
    pendingRole: session?._coordinatorPending ?? null,
  });
  if (verdict === 'stale') {
    console.warn(`[coordinator] ignoring ${role} for ${convoId}: the journal says the Coordinator is ${truth.convoId ?? 'nobody'}`);
    return;
  }
  if (verdict === 'persist-sleeping') {
    persistCoordinatorModelForSleepingConvo(convoId);
    return;
  }
  if (verdict !== 'transition') return;
  const roomId = session.roomId;
  const ctx = journalSessionCommandCtx(session);
  const plan = planCoordinatorTransition({
    role,
    agent: session.agent,
    // In-flight media counts as occupied: the role then applies at the next
    // spawn instead of a respawn that recreateSession would refuse.
    occupied: sessionOccupiedForRoomDelivery(session) || mediaGateActive(session),
    busy: !!session.busy,
    persisted: getPersistedSession(roomId),
    // A `!model <x>` the user queued mid-turn is their pick; only the
    // `--implicit` form is ours to replace.
    parkedCommand: session._deferredCommandText,
  });
  if (plan.action === 'respawn') {
    const switchLine = coordinatorSwitchLine(role);
    // Tagged so a client can show it as a short notice row without matching the wording.
    if (!sendKindNotice(session, 'control', switchLine)) ctx.sendReply(switchLine);
    const next = recreateSession(roomId, plan.model ? { model: plan.model } : {}, ctx);
    if (next && plan.model) {
      // Same tail as applyModelSwitch: the replacement's live snapshot cannot
      // know the new model until its first event, so say it, then persist.
      next.currentModel = plan.model;
      persistSession(roomId, next.claudeSessionId, next.workdir, next.originRoomId, { model: plan.model, modelExplicit: false });
    }
  } else {
    // Occupied: the role can only apply at a spawn. Record it as pending (a
    // replay of this event meanwhile is then 'none', not a second turn).
    // The replacement is a new session object built by createSession, which
    // reads the role from the cache, so the pending mark is not carried.
    //
    // Busy (a running turn): get a spawn at turn end through the
    // deferred-command slot dispatchDeferredCommand replays — which also
    // carries the queued turn below onto the replacement. A print-mode model
    // switch parks a `!model … --implicit` there (itself a respawn); a slot
    // the user already filled (/model, /restart) also ends in
    // recreateSession, so it is kept. Same gate as a user's /restart, which
    // parks only on `busy`.
    //
    // Occupied but not busy (a pending question or prompt, the iv resume
    // hold, a menu answer going in): nothing is parked. No turn end is
    // coming to replay it, and flushQueue refuses to deliver past a parked
    // restart, so it would strand the queued turn below. The turn waits in
    // the normal queue, and the flush that would send it respawns the
    // session into the role first, once it is free
    // (applyPendingCoordinatorRole).
    //
    // Either way the model is persisted now (a reap-and-resume reads the
    // record) and held pending on the session, which recreateSession prefers
    // over the live model: in iv mode the live model is re-observed from
    // each assistant event and still reads as the old one after the typed
    // /model, so the parked restart would otherwise carry it back.
    if (plan.action === 'switch-model-live') {
      applyModelSwitch(roomId, session, plan.model, { ...ctx, explicit: false });
    }
    if (plan.model) {
      session._coordinatorModel = plan.model;
      persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId, { model: plan.model, modelExplicit: false });
    }
    session._coordinatorPending = role;
    // A new role gets its own respawn attempt, whatever was refused before.
    session._coordinatorRespawnRefused = false;
    if (session.busy && !session._deferredCommandText) session._deferredCommandText = '!restart --force';
  }
  const target = sessions.get(roomId) || session;
  // The assigned turn is the brief: record it so the respawn's resume of this
  // Codex thread does not send it a second time.
  if (role === 'assigned' && target?.agent === AGENT_CODEX && target.claudeSessionId) {
    persistSession(roomId, target.claudeSessionId, target.workdir, target.originRoomId, { coordinatorBriefedThread: target.claudeSessionId });
  }
  await deliverCoordinatorTurn(target, coordinatorTurnText(role, trackerLinksNow(COORDINATOR_BLOCK), memoryBlockNow({ coordinator: role === 'assigned', workdir: target?.workdir }), noticesBlockNow({ coordinator: role === 'assigned', coordinatorOnly: true })), bridgeCause('coordinator_role'));
}

// The injected assigned/released turn. Same inject-or-queue rule as a
// tracker reply (lib/items-turn.js): a busy session queues it behind the
// running turn instead of losing it. Never mirrored — the journal already
// shows the `coordinator` marker the apps render.
// cause: the bridge cause that started this turn, so the Coordinator's reply
// carries turn_causes and the apps can read it as a background turn.
async function deliverCoordinatorTurn(session, text, cause = null) {
  if (!text || !session?.alive) return;
  // A role still pending means the session could not respawn (occupied, or
  // an attachment in flight on an otherwise idle session): the turn waits in
  // the queue either way, so the flush that sends it can respawn first.
  if (sessionOccupiedForRoomDelivery(session) || session._coordinatorPending) {
    await journalQueueMedia(session, {
      blocks: [{ type: 'text', text }],
      mirrorToJournal: false,
      preview: text.split('\n')[0],
      fullText: text,
      bridgeOrigin: true,
      cause,
    });
    // Queued only for the pending role, on a session that is free: nothing
    // else would flush it, so flush now. That respawns first when a respawn
    // is due, and otherwise types the turn into the session as it is (a
    // refused respawn, or a parked command that left the role pending). An
    // attachment in flight waits for flushAfterMediaIdle instead, and a
    // turn still running with busy cleared waits for its own end, whose
    // queue flush respawns first.
    if (!sessionOccupiedForRoomDelivery(session) && !session.currentTurn && !mediaGateActive(session)) queueEditHoldReleased(session);
    return;
  }
  if (!sendTextToSession(session, text, { skipJournalMirror: true, causes: cause ? [cause] : null })) {
    console.warn(`[coordinator] could not deliver the coordinator turn to ${session.roomId}`);
  }
}

function coordinatorSwitchLine(role) {
  return role === 'assigned'
    ? '🧭 This chat is now the Coordinator — restarting the session to apply it (history preserved).'
    : '🧭 This chat is no longer the Coordinator — restarting the session to lift its restrictions (history preserved).';
}

// A role change that found the session occupied but not busy could not
// respawn it then (that would have killed the question or the answer) and
// parked nothing, so the session still runs with the tools of its old role.
// The Coordinator's turn waits in the queue; this runs at the head of the
// flush that would send it (flushPendingSessionQueue). Once the session is
// free and no turn is running, it is respawned into the role, the way an
// idle session is in journalOnCoordinator: recreateSession carries the queue
// to the replacement and flushes it there, so the turn is typed into a
// session that already has the role. The replacement is a new object with no
// role pending, so this happens once. Returns true when it respawned; the
// caller must then send nothing to the old session.
// Left alone: a parked command (it respawns the session itself, or re-parks
// behind the held messages; the turn then goes to the old session, as it
// did before), and a role that was taken back before it applied, which only
// clears the mark.
// coordinatorRoleRespawnDue is the test alone, for flushQueue, which sends
// queued messages for callers that do not come through
// flushPendingSessionQueue.
function coordinatorRoleRespawnDue(session) {
  const role = session._coordinatorPending;
  if (!role || session._coordinatorRespawnRefused) return false;
  if (!session.alive || sessions.get(session.roomId) !== session) return false;
  if (sessionOccupiedForRoomDelivery(session) || session.currentTurn || mediaGateActive(session)) return false;
  if (session._deferredCommandText) return false;
  return (role === 'assigned') !== !!session.coordinator;
}

function applyPendingCoordinatorRole(session) {
  const role = session._coordinatorPending;
  if (role && (role === 'assigned') === !!session.coordinator) session._coordinatorPending = null;
  if (!coordinatorRoleRespawnDue(session)) return false;
  const roomId = session.roomId;
  const ctx = journalSessionCommandCtx(session);
  const switchLine = coordinatorSwitchLine(role);
  if (!sendKindNotice(session, 'control', switchLine)) ctx.sendReply(switchLine);
  // The pending model (session._coordinatorModel) is already persisted, and
  // recreateSession prefers it over the live one.
  const model = session._coordinatorModel || null;
  const next = recreateSession(roomId, {}, ctx);
  if (next && model) next.currentModel = model;
  // Refused (recreateSession has said why): the session stays as it is and
  // its queue is delivered to it, rather than asking again at every flush.
  if (!next) session._coordinatorRespawnRefused = true;
  return !!next;
}

// A Coordinator assigned while its session is not running: move the
// persisted model onto opus[1m] unless someone picked one (spec §2e). Same
// record lookup as journalResumeConvo. Codex rooms keep their model.
function persistCoordinatorModelForSleepingConvo(convoId) {
  const data = loadPersistedSessions();
  for (const [roomId, rec] of Object.entries(data)) {
    if (!rec || (rec.journalConvoId !== convoId && rec.sessionId !== convoId)) continue;
    const plan = planCoordinatorTransition({
      role: 'assigned',
      agent: normalizeAgent(rec.agent) || AGENT_CLAUDE,
      occupied: false,
      persisted: rec,
    });
    if (!plan.model) return;
    data[roomId] = withCoordinatorModel(rec, plan.model);
    savePersistedSessions(data);
    return;
  }
}

function journalOnMedia(session, media, ctx) {
  // A voice note or a photo is the user back in the loop just as much as
  // typed text is, so it refreshes the self-restart budget too (text resets
  // in journalRouteTextToSession). Both routes are user-origin only — the
  // auto-continue a self-restart queues never enters here.
  session._agentRestartCount = 0;
  rearmPreReapHandoff(session);
  journalMediaRouter(session, media, { ...ctx, note: sentNote(ctx, userSettings.timeZone()) });
}

// The media router's onIdle: nothing is in flight for this conversation any
// more. An attachment in flight holds back a Coordinator respawn, and the
// Coordinator's turn waits in the queue meanwhile. If the attachments ended
// without starting a turn, nothing else would flush that queue. On the next
// tick, so whatever the delivery started is visible; the session may have
// been replaced since the attachment arrived.
function flushAfterMediaIdle(session) {
  setImmediate(() => {
    const current = sessions.get(session?.roomId);
    // A turn still running with busy cleared: its own end flushes the queue,
    // and that flush respawns first.
    if (current?._coordinatorPending && !current.currentTurn && !mediaGateActive(current)) queueEditHoldReleased(current);
  });
}

// How long a queued message stays held while the user edits it before it is
// released with its original text (lib/queue-edit-hold.js).
const QUEUE_EDIT_HOLD_MS = Number(process.env.MATRON_QUEUE_EDIT_HOLD_MS) || DEFAULT_EDIT_HOLD_MS;

// An edit hold ended (saved, cancelled or expired), or a menu that ends no
// turn closed (flushWhenMenuCloses). If the agent is idle, nothing else will
// flush the queue, so deliver it now — exactly what the turn end would have done.
function queueEditHoldReleased(session) {
  // The same "genuinely free" test room delivery uses: an open TUI menu or a
  // resume hold clears busy but must not have queued text typed into it.
  if (!session?.alive || sessionOccupiedForRoomDelivery(session)) return;
  if (sessions.get(session.roomId) !== session) return;
  if (!session.queuedMessages?.length) return;
  if (flushPendingSessionQueue(session) !== true) maybeFlushRoomDelivery(session);
}

// A hold nobody released (the app closed mid-edit). The entry may have moved
// to a replacement session since the hold began, so find whoever queues it now.
function queueEditHoldExpired(blocks) {
  for (const session of sessions.values()) {
    if (!session.queuedMessages?.includes(blocks)) continue;
    const minutes = Math.max(1, Math.round(QUEUE_EDIT_HOLD_MS / 60000));
    journalPublishNotice(journalConvoIdFor(session),
      `✎ A queued message was held for editing for ${minutes} minute${minutes === 1 ? '' : 's'} without being saved, so it goes with its original text.`);
    queueEditHoldReleased(session);
    return;
  }
}

// The card for a queued message whose edit was just saved: same slot, new text.
function postEditedQueueCard(session, { index, text }) {
  const ctx = journalSessionCommandCtx(session);
  const preview = text.length > 40 ? text.slice(0, 37) + '…' : text;
  return notifyQueuedMessage(session, preview, {
    sendReply: ctx.sendReply,
    queueRelease: journalInputConsumer.queueRelease,
    convoId: journalConvoIdFor(session),
    fullText: text,
    allowSendOne: session.agent !== AGENT_CODEX,
    editMode: 'replace',
    editHoldMs: QUEUE_EDIT_HOLD_MS,
    insertAt: index,
  });
}

// Adapts journalRoutePromptReply to the router's routePromptReply(session,
// {target_seq, choice, text}, {seq, convoId}) interface.
function journalOnPromptReply(session, answer, { seq, convoId: replyConvoId, sentTz, ts }) {
  rearmPreReapHandoff(session);
  // Command-replay guard: a prompt answer has side effects (keystrokes into
  // the TUI / a tool_result write), so an ungraceful crash inside the
  // cursor's ~1s debounce window must not replay it on restart. The frame's
  // seq was recorded before onEvent fired; force it to disk now.
  journalPublisher.flushCursor();
  // The router proves queue-card provenance from target_seq membership before
  // calling us. Re-resolve the live registry entry here, where the session
  // arrays and queue mutation seams are available. An ordinary prompt choice
  // named "send" or "cancel" remains an ordinary answer because its seq is
  // unknown to this registry.
  const convoId = journalConvoIdFor(session);
  const queuedRelease = journalInputConsumer.queueRelease.classifyBySeq(
    convoId,
    answer?.target_seq,
  );
  if (queuedRelease.state === 'live') {
    resolveQueueReleaseTap(answer.choice, session, {
      flushQueue,
      stripQueueNotificationLinks: clearQueueNotifications,
      entry: queuedRelease.entry,
      convoId,
      queueRelease: queueReleaseForBatch(session, pendingFlushBatch(session)),
      emitRelease,
      // A tap has no reply text of its own — the durable queued_release
      // prompt_reply is the record. But the release retires the card (and
      // with it the only preview of what was queued), so the tap path also
      // echoes the batch content at the point of sending — same contract as
      // the turn-end "📬 Sending …" flush — and a compact split says the
      // other cards are still waiting rather than leaving them silently
      // un-actioned.
      // Only a sending batch passes a count; edit and save warnings stay untagged.
      notify: (message, queueCount) => (queueCount
        ? journalPublishQueueSending(convoId, message, queueCount)
        : journalPublishNotice(convoId, message)),
      formatQueueSummary,
      // Edit on a queued card (lib/queue-edit-hold.js): the saved text
      // arrives as the reply's own text.
      text: answer?.text ?? null,
      editHoldMs: QUEUE_EDIT_HOLD_MS,
      onHoldExpired: queueEditHoldExpired,
      onHoldReleased: queueEditHoldReleased,
      postEditedCard: postEditedQueueCard,
    });
    return;
  }
  // 🔊 Unmute tap. The router sets `answer.roomMute` ONLY when the reply's
  // target_seq named a mute card this bridge published AND the choice was that
  // card's own offered value — same provenance discipline as the queue and
  // picker branches, so a genuine answer that merely looks like `unmute:x` is
  // never dispatched as one.
  if (answer?.roomMute) {
    resolveRoomMuteTap(session, answer.roomMute);
    return;
  }
  // Picker taps (/model, /effort, /mode): the router is the single source of
  // truth for picker-vs-answer. It sets `answer.picker` ONLY when the reply's
  // target_seq named a picker frame the bridge published AND the choice was one
  // of that frame's own offered values (lib/journal-input-router.js). We trust
  // that flag and dispatch to the SAME switch fns the explicit-arg !model /
  // !effort / !mode handlers call — never re-guessing by value shape, so a
  // genuine answer whose label merely looks like a picker value is never
  // hijacked, and a verified picker tap is never swallowed as a prompt answer.
  // A picker answers no pending prompt, so (like the queue-action block above)
  // it emits no "answered:" echo.
  if (answer?.picker) {
    // Timer-cancel and permission taps skip the alive gate: like the !timer
    // command itself (PR #171), cancelling only needs the convo-scoped
    // store, and the timer may well outlive the session process it was set
    // from; a permission tap needs only the registry, and an expired-card
    // tap may outlive the session too.
    // Restart carry-on taps skip the alive gate for the same reason timer taps
    // do, only more so: the card is published at boot into a convo whose
    // session is dead BY CONSTRUCTION, and reviving it is the entire point of
    // the button. The router normally auto-resumes before dispatch so `session`
    // is already live here, but it only does that when no session object was
    // found at all — a dead-but-present one (mid-teardown, or a Codex logical
    // session between turns) would otherwise be refused here with a message
    // about model/effort/mode switching and burn the single-use card.
    // carryOnConvo does its own lookup/resume for exactly that case. Matching
    // on value shape is safe inside this branch: `answer.picker` already proves
    // the router verified the choice against the offered values of a picker
    // frame this bridge published.
    const skipsAliveGate = typeof answer.choice === 'string'
      && (answer.choice.startsWith('timer:') || answer.choice.startsWith('perm:')
        || answer.choice.startsWith('resume:') || answer.choice.startsWith('sleep:')
        || answer.choice.startsWith('login:') || answer.choice.startsWith('defaults:'));
    if (!session.alive && !skipsAliveGate) {
      journalPublishNotice(journalConvoIdFor(session), 'No active session — start one before switching model, effort, or mode.');
      return;
    }
    const ctx = journalSessionCommandCtx(session);
    handlePickerValue(answer.choice, session.roomId, session, {
      // A picker tap is a person's own choice: offer it for new chats too.
      applyModelSwitch: (r, s, arg, opts) => applyModelSwitch(r, s, arg, { ...opts, offer: true }),
      switchEffortInSession: (s, arg, send) => {
        noteEffortDefaultOffer(s.roomId, arg);
        return switchEffortAndTrack(s, arg, send);
      },
      saveDefault: saveDefaultFromButton,
      startLogin: startLoginFromButton,
      applyModeSwitch,
      cancelTimer: cancelTimerFromButton,
      sendTimerNow: sendTimerNowFromButton,
      answerPermission: answerPermissionFromButton,
      carryOnConvo: carryOnFromButton,
      confirmSleep: confirmSleepFromButton,
      cancelSleep: cancelSleepFromButton,
      sendReply: ctx.sendReply,
    });
    return;
  }
  // Not a picker command — resolve it as an answer to a pending prompt. The
  // user's reply row is what the answer's turn carries on with
  // (lib/turn-cause.js), cited like a typed message.
  const causes = seq != null && replyConvoId ? [userMessageCause(replyConvoId, seq)] : null;
  // Same refusal as a typed reply (maybeResolveInteractivePrompt).
  if (session.iv && session.pendingInteractivePrompt && permissionDialogHidden(session)) {
    journalPublishNotice(journalConvoIdFor(session), permissionDialogNotice(session, 'Send your answer again after that.'));
    return;
  }
  if (promptLeftScreen(session)) {
    journalPublishNotice(journalConvoIdFor(session), refusePromptOffScreen(session));
    return;
  }
  let label;
  try {
    label = journalRoutePromptReply(session, answer, { causes, note: sentNote({ sentTz, ts }, userSettings.timeZone()) });
  } catch (e) {
    console.warn(`[journal-input] routing prompt_reply failed: ${e.message}`);
    journalPublishNotice(journalConvoIdFor(session), plain('answerNotSent', { error: e.message }) ?? `⚠️ Could not deliver your answer: ${e.message}`);
    return;
  }
  if (label == null) {
    console.warn(`[journal-input] prompt_reply with no resolvable pending prompt for convo=${journalConvoIdFor(session)}`);
    journalPublishNotice(journalConvoIdFor(session), "Nothing to answer right now — there's no open prompt in this session.");
  }
}

function journalIsControlConvo(convoId) {
  return convoId === JOURNAL_CONTROL_CONVO_ID;
}

// Control-convo commands (Deliverable 3). Reuses the SAME shared dispatcher
// (handleCommand) and command surface (BRIDGE_COMMAND_NAMES,
// lib/command-dispatch.js) session convos use, via a synthetic "room" —
// JOURNAL_CONTROL_CONVO_ID, a string that can never collide with a session
// key. handleCommand's own `sessions.get(roomId)` naturally resolves to
// undefined for that synthetic ID, so it behaves like a session-less room:
// /start, /resume, and /workdir create a brand new session (same
// newSessionConvoId/createSession primitives, same argument handling
// including default workdir and --browser extras); every session-scoped
// command (/status, /stop, /mcp, /model, …) correctly reports "No active
// session" rather than doing something wrong; /limits (not session-scoped)
// works for real. This is what makes /resume and the rest "free" per the
// brief — nothing journal-specific had to be written for any of them.
async function journalHandleControlCommand(body) {
  const reply = (text) => journalPublishNotice(JOURNAL_CONTROL_CONVO_ID, text);
  const decision = classifyJournalControlCommand(body);

  if (decision.kind === 'help') {
    reply(JOURNAL_CONTROL_HELP);
    return;
  }

  // Same JOURNAL_UNAVAILABLE_COMMANDS safety net the session-command path
  // has (currently empty — see the constant's comment): a future
  // denylisted command must be refused from BOTH journal paths.
  if (decision.kind === 'unavailable') {
    reply(`/${decision.cmd} isn't available from Matron.`);
    return;
  }

  const { cmd, normalizedText } = decision;

  if (cmd === 'help') {
    // handleCommand's '!help' sends the help text as its one reply —
    // intercept it so we can append the Matron-specific note to the SAME
    // real help text instead of re-deriving/duplicating it.
    await handleCommand(JOURNAL_CONTROL_CONVO_ID, normalizedText,
      (plainText) => reply(plainText + JOURNAL_CONTROL_HELP_NOTE));
    return;
  }

  await handleCommand(JOURNAL_CONTROL_CONVO_ID, normalizedText, reply);
}

// The default resume announcement, in the voice of the path that produced
// every resume until agent chat: the user just sent something into a sleeping
// convo, so "your message" is exactly what is being waited on. The inbound
// agent-chat wake overrides it — nobody sent that one a message.
const JOURNAL_RESUME_NOTICE = plain('resumeIdle') ?? '⏳ Session was idle — auto-resuming it now. Your message will be delivered as soon as it\'s ready.';

// Shared body of the two resume-by-address helpers below: they differ only in
// how they find the persisted record (by convo id, by room id), and must not
// drift on what they then DO with it.
//
// noticeConvoId/noticeText are the journal's own resume announcement. When one
// is published, resumePersistedSession is told to skip its room-facing
// "Auto-resuming session…" mirror, or Matron users see both; with no convo to
// announce into, that mirror is the only announcement and stays on.
function resumeSleepingSession(roomId, prev, noticeConvoId, noticeText, { resumeCause, restartEvent } = {}) {
  const existing = sessions.get(roomId);
  // A live session in this room under a DIFFERENT claude session id means
  // this convo is stale history (the room has moved on) — don't hijack it.
  if (existing && existing.alive) return null;
  if (existing) sessions.delete(roomId);
  console.log(`[journal-input] auto-resuming reaped session in ${roomId}`);
  if (noticeConvoId) {
    const summary = splitLeadingIcon(claudePublish.text(noticeText)).rest;
    const { notice, ...options } = restartEvent
      ? noticeOptions('restart', noticeText, { summary, restartEvent })
      : noticeOptions('resume', noticeText, {
        summary, resumeEvent: 'resuming', resumeCause: noticeText === JOURNAL_RESUME_NOTICE ? 'message' : resumeCause,
      });
    journalPublishNotice(noticeConvoId, noticeText, notice, options);
  }
  return resumePersistedSession(roomId, prev, { skipJournalMirror: !!noticeConvoId });
}

// Journal-side auto-resume (the router's resumeSessionForConvo seam): the
// idle reaper kills sessions on the assumption that "the next user message
// auto-resumes" them. A convo id IS the persisted claude session id, so
// scan persisted sessions for it and respawn through resumePersistedSession
// (hoisted, defined below). Returns the new session for the router to route
// the triggering text or media into (delivery is safe: sendToSession holds
// input in _resumeOutbox until the resumed TUI is ready, and print mode's
// stdin buffers), or null to fall back to the unknown-convo notice.
function journalResumeConvo(convoId, noticeText = JOURNAL_RESUME_NOTICE, noticeFields) {
  // Never publish a non-string notice: a mis-wired caller once passed the
  // router ctx here and it rendered as `{"username":…}` JSON.
  if (typeof noticeText !== 'string') noticeText = JOURNAL_RESUME_NOTICE;
  // Resumed by something other than its own staggered turn after an
  // unplanned restart (that turn takes itself out first).
  dropRestartAutoCarryOn(convoId);
  const data = loadPersistedSessions();
  for (const [roomId, prev] of Object.entries(data)) {
    if (!prev || (prev.journalConvoId !== convoId && prev.sessionId !== convoId)) continue;
    return resumeSleepingSession(roomId, prev, convoId, noticeText, noticeFields);
  }
  return null;
}

// The same wake, addressed by ROOM rather than by convo — what an inbound
// join_request has to work with, since a room record names its owning session
// by sessionRoomId and carries no convo id of its own. The announcement goes
// to whichever convo the persisted record remembers, or falls back to
// resumePersistedSession's own room notice when it remembers none.
function journalResumeRoom(roomId, noticeText = JOURNAL_RESUME_NOTICE, noticeFields) {
  const prev = loadPersistedSessions()[roomId];
  if (!prev) return null;
  return resumeSleepingSession(roomId, prev, prev.journalConvoId || prev.sessionId || null, noticeText, noticeFields);
}

// The journal conversation a NOT-running session key maps to, from the same
// persisted record journalResumeRoom would wake it through — for the one
// case that needs to write into a sleeping conversation without waking it
// (a muted room's receipt in deliverRoomFrameTo). Null when nothing is
// persisted: then there is no conversation to write into either.
function sleepingConvoIdFor(roomId) {
  const prev = loadPersistedSessions()[roomId];
  return prev ? (prev.journalConvoId || prev.sessionId || null) : null;
}

// A "Carry on" tap. The router has already auto-resumed the session for a
// verified resume tap (lib/journal-input-router.js), so `session` is live by
// the time this runs; the lookup is a fallback for the ordering-independent
// case. The injected text is the literal string `carry on` — a deliberate
// choice recorded in the design spec, along with its trade-off: a turn killed
// mid-tool-call can leave the agent unable to tell whether a side-effecting
// action completed, so a re-run is possible.
//
// Never rejects: handlePickerValue dispatches every seam fire-and-forget (it
// is a sync function and does not await this one), so an escaping rejection
// would surface as an unhandled rejection rather than as a message to the
// user. Same stance as journalRouteTextToSession's other non-awaiting caller,
// the router's routeTextToSession adapter.
// `text` is what the resumed session receives; `resumeNotice` is what the
// chat is told while it comes back (the automatic path after a self-restart
// says why — the default "session was idle, your message will be delivered"
// copy would be wrong there: no message is coming).
// -> true when the text was handed to the session, false when it was not.
async function carryOnConvo(convoId, session, _sendReply, text = 'carry on', resumeNotice = undefined, { causes = null, keepRestartBudget = false } = {}) {
  try {
    let target = session && session.alive ? session : findSessionByClaudeSessionId(convoId);
    if (!target || !target.alive) target = journalResumeConvo(convoId, resumeNotice);
    if (!target) {
      // A carry-on tap always originates in a Matron journal chat (the card
      // is only ever published there — see publishRestartCarryOnCards), so
      // the failure has to land in that SAME journal convo, exactly like the
      // catch block three lines below. `_sendReply` (journalSessionCommandCtx's
      // sendReply, which publishes only through a live session) is the wrong
      // surface here and is left unused rather than called — kept in the
      // signature only because handlePickerValue (lib/picker-dispatch.js)
      // positionally calls carryOnConvo(convoId, session, sendReply) and
      // test/picker-dispatch.test.js pins that three-argument contract.
      journalPublishNotice(convoId, plain('convoGone') ?? '⚠️ That conversation can no longer be found or resumed.');
      return false;
    }
    const result = await journalRouteTextToSession(target, text, { bridgeOrigin: true, causes, keepRestartBudget });
    return result !== false;
  } catch (e) {
    console.warn(`[inflight] carry-on delivery failed for convo=${convoId}: ${e.message}`);
    journalPublishNotice(convoId, plain('carryOnFailed', { error: e.message }) ?? `⚠️ Could not carry on: ${e.message}`);
    return false;
  }
}

// A tap on "Carry on". The card of a chat whose background work a restart cut
// off shows only the start of the note the chat left itself; the tap sends
// the whole note, as the turn the note would have started. Any other card
// sends the standard text. The note is given up only once the session has
// it: a send that fails keeps it for the next "Carry on" in that chat.
async function carryOnFromButton(convoId, session, sendReply) {
  const note = heldRestartNotes.peek(convoId);
  if (!note) return carryOnConvo(convoId, session, sendReply);
  const sent = await carryOnConvo(convoId, session, sendReply,
    // The age at boot, not at the tap: the text says how long before the
    // restart the note was written.
    restartNoteTurnText(note.text, note.ageMs, frameSafeBody, 'background'),
    undefined, { causes: mergeCauses([bridgeCause('restart_note'), note.causes]) });
  if (sent) heldRestartNotes.sent(note);
  return sent;
}

// --- /timer scheduled messages ---
//
// A timer coming due. The record was already removed + persisted by the
// store before this runs (see lib/timer-command.js — a crash mid-delivery
// must lose the fire, never replay it). Delivery routes through
// journalRouteTextToSession, so the scheduled text behaves exactly like a
// message the user typed at fire time: bridge commands (/status, /stop)
// dispatch, TUI slash commands (/compact) pass through, busy sessions
// queue. If the idle reaper (or a bridge restart) took the session down in
// the meantime, revive it through the SAME journalResumeConvo path an
// ordinary inbound Matron message uses — that's what lets a 2h timer
// outlive the 1h idle reap. The notice below is the chat's visible record
// of the send: journalRouteTextToSession's delivery paths all skip the
// journal mirror (they assume the client already has its own send row,
// which a timer-fired message never does).
// A daily reminder (record.repeat) is delivered exactly like a one-shot; the
// store has already kept it and re-arms it for the next occurrence right
// after this is kicked off (lib/timer-command.js fireRepeating) — the notice
// says so, so the user knows it will come back.
async function fireTimer(record) {
  // A reminder that falls due while the account is locked is kept (on disk)
  // and delivered after the journal clears the lock.
  if (accountLock.hold({ kind: 'timer', record })) return;
  let session = findSessionByClaudeSessionId(record.convoId);
  if (!session || !session.alive) session = journalResumeConvo(record.convoId);
  if (!session) {
    // Redacted before the notice's summary is cut from it, so a cap can never
    // split a secret the redactor would have caught whole.
    const failedLine = claudePublish.text(`⏰ Timer #${record.id} fired, but this conversation's session can't be found or resumed — "${record.text}" was not delivered.`);
    journalPublishNotice(record.convoId, failedLine,
      noticeMeta('reminder', failedLine, { reminderIds: [record.id], reminderEvent: 'failed', reminderRepeats: !!record.repeat, failed: true }),
      { failed: true });
    return;
  }
  if (record.source === 'agent') {
    // Set by the agent through reminder_create: the delivered turn says so,
    // or the model reads its own reminder as something the user just typed.
    const repeats = record.repeat ? `, ${formatRepeat(record.repeat)}` : '';
    const reminderLine = claudePublish.text(`⏰ Reminder #${record.id} (set by the agent${repeats}): "${record.text}"`);
    journalPublishNotice(journalConvoIdFor(session), reminderLine, noticeMeta('reminder', reminderLine, { reminderIds: [record.id], reminderEvent: 'sending', reminderRepeats: !!record.repeat }));
    // A reminder turn, naming the turn that set it (lib/reminder-tools.js).
    // A later line of the text cannot open a frame of its own.
    await journalRouteTextToSession(session,
      `⏰ Reminder #${record.id} — you set this ${formatTimerDuration(Date.now() - record.createdAt)} ago: ${frameSafeBody(String(record.text ?? ''))}`,
      { bridgeOrigin: true, causes: mergeCauses([plainCause('reminder'), record.causes]) });
    return;
  }
  const timerLine = claudePublish.text(`⏰ Timer #${record.id}: sending "${record.text}"`);
  journalPublishNotice(journalConvoIdFor(session), timerLine, noticeMeta('reminder', timerLine, { reminderIds: [record.id], reminderEvent: 'sending', reminderRepeats: !!record.repeat }));
  await journalRouteTextToSession(session, record.text, { bridgeOrigin: true, causes: [plainCause('reminder')] });
}

// Keep KEEPAWAKE_FILE in step with the persisted timers: written with the
// latest hold-awake fireAt while one is pending, removed the moment none is
// (a fire, a cancel). Called from the store's save() so it can never drift
// from what is on disk; failures are logged, never thrown — the timers
// themselves were already persisted and a missing marker only means the
// box may sleep, which is the default anyway.
// Work in flight leases the same marker (lib/work-hold.js, 2026-09-21): the
// idle reaper sets workHoldUntil/workHoldSessions once per tick and rewrites
// the file through refreshKeepAwakeMarker, so a session mid-turn or with a
// live background job keeps the box up even if its load dips below the
// probe's threshold. The two sources share one writer: a timer save cannot
// forget the work lease, a reaper tick cannot forget the reminders.
let workHoldUntil = 0;
let workHoldSessions = 0;
// Room file transfers in flight (the sender's uploads, the receiver's
// downloads) lease the same marker: refreshTransferHold() re-reads both
// sides every TRANSFER_HOLD_TICK_MS and on every reaper tick, and rewrites
// the marker on each tick while held and on the one that releases it. Bounded by
// WORK_HOLD_MAX_MS of continuous activity (createTransferHold).
let transferHoldUntil = 0;
let transferHoldCount = 0;
const transferHold = createTransferHold();
const TRANSFER_HOLD_TICK_MS = 60_000;

function workLeaseUntil() {
  return Math.max(workHoldUntil, transferHoldUntil);
}

function refreshTransferHold() {
  try {
    const count = (transferSender?.active() ?? 0) + (transferReceiver?.active() ?? 0);
    const prev = transferHoldUntil;
    const until = transferHold.update(count);
    transferHoldUntil = until;
    transferHoldCount = until > 0 ? count : 0;
    // Rewritten on every tick while held, and on the tick that releases it:
    // with the idle reaper off this is the only thing renewing the lease.
    if (until > 0 || prev > 0) refreshKeepAwakeMarker();
  } catch (e) {
    try { console.warn(`[transfer] keep-awake update failed: ${e.message}`); } catch { /* logging must never throw */ }
  }
}

// Received room files older than 7 days, and partial downloads nothing will
// resume (lib/inbox-sweep.js), on the reaper tick.
function sweepTransferInbox() {
  try {
    transferReceiver?.sweep();
  } catch (e) {
    try { console.warn(`[transfer] inbox sweep failed: ${e.message}`); } catch { /* logging must never throw */ }
  }
}

function startTransferUpkeep() {
  setInterval(refreshTransferHold, TRANSFER_HOLD_TICK_MS).unref();
  // With the idle reaper off, the sweep still needs a tick of its own.
  if (!(SESSION_IDLE_TIMEOUT_MS > 0)) setInterval(sweepTransferInbox, SESSION_IDLE_CHECK_MS).unref();
  sweepTransferInbox();
}

function writeKeepAwakeMarker(timers) {
  writeKeepAwake(keepAwakeMarker(timers));
}

function refreshKeepAwakeMarker() {
  writeKeepAwake(timerStore.holdAwakeMarker());
}

function writeKeepAwake(marker) {
  try {
    const until = keepAwakeUntil({ timerUntil: marker?.until ?? null, workUntil: workLeaseUntil() });
    if (!until) {
      fs.rmSync(KEEPAWAKE_FILE, { force: true });
      return;
    }
    atomicWriteFileSync(KEEPAWAKE_FILE, JSON.stringify({ until, reminders: marker?.reminders ?? 0, work: workHoldSessions, transfers: transferHoldCount, updatedAt: Date.now() }, null, 2));
  } catch (e) {
    try { console.warn(`[timer] keep-awake marker update failed: ${e.message}`); } catch { /* logging must never throw */ }
  }
}

// macOS has no host to keep the box up (lib/power-hold.js): the bridge holds
// the sleep assertion itself while any session is live or a hold_awake
// reminder is pending — and, with MATRON_KEEP_AWAKE=always, on mains power
// for as long as it runs. Re-evaluated every POWER_HOLD_TICK_MS rather than
// hooked into each place a session starts or ends; 'off' everywhere else.
const KEEP_AWAKE_MODE = keepAwakeMode();
const powerHold = createPowerHold();

function refreshPowerHold() {
  let liveSessions = 0;
  for (const [, session] of sessions) {
    if (session.alive && !session._autoStopped) liveSessions += 1;
  }
  const holdUntil = keepAwakeUntil({ timerUntil: timerStore.holdAwakeMarker()?.until ?? null, workUntil: workLeaseUntil() });
  const flags = powerHoldFlags({ mode: KEEP_AWAKE_MODE, liveSessions, holdUntil });
  if (powerHold.set(flags)) {
    console.log(flags.length ? `[power] holding the Mac awake (caffeinate ${flags.join(' ')}; ${liveSessions} live session${liveSessions === 1 ? '' : 's'})` : '[power] released the keep-awake hold');
  }
}

function startPowerHold() {
  if (KEEP_AWAKE_MODE === 'off') return;
  console.log(`Keep awake: ${KEEP_AWAKE_MODE}`);
  refreshPowerHold();
  setInterval(refreshPowerHold, POWER_HOLD_TICK_MS).unref();
}

// A timer's Send-now / Cancel card as the journal prompt it is published as:
// the default {question, options, mode} shape, tagged `blocking: false` —
// no agent or turn waits on it, so the journal never lists it as an
// unanswered prompt, whether the timer is still pending, fired or
// cancelled. The prompt_id (lib/timer-command.js timerPromptId) names the
// card should anything need to refer to it.
// It is also `silent: true`: the card is the chat's record of what was
// scheduled, there to be seen and undone, and nobody needs telling about it.
// A silent event sends no push and never counts as unread or unseen, on the
// journal and in the apps. What the timer delivers when it fires is an
// ordinary message and notifies as usual.
function timerCardPayload(record, summary) {
  return {
    question: summary,
    options: [timerSendNowButton(record.id), timerCancelButton(record.id)],
    mode: 'pick_one',
    prompt_id: timerPromptId(record),
    blocking: false,
    silent: true,
  };
}

// The chat's record of a reminder the AGENT set (reminder_create): the same
// Send-now / Cancel card a typed /timer gets, so the user can see and undo
// what their agent scheduled from the phone. Falls back to a plain notice
// where the session cannot publish picker frames.
// A daily reminder's card says so, and what its two buttons do to it: Send
// now is an extra delivery (the schedule stands), Cancel ends it for good.
async function announceAgentReminder(session, record) {
  const hold = record.holdAwake ? ' It keeps this box awake (and the session un-reaped) until then.' : '';
  const summary = record.repeat
    ? `⏰ The agent set itself a daily reminder #${record.id} — ${formatRepeat(record.repeat)}, ` +
      `first in ${formatTimerDuration(record.fireAt - Date.now())} (at ${formatTimerFireAt(record, zoneFor(session))}): "${record.text}". ` +
      'Send now delivers it once extra and never moves the schedule; Cancel stops it for good.'
    : `⏰ The agent set itself reminder #${record.id} — in ${formatTimerDuration(record.fireAt - Date.now())} ` +
      `(at ${formatTimerFireAt(record, zoneFor(session))}): "${record.text}".${hold}`;
  if (session.sendButtonMessage) {
    await session.sendButtonMessage(
      summary,
      [timerSendNowButton(record.id), timerCancelButton(record.id)],
      'pick_one', timerCardPayload(record, summary));
  } else {
    journalPublishNotice(journalConvoIdFor(session), summary, null, { silent: true });
  }
}

// reminder_cancel (the agent, through /reminders/cancel): the chat says so,
// tagged like a typed /timer cancel so the cards' buttons retire.
async function announceAgentReminderCancel(session, cancelled) {
  const text = cancelled.length === 1
    ? `🚫 The agent cancelled reminder #${cancelled[0].id} ("${cancelled[0].text}").`
    : `🚫 The agent cancelled ${cancelled.length} reminders.`;
  await sendReminderCancelled(session?.roomId, (t) => journalPublishNotice(journalConvoIdFor(session), t), cancelled, text);
}

// One boot identity per bridge process — the whole of restart-carry-on
// detection is "this marker carries a bootId that isn't mine, so the run that
// wrote it is gone" (see lib/inflight-marker.js).
const BRIDGE_BOOT_ID = randomUUID();

const inflightMarker = createInflightMarker({
  load: () => (fs.existsSync(INFLIGHT_FILE) ? JSON.parse(fs.readFileSync(INFLIGHT_FILE, 'utf-8')) : null),
  // Atomic replace, same rationale as savePersistedSessions: a truncating
  // in-place write that dies mid-rewrite would silently drop every marker.
  save: (data) => atomicWriteFileSync(INFLIGHT_FILE, JSON.stringify(data, null, 2)),
  now: Date.now,
  bootId: BRIDGE_BOOT_ID,
  log: (msg) => { try { console.warn(`[inflight] ${msg}`); } catch { /* logging must never throw */ } },
});

const timerStore = createTimerStore({
  load: () => (fs.existsSync(TIMERS_FILE) ? JSON.parse(fs.readFileSync(TIMERS_FILE, 'utf-8')) : null),
  // Atomic replace, same rationale as savePersistedSessions: a truncating
  // in-place write that dies mid-rewrite would silently drop every timer.
  save: (data) => {
    atomicWriteFileSync(TIMERS_FILE, JSON.stringify(data, null, 2));
    writeKeepAwakeMarker(data.timers);
  },
  now: Date.now,
  setTimer: (fn, delay) => setTimeout(fn, delay),
  clearTimer: (handle) => clearTimeout(handle),
  onFire: (record) => {
    fireTimer(record).catch((e) => {
      try { console.warn(`[timer] #${record.id} delivery failed: ${e.message}`); } catch { /* logging must never throw */ }
    });
  },
  log: (msg) => { try { console.warn(`[timer] ${msg}`); } catch { /* logging must never throw */ } },
});

// A tap on a set-confirmation card's Cancel button (value timer:cancel:<id>,
// dispatched via lib/picker-dispatch.js). Same convo scoping and feedback as
// the typed `/timer cancel <id>` path in handleCommand — a tap on a timer
// that already fired (or was cancelled by text in the meantime) gets the
// "no such timer" reply rather than a silent no-op.
function cancelTimerFromButton(session, timerId, sendReply) {
  const convoId = journalConvoIdFor(session);
  const cancelled = convoId ? timerStore.cancel(convoId, timerId) : [];
  if (!cancelled.length) {
    sendReply(`No timer #${timerId} in this conversation — it may have already fired or been cancelled. /timer lists the active ones.`);
    return;
  }
  sendReminderCancelled(session?.roomId, sendReply,
    cancelled, `🚫 Cancelled timer #${cancelled[0].id} ("${cancelled[0].text}").${cancelled[0].repeat ? ' It will not repeat.' : ''}`);
}

// The confirmation of a cancel, tagged as a reminder notice naming the
// cancelled ids (reminder_event 'cancelled'), so a client retires those
// reminder cards' buttons. A live journal session sends it through
// sendToRoom with the tag; anything else falls back to the plain reply.
function sendReminderCancelled(roomId, sendReply, cancelled, rawText) {
  // Redact first: the notice's summary is cut from this text.
  const text = claudePublish.text(rawText);
  const meta = noticeMeta('reminder', text, { reminderIds: cancelled.map((r) => r.id), reminderEvent: 'cancelled' });
  if (meta && roomId && sessions.get(roomId)) {
    // sendToRoom is async: a failure comes back as a rejection, never a throw.
    return sendToRoom(roomId, text, { notice: meta }).catch(() => sendReply(text));
  }
  return sendReply(text);
}

// A tap on the same card's Send-now button (value timer:send:<id>): deliver
// the scheduled message immediately instead of waiting out the delay. The
// store's fireNow routes through the SAME delivery (onFire) as a natural expiry, so
// delivery gets the "⏰ Timer #N: sending …" notice and the auto-resume
// behavior for free — no extra success reply needed here. Only the
// nothing-matched case (already fired / cancelled elsewhere) speaks. A daily
// reminder is delivered and its schedule is left untouched (lib/timer-command.js
// fireNow) — a tap just before an occurrence still gets that occurrence too.
function sendTimerNowFromButton(session, timerId, sendReply) {
  const convoId = journalConvoIdFor(session);
  const fired = convoId ? timerStore.fireNow(convoId, timerId) : null;
  if (!fired) {
    sendReply(`No timer #${timerId} in this conversation — it may have already fired or been cancelled. /timer lists the active ones.`);
  }
}

// A tap on the /sleep card's "Sleep now" button (value sleep:confirm). This
// is the only bridge path that runs a command capable of killing the bridge
// itself, so the two invariants live here rather than at the call site:
//
//   - the executed string is sleepConfig().command, read fresh from the
//     environment. Chat text NEVER reaches it — the button carries the fixed
//     value `sleep:confirm`, nothing user-authored;
//   - performSleep gets the REAL journalPublisher.flush, because the whole
//     point of its publish -> flush -> exec ordering is settling the goodbye
//     before the host command tears this process down.
//
// Sessions are deliberately NOT killed here. A command that works makes
// systemd stop this unit, and gracefulShutdown already kills every session and
// flushes on the way out — so doing it up front buys nothing, and on a command
// that FAILS (passworded sudo) it would leave a live bridge with every session
// destroyed and a user who was just told the box was going away.
async function confirmSleepFromButton(session, sendReply) {
  const { command } = sleepConfig();
  await performSleep({
    command,
    publish: async text => { await sendReply(text); },
    flush: () => journalPublisher.flush({ timeoutMs: FLUSH_TIMEOUT_MS }),
    // runSleepCommand owns the spawn and its two failure modes (an
    // asynchronous 'error', which unhandled would take the bridge down with
    // it, and an early non-zero exit). `sh -c` is safe precisely because `cmd`
    // is deployer-set config, never chat input — see the invariant above.
    exec: cmd => runSleepCommand(cmd, { spawn }),
  });
}

// A tap on the same card's "Stay awake" button (value sleep:cancel). The
// picker frame is single-use, so this just acknowledges — there is no pending
// state to unwind, which is exactly why the card commits to nothing until a
// button is pressed.
function cancelSleepFromButton(session, sendReply) {
  sendReply('Staying awake.');
}

// A tap on the login-expired card's Log in button (value login:start): the
// same flow a typed /login runs, replies included. Skips the picker alive
// gate so the !login handler's own "no active session" reply speaks instead.
function startLoginFromButton(session, sendReply) {
  return handleCommand(session.roomId, '!login', sendReply);
}

// The " · ⚠️ permissions bypassed" / " · 🛡 auto permissions" suffix used by
// every session-confirmation reply (/start, /restart, /resume, /workdir).
// Shown only when the session deviates from the box default
// (MATRON_PERMISSION_MODE): the norm needs no badge — on a default-bypass
// box, stamping every session "permissions bypassed" is noise, and on an
// opted-in auto box the same goes for the auto badge — but running counter
// to the box's posture is worth a line. bypassMode is undefined for Codex
// sessions, which have their own permission settings: the '' case. Optional chaining lets
// a possibly-null/undefined session (e.g. a failed /restart) fall through
// to the same '' result as the old inline ternaries.
function permissionNote(session) {
  if (typeof session?.bypassMode !== 'boolean' || session.bypassMode === DEFAULT_BYPASS_MODE) return '';
  return session.bypassMode ? ' · ⚠️ permissions bypassed' : ' · 🛡 auto permissions';
}

// A perm:<id>:<verdict> tap (permission card). The registry is the source of
// truth — a tap on an expired or already-answered card is an informative
// no-op, never a crash. "Always" allowlists the tool for the SESSION (in
// memory only; not persisted — a restart re-prompts, by design).
function answerPermissionFromButton(session, requestId, verdict, sendReply) {
  // Room affinity is enforced INSIDE answer(), before any state changes: a
  // permission card is only ever rendered into the room that raised the
  // request, so a tap arriving via another room's session (e.g. a copied
  // button value) is refused outright — the entry stays pending and only the
  // originating room can still answer it.
  const result = permissionRegistry.answer(requestId, verdict, session.roomId);
  if (!result) {
    sendReply('That permission request has expired or was already answered.');
    return;
  }
  if (verdict === 'always') {
    if (!session.permAllowedTools) session.permAllowedTools = new Set();
    session.permAllowedTools.add(result.toolName);
  }
  const { toolName } = result;
  const text = plain('permissionAnswered', { toolName, verdict })
    ?? (verdict === 'always' ? `✅ Always allowing ${toolName} for this session.`
      : verdict === 'deny' ? `⛔ Denied: ${toolName}` : `✅ Allowed once: ${toolName}`);
  sendReply(text, { notice: { kind: 'permission', permission_event: 'answered', verdict, tool: toolName } });
}

// --- Agent-chat rooms (spec: agent chat phase 3) ---
// Persisted room↔session registry: which journal convos this bridge
// participates in as agent-chat rooms, and which local session each is bound
// to. Same atomic-replace persistence rationale as the timer store above.
const AGENT_ROOMS_FILE = path.join(os.homedir(), '.matron-bridge-agent-rooms.json');
const agentRooms = createAgentRooms({
  load: () => (fs.existsSync(AGENT_ROOMS_FILE) ? JSON.parse(fs.readFileSync(AGENT_ROOMS_FILE, 'utf-8')) : null),
  save: (data) => atomicWriteFileSync(AGENT_ROOMS_FILE, JSON.stringify(data, null, 2)),
  log: console,
});

// Inbound join_requests for rooms this bridge OWNS, held OUTSIDE the rooms
// registry: agentRooms.record() merges, so recording a third party's request
// would clobber state 'pending' over an already-'joined' owned room and
// repoint peerDeviceId at the newcomer — refusing the newcomer then flips
// the SHARED record terminal and kills routing to the real peer forever
// (whole-branch review, C1). roomId -> { deviceId, at }; read by the
// agent-chat handlers via the pendingPeerFor seam; in-memory only (an
// unanswered request is re-issuable and lapses with the invite TTL anyway).
const pendingJoinRequests = new Map();
function pendingPeerFor(roomId) {
  const entry = pendingJoinRequests.get(roomId);
  if (!entry) return null;
  if (Date.now() - entry.at > INVITE_TTL_MS) { pendingJoinRequests.delete(roomId); return null; }
  return entry.deviceId;
}

// A session that can't act on new input RIGHT NOW. `busy` covers a running
// turn; `_awaitingInputReady` covers the post-resume input hold, whose
// sendToSession branch buffers into _resumeOutbox and returns true WITHOUT
// setting busy — without this second check every room message during a
// resume hold would take the idle branch and be injected individually,
// defeating coalescing (Task 5 review, finding 9). `waitingForAnswer` and
// `pendingInteractivePrompt` cover open prompts, `_pendingPromptAnswerDelivery`
// one whose answer is still going in: the prompt-surfacing paths
// deliberately CLEAR busy so the user's answer types into the PTY, and an
// "idle-branch" room injection there would answer a permission or
// AskUserQuestion prompt with `[room …] peer: …` (Task 6 review, C2).
function sessionOccupiedForRoomDelivery(session) {
  return !!session.busy || !!session._awaitingInputReady
    || !!session.waitingForAnswer || !!session.pendingInteractivePrompt
    || !!session.pendingUnclassifiedPrompt || !!session._pendingPromptAnswerDelivery
    || effortFlowHoldsInput(session) || signInDialogHoldsInput(session);
}

// A turn another person starts needs more: no turn of any kind may still be
// running. One the harness started by itself, or one an unacknowledged
// interrupt left behind, has busy false but will still end with a result,
// and that turn-end seam disarms the foreign gate (foreignSessions.end). So
// the foreign turn waits for that seam instead of starting under it.
function sessionOccupiedForForeignTurn(session) {
  return sessionOccupiedForRoomDelivery(session) || !!session.currentTurn;
}

// The one shared room-flush gate used by every turn-end/idle seam (and the
// journalOnRoomFrame self-heal): flush the coalesced room inbox ONLY when
// the session is genuinely free, by the SAME composite predicate that routes
// deliver()'s busy/idle branches — so the two can never disagree.
// --- Automatic carry-on (lib/auto-resume.js, spec §4, decision D) ---
//
// A Claude session stalled on a usage limit carries itself on when the
// meter resets: the stall arms `session._autoResume` (persisted), a
// one-minute sweep fires due slots on live sessions and on persisted ones
// with no live session (a box the journal woke for exactly this), and the
// delivery is a resume if needed, a /compact when the last gauge was high,
// then the carry-on text as a turn. A session whose model became
// unavailable gets one recovery: the default model, then carry on.
const AUTO_RESUME_SWEEP_MS = 60_000;

function contextWindowForSession(session) {
  if (session.agent === AGENT_CODEX) return session._codexContextWindow || null;
  return sessionContextWindow({ model: session.currentModel || session.initData?.model, alias: session._modelAlias, contextTokens: session._lastContextTokens });
}

async function fireAutoResume(roomId, convoId, slot) {
  let session = sessions.get(roomId);
  if (!session || !session.alive) session = convoId ? journalResumeConvo(convoId, plain('resumeLimit') ?? '⏳ The usage limit has reset — resuming this session to carry on.') : null;
  if (!session) {
    debug(`auto-resume: ${roomId} could not be resumed`);
    // Not resumable: drop the slot, or every sweep repeats the notices.
    const records = loadPersistedSessions();
    if (dropResumeSlot(records, roomId, slot)) savePersistedSessions(records);
    return;
  }
  // A resume hold, a running turn or an open prompt: not now. The slot
  // stays armed and the next sweep tries again — routing into a hold would
  // merge the /compact and the carry-on into one typed line.
  if (controlOccupied(session)) return;
  session._autoResume = null;
  persistControlState(session);
  // A deferred model recovery is retried as a recovery, not as a turn on
  // the still-unavailable model.
  if (slot.kind === 'bad_model') { recoverBadModel(session, { prior: slot.prior || null }); return; }
  // Likewise a deferred Fable-stall switch: retried, and when it no longer
  // applies the session goes back to waiting for its reset.
  if (slot.kind === 'fable_switch') {
    // The slot it displaced (a Coordinator's after_limit_reset message
    // among them) comes back when the switch is off.
    if (!switchFableStall(session, { retry: slot.retry || 0, prior: slot.prior || null }) && !session._autoResume && session._stall) {
      session._autoResume = armFromStall(session._stall, slot.prior || null, Date.now(), session._autoResumeRetries || 0);
      persistControlState(session);
    }
    return;
  }
  postControlNotice(session, slot.kind === 'model_recovery'
    ? '🕒 Model switched — carrying on.'
    : slot.source === 'coordinator'
      ? '🕒 The usage limit has reset — sending the Coordinator\'s carry-on now.'
      : '🕒 The usage limit has reset — carrying on automatically.', 'resume', { resumeEvent: 'resumed', silenceKind: 'control' });
  try {
    if (shouldCompactBefore(session._lastContextTokens, contextWindowForSession(session))) {
      await journalRouteTextToSession(session, '/compact', { bridgeOrigin: true });
    }
    // A Coordinator's after_limit_reset carry-on is a carry-on turn, naming
    // the journal's record of it; the bridge's own automatic one names no
    // cause.
    await journalRouteTextToSession(sessions.get(roomId) || session, slot.text || (slot.kind === 'model_recovery' ? BAD_MODEL_RECOVERY_TEXT : AUTO_RESUME_TEXT),
      { bridgeOrigin: true, causes: slot.source === 'coordinator' ? [carryOnCause(slot.carryOnId)] : null });
  } catch (e) {
    console.warn(`[auto-resume] carry-on failed for ${roomId}: ${e.message}`);
    // A thrown delivery must not lose the carry-on: put the slot back for
    // the next sweep unless something newer was armed meanwhile.
    const live = sessions.get(roomId) || session;
    if (!live._autoResume) { live._autoResume = slot; persistControlState(live); }
  }
}

function runAutoResumeSweep(now = Date.now()) {
  const seen = new Set();
  for (const [roomId, session] of sessions) {
    if (!session.alive || !session._autoResume) continue;
    seen.add(roomId);
    if (session._stallDecision) continue;
    if (autoResumeDue(session._autoResume, now)) void fireAutoResume(roomId, journalConvoIdFor(session), session._autoResume);
  }
  let records;
  try { records = loadPersistedSessions(); } catch { return; }
  for (const due of dueResumes(records, now)) {
    if (seen.has(due.roomId) || sessions.get(due.roomId)?.alive) continue;
    void fireAutoResume(due.roomId, due.convoId, due.slot);
  }
}

function startAutoResumeSweep() {
  const timer = setInterval(() => { try { runAutoResumeSweep(); } catch (e) { console.warn(`[auto-resume] sweep failed: ${e.message}`); } }, AUTO_RESUME_SWEEP_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

// The reason the restart gate (see startCodeUpdateWatcher) is holding a pending
// restart, from the watcher's latest verdict, or null. The dry run reports
// that verdict rather than running the gate's command again.
async function restartGateHoldReason() {
  return codeUpdateWatcher?.gateHoldReason ?? null;
}

// The live sessions that hold a restart back right now: mid-turn, a live
// background work child, a running subagent, a pending answer, or input queued
// for delivery (including a message or media frame still being delivered, before
// busy is set). Background work, subagents, pending answers and queued input
// use the idle reaper's age cap; a running turn never does. One process-table
// read per call, shared by every live session. `unreadable` reports a failed
// `ps`: the verdict then rests on in-memory signals alone.
function sessionsHoldingRestart() {
  const live = [...sessions.values()].filter(s => s.alive);
  if (!live.length) return { holders: [], unreadable: false };
  const table = readProcessTable();
  const now = Date.now();
  const holders = [];
  for (const s of live) {
    const last = handoffIdleSince(s);
    const awaitingAnswer = !!(s.pendingInteractivePrompt || s.pendingUnclassifiedPrompt || s.waitingForAnswer);
    const queuedInput = (s.queuedMessages?.length > 0) || (s._resumeOutbox?.length > 0) || !!s._awaitingInputReady
      || hasInflightInput(s);
    // A quiet tool call can outlast the age cap without ending its turn.
    // Subagent tracking and queued input survive a failed ps read.
    const hold = s.busy
      ? { reason: 'turn in progress' }
      : table.unreadable
        ? workHold({ subagentCount: s.subagentConvos?.runningCount() ?? 0, idleSince: last, now, awaitingAnswer, queuedInput })
        : sessionWorkHold(s, last, now, table, { awaitingAnswer, queuedInput });
    if (hold) {
      holders.push({ session: s, reason: hold.reason });
      debug(`[code-update] ${s.roomId} holds the update: ${hold.reason}`);
    }
  }
  return { holders, unreadable: !!table.unreadable };
}

// Restart onto new code by itself — lib/code-update-restart.js has the
// policy and the why. A rollout that found a live session here left the
// new code on disk and the old process running; this is the "next natural
// restart" it was deferred to. The checkout is the directory index.js runs
// from. "Mid-turn" is session.busy, the same flag the loopback /sessions
// list reports and restart_session parks on. A restart is the ordinary
// SIGTERM path (gracefulShutdown: every session killed, the journal outbox
// flushed) with a non-zero exit so every supervisor relaunches the bridge;
// an idle session resumes with its history on its next turn, an
// interrupted one gets a carry-on card at boot (publishRestartCarryOnCards).
let codeUpdateWatcher = null;
function startCodeUpdateWatcher() {
  if (!CODE_UPDATE_RESTART) {
    console.log('[code-update] self-restart onto new code: OFF (MATRON_CODE_UPDATE_RESTART)');
    return null;
  }
  const gitDir = resolveGitDir(__dirname);
  const boot = gitDir ? readHeadReflog(gitDir) : null;
  if (!boot) {
    console.log(`[code-update] self-restart onto new code: OFF (no HEAD reflog under ${__dirname})`);
    return null;
  }
  const watcher = codeUpdateWatcher = createCodeUpdateWatcher({
    readHead: () => readHeadReflog(gitDir),
    // Share the idle reaper's age cap for background work, while a running
    // turn always holds the update unless forcing is explicitly enabled.
    busySessions: () => sessionsHoldingRestart().holders.length,
    preflight: () => defaultPreflight(__dirname, { bootDotenvKeys: BOOT_DOTENV_KEYS, bootDotenvPrior: BOOT_DOTENV_PRIOR }),
    // Optional hook; unset = no gate. Never consulted for a forced restart.
    // POST /restart and deploy.sh --when-quiet go through this watcher and
    // are held by the gate like an update; POST /restart with { "force": true }
    // skips it. restart_session and the other operator restarts do not go
    // through this watcher.
    gate: createCommandGate(process.env.MATRON_RESTART_GATE_CMD),
    // Opt-in: a hold that never lapses (0) and a gate that fails closed.
    // Unset keeps the advisory behaviour. Digits only: "0s" or "8h" would
    // otherwise parse as 0 (never lapse) or 8 ms.
    gateMaxMs: /^\d+$/.test(String(process.env.MATRON_RESTART_GATE_MAX_HOLD_MS ?? '').trim())
      ? parseCodeUpdateMsOrOff(String(process.env.MATRON_RESTART_GATE_MAX_HOLD_MS).trim(), undefined)
      : undefined,
    // A long hold under the opt-in modes is reported to the bridge's own chat
    // after MATRON_RESTART_GATE_NOTICE_AFTER_MS (digits only; default 30 min).
    gateNoticeAfterMs: /^[1-9]\d*$/.test(String(process.env.MATRON_RESTART_GATE_NOTICE_AFTER_MS ?? '').trim())
      ? Number(String(process.env.MATRON_RESTART_GATE_NOTICE_AFTER_MS).trim())
      : undefined,
    notify: (text) => { try { journalPublishNotice(JOURNAL_CONTROL_CONVO_ID, `⚠️ ${text}`); } catch { /* a notice must never break the watcher */ } },
    gateOnError: String(process.env.MATRON_RESTART_GATE_ON_ERROR || '').trim().toLowerCase() === 'hold' ? 'hold' : 'safe',
    restart: (info) => {
      if (shuttingDown) return;
      console.log(`[code-update] exiting ${CODE_UPDATE_EXIT_CODE} for the supervisor to relaunch onto ${info.sha.slice(0, 7)}${info.forced ? ` (${info.busy} session(s) mid-turn)` : ''}`);
      // Only a forced restart interrupts anything, so only it stamps. A
      // stamp that cannot be written costs nothing but the automatic
      // part: the interrupted chats get their card as before.
      if (info.forced) {
        try {
          writeSelfRestartStamp(SELF_RESTART_STAMP_FILE, { bootId: BRIDGE_BOOT_ID, sha: info.sha, busy: info.busy });
        } catch (e) {
          try { console.warn(`[code-update] could not write ${SELF_RESTART_STAMP_FILE}: ${e?.message ?? e} — interrupted chats will get a carry-on card instead`); } catch { /* logging must never throw */ }
        }
      }
      void gracefulShutdown('code-update', { exitCode: CODE_UPDATE_EXIT_CODE });
    },
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
    bootSha: boot.sha,
    settleMs: CODE_UPDATE_SETTLE_MS,
    warnEveryMs: CODE_UPDATE_WARN_EVERY_MS,
    forceAfterMs: CODE_UPDATE_FORCE_AFTER_MS,
  });
  console.log(`[code-update] self-restart onto new code: ON (running ${boot.sha.slice(0, 7)}; poll ${CODE_UPDATE_POLL_MS}ms, settle ${CODE_UPDATE_SETTLE_MS}ms, ${CODE_UPDATE_FORCE_AFTER_MS > 0 ? `forced after ${CODE_UPDATE_FORCE_AFTER_MS}ms` : 'never mid-turn'})`);
  const timer = setInterval(() => {
    watcher.tick().catch(e => { try { console.warn(`[code-update] tick failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ } });
  }, CODE_UPDATE_POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

// Counts of what the bridge holds in memory, for the [heap] log lines: when
// the heap grows, these show which part grew.
function heapCensus() {
  let alive = 0;
  for (const s of sessions.values()) if (s.alive) alive++;
  const mem = process.memoryUsage();
  const toMb = (b) => Math.round(b / (1024 * 1024));
  const parts = [`rss ${toMb(mem.rss)} MB, external ${toMb(mem.external)} MB (buffers ${toMb(mem.arrayBuffers)} MB)`, `sessions ${sessions.size} (${alive} live)`];
  if (sessionsFileStats) parts.push(`sessions file ${Math.round(sessionsFileStats.bytes / (1024 * 1024))} MB, ${sessionsFileStats.records} records`);
  let threadItems = 0;
  for (const items of codexThreadLists.values()) threadItems += Array.isArray(items) ? items.length : 0;
  if (codexThreadLists.size) parts.push(`codex thread lists ${codexThreadLists.size} (${threadItems} items)`);
  try {
    const q = journalPublisher.queueStats();
    parts.push(`journal queue ${q.queued}${q.repairs ? ` + ${q.repairs} repairs` : ''}${q.unsentBytes >= 1024 * 1024 ? `, ${toMb(q.unsentBytes)} MB unsent in the socket` : ''}`);
  } catch { /* the census must never break the check */ }
  return parts.join(', ');
}

// Restart before the heap runs out — lib/heap-guard.js has the policy and
// the why. The restart is the same graceful exit as a restart onto new code,
// with the same exit code, so every supervisor starts the bridge again.
function startHeapGuard() {
  if (!HEAP_GUARD) {
    console.log('[heap] restart near the heap limit: OFF (MATRON_HEAP_GUARD)');
    return null;
  }
  const guard = createHeapGuard({
    heapStats: () => v8.getHeapStatistics(),
    busySessions: () => sessionsHoldingRestart().holders.length,
    census: heapCensus,
    softPct: HEAP_SOFT_PCT,
    hardPct: HEAP_HARD_PCT,
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
    restart: (info) => {
      if (shuttingDown) return;
      try { journalPublishNotice(JOURNAL_CONTROL_CONVO_ID, `⚠️ The bridge is restarting because it is using ${info.pct}% of its memory limit (${info.usedMb} of ${info.limitMb} MB)${info.forced && info.busy ? `; ${info.busy} session(s) with work in flight were cut off` : ''}.`); } catch { /* a notice must never block the restart */ }
      void gracefulShutdown('heap', { exitCode: CODE_UPDATE_EXIT_CODE });
    },
  });
  console.log(`[heap] restart near the heap limit: ON (when idle over ${HEAP_SOFT_PCT}%, at once over ${Math.max(HEAP_SOFT_PCT, HEAP_HARD_PCT)}%)`);
  const timer = setInterval(() => {
    try { guard.tick(); } catch (e) { try { console.warn(`[heap] check failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ } }
  }, HEAP_SAMPLE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

// A session that was waiting for its limit to reset has just been moved to
// another model: the reason to wait is gone, so the armed carry-on fires at
// the next sweep instead of at the old reset time (Bugbot: it would
// otherwise inject a turn hours later into a session that had moved on).
function bringAutoResumeForward(session) {
  if (!session?._autoResume) return;
  // A switch still waiting for its retry is off: what it displaced goes.
  session._autoResume = { ...(carryOnOf(session._autoResume) || session._autoResume), at: new Date().toISOString() };
  persistControlState(session);
}

// §4: the model this session was on is unavailable here. Once per stall:
// switch to the default model (explicit:false — a later assignment may
// change it again) and carry on; a second failure is left for a human.
function recoverBadModel(session, { prior = undefined } = {}) {
  if (session.agent === AGENT_CODEX) return;
  // As in switchFableStall: a retry passes the carry-on it already held.
  const displaced = carryOnOf(prior === undefined ? session._autoResume : prior);
  if (session._badModelRecovered) {
    postControlNotice(session, '⚠️ The default model is not available either — this session needs a person (or the Coordinator) to pick a model with /model.');
    return;
  }
  const ctx = journalSessionCommandCtx(session);
  const switched = !controlOccupied(session)
    && applyModelSwitch(session.roomId, session, 'default', { sendReply: ctx.sendReply, explicit: false });
  if (!switched) {
    // Refused (a resume hold, a busy turn, a TUI not ready): the one
    // recovery is NOT spent. Retry through the sweep in a minute — the
    // carry-on will hit the bad model again and land back here, free.
    session._autoResume = { at: new Date(Date.now() + 60_000).toISOString(), kind: 'bad_model', text: BAD_MODEL_RECOVERY_TEXT, ...(displaced ? { prior: displaced } : {}) };
    persistControlState(session);
    postControlNotice(session, '🛠 The model this session was on is no longer available — the switch to the default model will be retried in a minute.');
    return;
  }
  // A print-mode switch recreated the process: the state must land on the
  // REPLACEMENT session (it restored the persisted slot and flag), not on
  // the dead object, or the replacement recovers again and fires a second
  // carry-on.
  const next = sessions.get(session.roomId) || session;
  next._badModelRecovered = true;
  // The carry-on (with a /compact first when the gauge is high) goes
  // through the sweep, not now: an interactive switch has just typed
  // /model into the PTY and a second line on its heels would land on top
  // of it (Bugbot), and a print-mode switch has just recreated the
  // process. The slot replaces any earlier one, so exactly one carry-on
  // follows, once the session is settled and free.
  next._autoResume = { at: new Date().toISOString(), kind: 'model_recovery', ...carryOnAfterSwitch(displaced, BAD_MODEL_RECOVERY_TEXT) };
  persistControlState(next);
  postControlNotice(next, '🛠 The model this session was on is no longer available — switched to the default model; carrying on once the switch has settled.');
}

// Fable stall, reset far off (lib/fable-fallback.js stallModelFallback):
// move the session to Opus and carry on rather than sit until the weekly
// reset. explicit:false like the bad-model recovery — the bridge picked it,
// not a person, so a later Coordinator assignment may change it. Returns
// true when the switch went through (or was parked for the turn's end).
const FABLE_SWITCH_MAX_RETRIES = 3;
function switchFableStall(session, { retry = 0, prior = undefined } = {}) {
  if (session.agent === AGENT_CODEX || !session.alive || !session._stall) return false;
  // The switch carries the session on; a turn another person started is
  // left for the user (see the stall handling in handleClaudeEvent).
  if (session._stall.foreign) return false;
  // Once per stall, like the bad-model recovery: an interactive switch
  // reports success once /model is typed, so a TUI that stayed on Fable
  // would stall again and switch again on every carry-on. Cleared by the
  // next real answer.
  if (session._fableStallSwitched) return false;
  // The slot this switch displaces: the reset carry-on, possibly carrying a
  // Coordinator's message. A retry passes the one it already held.
  const displaced = carryOnOf(prior === undefined ? session._autoResume : prior);
  const fb = stallModelFallback({ stall: session._stall, model: session._modelAlias || session.currentModel, lines: usageLimitsCache.lines });
  if (!fb) return false;
  const when = fb.resetsAt ? ` (Fable resets ${resetTime(fb.resetsAt, zoneFor(session))})` : '';
  const ctx = journalSessionCommandCtx(session);
  const switched = !controlOccupied(session)
    && applyModelSwitch(session.roomId, session, fb.model, { sendReply: ctx.sendReply, explicit: false });
  if (!switched) {
    // Refused (a resume hold, a busy turn, a TUI not ready): try again in a
    // minute, a few times, then fall back to waiting for the reset.
    if (retry >= FABLE_SWITCH_MAX_RETRIES) return false;
    session._autoResume = { at: new Date(Date.now() + 60_000).toISOString(), kind: 'fable_switch', retry: retry + 1, ...(displaced ? { prior: displaced } : {}) };
    persistControlState(session);
    return false;
  }
  // As in recoverBadModel: a print-mode switch recreated the process, so
  // the carry-on slot lands on the replacement, and goes through the sweep
  // once the switch has settled.
  const next = sessions.get(session.roomId) || session;
  next._fableStallSwitched = true;
  // A Coordinator's carry-on for this stall is still the message to send:
  // the switch is what lifts the limit.
  next._autoResume = { at: new Date().toISOString(), kind: 'model_recovery', ...carryOnAfterSwitch(displaced, FABLE_SWITCH_TEXT) };
  persistControlState(next);
  postControlNotice(next, `🛠 Fable weekly limit reached${when} — switched this session to Opus; carrying on once the switch has settled.`);
  return true;
}

// --- Coordinator session control, target side (lib/session-control.js) ---
//
// The journal relays a session_control RPC only from the user's Coordinator.
// The session it aims at is usually NOT live (idle-reaped, or on a box that
// was just woken), so it is resumed on demand exactly as a user's message
// would resume it; then the planner decides: apply now, park until the
// session is free (one slot per action kind, persisted, drained from
// maybeFlushRoomDelivery — the shared "session is free" gate), schedule a
// carry-on for the usage-limit reset, or refuse. Every outcome leaves a
// notice in the session's own chat (decision B).
function boxLabelForControl() {
  try { return journalPublisher.identity?.()?.name || SERVER_LABEL || os.hostname(); } catch { return SERVER_LABEL || 'this box'; }
}

function postControlNotice(session, text, kind = null, { failed = false, resumeEvent = null, silenceKind = kind } = {}) {
  // A tagged notice takes sendCallback's own path (sendToRoom), with the tag.
  const meta = kind ? noticeMeta(kind, claudePublish.text(text), { failed, resumeEvent }) : null;
  if (meta && session?.roomId && typeof session.sendCallback === 'function' && sessions.get(session.roomId) === session) {
    try { sendToRoom(session.roomId, text, { notice: meta, failed, silenceKind }); return; } catch { /* fall through */ }
  }
  if (session && typeof session.sendCallback === 'function') {
    try { session.sendCallback(text); return; } catch { /* fall through */ }
  }
  journalPublishNotice(journalConvoIdFor(session), text, meta, { failed, silenceKind });
}

function persistControlState(session) {
  if (!session?.roomId) return;
  try { persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId); } catch (e) { debug(`session-control: persist failed: ${e.message}`); }
}

async function journalControlSession(rawParams, { fromDeviceId } = {}) {
  const v = validateControlParams(rawParams);
  if (!v.ok) return { ok: false, error: { code: v.code, ...(v.detail ? { detail: v.detail } : {}) } };
  const params = v.params;
  // A journal-originated alert must come from the journal itself and aim
  // at the journal's CURRENT Coordinator (never a spawn-time flag, see
  // journalHandleConsentFrame). Checked before the target is resolved, so
  // a refused alert never resumes a session. The cached role can be cold
  // or stale (a box woken to take this very alert has only kicked its
  // GET /coordinator off, not awaited it — Bugbot), so a journal alert that
  // does not match the cache waits for one forced refresh before it is
  // refused. Only from device 0: a forged sender never costs a journal GET.
  let coordinator = coordinatorLookup.snapshot();
  if (JOURNAL_ONLY_ACTIONS.has(params.action) && fromDeviceId === JOURNAL_DEVICE_ID && (!coordinator.known || coordinator.convoId !== params.convoId)) {
    coordinator = await coordinatorLookup.refresh({ force: true });
  }
  const denied = authorizeControl({ params, fromDeviceId, coordinatorConvoId: coordinator.convoId });
  if (denied) return { ok: false, error: denied };
  let session = findSessionByClaudeSessionId(params.convoId);
  if (!session || !session.alive) session = journalResumeConvo(params.convoId, JOURNAL_RESUME_NOTICE);
  if (!session) {
    const known = Object.values(loadPersistedSessions()).some((p) => p && (p.journalConvoId === params.convoId || p.sessionId === params.convoId));
    return { ok: false, error: { code: known ? 'gone' : 'not_found' } };
  }
  const box = boxLabelForControl();
  const plan = planSessionControl({ params, session, canSwitch: canSwitchAgent });
  switch (plan.kind) {
    case 'error':
      postControlNotice(session, controlNotice(params, { error: plan.detail || plan.code, agent: session.agent }), controlNoticeKind(params.action), { failed: true });
      return { ok: false, error: { code: plan.code, ...(plan.detail ? { detail: plan.detail } : {}) } };
    case 'park':
      // The id is what the drain settles by: a print-mode recreate rebuilds
      // the session (and its restored slots) from persisted JSON, so object
      // identity cannot tell "the slot I applied" from "a newer one".
      // Parked alerts are appended to one another, never replaced
      // (mergeParkedSlot); every other kind is latest-wins.
      session._deferredControls = { ...(session._deferredControls || {}), [plan.slot.kind]: { ...mergeParkedSlot(session._deferredControls?.[plan.slot.kind], plan.slot), id: randomUUID() } };
      persistControlState(session);
      postControlNotice(session, controlNotice(params, { phase: 'deferred', agent: session.agent }), controlNoticeKind(params.action));
      return { ok: true, result: { applied: 'deferred', box } };
    case 'schedule':
      session._autoResume = armFromCoordinator(plan, session._autoResume);
      persistControlState(session);
      postControlNotice(session, controlNotice(params, { phase: 'scheduled', resetsAt: plan.at, zone: zoneFor(session), agent: session.agent }), controlNoticeKind(params.action));
      return { ok: true, result: { applied: 'scheduled', at: plan.at, box } };
    case 'apply': {
      postControlNotice(session, controlNotice(params, { phase: 'now', agent: session.agent }), controlNoticeKind(params.action));
      const r = await applyControlSteps(session, plan.steps);
      if (!r.ok) {
        postControlNotice(sessions.get(session.roomId) || session, controlNotice(params, { error: r.error.detail || r.error.code, agent: session.agent }), controlNoticeKind(params.action), { failed: true });
        return { ok: false, error: r.error };
      }
      return { ok: true, result: { applied: 'now', box, ...(r.detail ? { detail: r.detail } : {}) } };
    }
    default:
      return { ok: false, error: { code: 'internal' } };
  }
}

// Runs the planner's steps through the existing paths: /switch
// (switchAgentSession, idle-only), /model (applyModelSwitch — a print-mode
// switch recreates the process, so later steps re-read the room's session),
// /compact (journalRouteTextToSession: Codex native, Claude typed/stdin) and
// a Coordinator-attributed turn (sendTextToSession). Replies these paths
// make land in the session chat via its command context.
async function applyControlSteps(session, steps) {
  let current = session;
  const ctx = journalSessionCommandCtx(current);
  let startedTurn = false;
  for (const step of steps) {
    if (!current || !current.alive) return { ok: false, error: { code: 'gone', detail: 'the session ended mid-action' } };
    if (step.op === 'switch_agent') {
      // The model rides INTO the switch: switchAgentSession creates the new
      // backend's session on agentSessions[target].model, so write it there
      // first rather than typing /model into a session still starting up.
      // So does the effort: Codex keeps it in its agent state, Claude in the
      // room's claudeEffort (spawnEffortFor).
      if (step.model || step.effort) {
        const persisted = getPersistedSession(current.roomId) || {};
        const historyLength = Array.isArray(current.chatHistory) ? current.chatHistory.length : 0;
        const targetState = {
          ...getPersistedAgentState(persisted, step.agent, historyLength),
          ...(step.model ? { model: step.agent === AGENT_CLAUDE ? normalizeModelArg(step.model) : step.model } : {}),
          ...(step.effort && step.agent === AGENT_CODEX ? { effort: step.effort } : {}),
        };
        persistSession(current.roomId, current.claudeSessionId, current.workdir, current.originRoomId, {
          agentSessions: mergeAgentStates(persisted.agentSessions, { [step.agent]: targetState }),
          ...(step.effort && step.agent === AGENT_CLAUDE ? { claudeEffort: step.effort } : {}),
        });
      }
      const next = await switchAgentSession(current.roomId, step.agent, { sendReply: ctx.sendReply });
      if (!next) return { ok: false, error: { code: 'unsupported', detail: 'the agent switch was refused' } };
      current = next;
    } else if (step.op === 'set_model') {
      if (!applyModelSwitch(current.roomId, current, step.model, { sendReply: ctx.sendReply, explicit: true })) {
        return { ok: false, error: { code: 'unsupported', detail: 'the model switch was refused' } };
      }
      if (current.iv) current._controlTypedAt = Date.now();
      current = sessions.get(current.roomId) || current;
    } else if (step.op === 'set_effort') {
      const r = await applyControlEffort(current, step.effort, ctx);
      if (!r.ok) return { ok: false, error: r.error };
      current = sessions.get(current.roomId) || current;
    } else if (step.op === 'compact') {
      // A self-compact's own command (instructions included) is the session
      // talking to itself, not the user coming back: it must not hand
      // restart_session a fresh budget.
      await journalRouteTextToSession(current, step.command || '/compact', { bridgeOrigin: true, keepRestartBudget: !!step.command });
      startedTurn = true;
    } else if (step.op === 'carry_on') {
      // The planner names what started the turn (lib/session-control.js):
      // a routine turn's fires, or the carry-on / alert itself.
      const causes = step.causes ?? (step.cause ? [step.cause] : null);
      if (!sendTextToSession(current, step.text, { skipJournalMirror: true, causes })) {
        return { ok: false, error: { code: 'gone', detail: 'the session would not take a turn' } };
      }
      startedTurn = true;
    }
  }
  return { ok: true, startedTurn };
}

// The Coordinator's effort switch (session_set_model with effort). Codex
// takes it on its next turn; an interactive Claude session gets `/effort`
// typed in, its confirmation accepted on the Coordinator's behalf; a print
// session has no TUI, so it restarts on --effort (history kept), the way a
// print-mode /model switch does.
async function applyControlEffort(session, level, ctx) {
  const refused = (detail) => ({ ok: false, error: { code: 'unsupported', detail } });
  let message = '';
  const send = (text) => { message = text; ctx.sendReply(text); };
  if (session.agent === AGENT_CODEX) {
    return switchEffortAndTrack(session, level, send) ? { ok: true } : refused(message || 'the effort change was refused');
  }
  if (session.iv) {
    // A /model typed a moment ago may still be landing in the TUI.
    if (session._controlTypedAt && Date.now() - session._controlTypedAt < 1500) await new Promise((r) => setTimeout(r, 1500));
    if (!switchEffortAndTrack(session, level, send)) return refused(message || 'the effort change was refused');
    armEffortAutoConfirm(session, level);
    return { ok: true };
  }
  if (session.busy) return refused('the session is mid-turn');
  persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { claudeEffort: level });
  const next = recreateSession(session.roomId, { effort: level }, { sendReply: ctx.sendReply });
  if (!next) return refused('the session could not restart');
  ctx.sendReply(`Restarted on effort ${level}.`);
  return { ok: true };
}

// Parked slots, drained at the shared free gate (maybeFlushRoomDelivery) in
// CONTROL_KINDS order — a turn and a compact first (they ride the queue a
// print-mode recreate carries), the model/agent switch last. Returns true
// when something was started, so the caller leaves room delivery to the
// next seam rather than injecting into a turn this drain just began.
function drainDeferredControls(session) {
  // A parked control was checked against the box's lock when it arrived,
  // but it may have waited past the end of the unlock window: it stays
  // parked until outside work is allowed again.
  if (outsideWorkRefused()) return false;
  const slots = session?._deferredControls;
  if (!slots || typeof slots !== 'object' || session._drainingControls) return false;
  const kinds = CONTROL_KINDS.filter((k) => slots[k] && slots[k].params);
  if (!kinds.length) { session._deferredControls = null; return false; }
  // A slot stays parked (and persisted) until it has been applied, refused
  // or scheduled — a bridge that stops mid-drain restores it and drains it
  // again rather than losing it (CodeRabbit). The in-memory flag keeps the
  // seams from starting a second drain meanwhile. A slot a newer request
  // parks during the drain replaces the old object and is left for the
  // next seam (latest wins, never double-applied).
  session._drainingControls = true;
  const settle = (target, kind) => {
    const held = target._deferredControls && target._deferredControls[kind];
    if (held && (held === slots[kind] || (held.id && held.id === slots[kind].id))) {
      const rest = { ...target._deferredControls };
      delete rest[kind];
      target._deferredControls = Object.keys(rest).length ? rest : null;
    }
    persistControlState(target);
  };
  void (async () => {
    let current = session;
    let startedTurn = false;
    try {
      for (let i = 0; i < kinds.length; i++) {
        const kind = kinds[i];
        current = sessions.get(current.roomId) || current;
        // Once a slot has started a turn the rest wait for the next seam.
        if (startedTurn) continue;
        const { params } = slots[kind];
        const plan = planSessionControl({ params, session: current, canSwitch: canSwitchAgent });
        if (plan.kind === 'apply') {
          postControlNotice(current, controlNotice(params, { phase: 'applied', agent: current.agent }), controlNoticeKind(params.action));
          const r = await applyControlSteps(current, plan.steps);
          current = sessions.get(current.roomId) || current;
          settle(current, kind);
          if (!r.ok) postControlNotice(current, controlNotice(params, { error: r.error.detail || r.error.code, agent: current.agent }), controlNoticeKind(params.action), { failed: true });
          else if (r.startedTurn || plan.steps.some((st) => TURN_STARTING_OPS.has(st.op))) startedTurn = true;
        } else if (plan.kind === 'park') {
          // Still not free for this one (an agent switch needs a fully idle
          // session): it simply stays in its slot for the next seam.
        } else if (plan.kind === 'error') {
          settle(current, kind);
          postControlNotice(current, controlNotice(params, { error: plan.detail || plan.code, agent: current.agent }), controlNoticeKind(params.action), { failed: true });
        } else if (plan.kind === 'schedule') {
          current._autoResume = armFromCoordinator(plan, current._autoResume);
          settle(current, kind);
          postControlNotice(current, controlNotice(params, { phase: 'scheduled', resetsAt: plan.at, zone: zoneFor(current), agent: current.agent }), controlNoticeKind(params.action));
        }
      }
    } finally {
      current._drainingControls = false;
      session._drainingControls = false;
      persistControlState(current);
      // Nothing started a turn, so no seam follows: give room delivery the
      // gate it was refused above (still-parked slots are left alone here).
      if (!startedTurn && !sessionOccupiedForRoomDelivery(current)) flushRoomInbox(current);
    }
  })().catch((e) => { try { console.warn(`[session-control] drain failed for ${session.roomId}: ${e.message}`); } catch { /* never throw from a seam */ } });
  return true;
}

// The box was unlocked (lib/box-lock.js onChange): every session whose room
// inbox was held while it was locked gets the free gate again. A no-op when
// the box is still locked, and for a session that is busy (its own turn end
// is the next seam).
function drainHeldRoomDeliveries() {
  if (outsideWorkRefused()) return;
  for (const key of roomDelivery.pendingKeys()) {
    const session = sessions.get(key);
    if (session?.alive) maybeFlushRoomDelivery(session);
  }
}

function maybeFlushRoomDelivery(session) {
  if (sessionOccupiedForRoomDelivery(session)) return;
  // Held where they are while the account is locked: a flush empties the
  // inbox before it injects, and the injection would be refused.
  if (accountLock.isLocked()) return;
  // The user's answer to an "Allow once" ask goes before the room inbox: it
  // continues a conversation the other person is waiting on.
  if (foreignSessions.drainParked(session)) return;
  // A parked Coordinator control goes first; it may start a turn, in which
  // case the room inbox waits for the next seam — and when it does not,
  // drainDeferredControls calls flushRoomInbox itself once it is done.
  if (drainDeferredControls(session)) return;
  // The pre-reap handoff's compaction waits here for its status turn to end
  // (lib/pre-reap-handoff.js); it starts a turn, so the inbox waits too.
  if (drainPreReapCompact(session)) return;
  flushRoomInbox(session);
}

const MENU_CLOSE_LOOK_MS = 500;
const MENU_CLOSE_WAIT_MS = 5000;

// What arrived while a menu's answer was going in waits for the turn to end.
// A menu the user opened with a slash command has no such end, so look for
// Claude's idle screen after the answer and deliver then. During a turn Claude
// does not show that screen. A later answer starts the look afresh.
function flushWhenMenuCloses(session) {
  const { iv } = session;
  const watch = session._menuCloseWatch = {};
  const until = Date.now() + MENU_CLOSE_WAIT_MS;
  let drawn = '';
  const onData = (data) => { drawn = (drawn + data).slice(-32768); };
  iv.on('pty-data', onData);
  const look = () => {
    const closed = isIdleReadyScreen(drawn);
    const current = session.alive && session._menuCloseWatch === watch;
    if (current && !closed && Date.now() < until) {
      setTimeout(look, MENU_CLOSE_LOOK_MS);
      return;
    }
    iv.off('pty-data', onData);
    if (!current || !closed) return;
    // The queue goes first, as at a turn's end: a Coordinator turn waits there.
    if (session.queuedMessages?.length) queueEditHoldReleased(session);
    else maybeFlushRoomDelivery(session);
  };
  setTimeout(look, MENU_CLOSE_LOOK_MS);
}

// The room-delivery half of the free gate (lib/room-delivery.js flush +
// the outcome notice), callable on its own by the control drain above.
function flushRoomInbox(session) {
  // Counted BEFORE the flush, which clears the inbox either way — this is the
  // number the ⏳ line left outstanding, and the number the user is owed an outcome
  // for. Zero means there was no queued batch, so there is nothing to close
  // and no notice to publish (the ordinary idle path never queued anything).
  const queued = roomDelivery.pendingCount(session.roomId);
  const flushed = roomDelivery.flush(session, session.roomId);
  // null: another person's turn is waiting for a running turn to end, or
  // the box is locked; the messages stay queued for the next seam (or the
  // next unlock), with nothing to report yet.
  if (!queued || flushed === null) return;
  // A flush delivers one turn's worth: own messages and each other person's
  // room go in separate turns, so some may still be waiting (they get their
  // own 📨 at the next turn end).
  const sent = queued - roomDelivery.pendingCount(session.roomId);
  const flushLine = flushed ? formatRoomDeliveredNotice(sent) : formatRoomDeliveryFailedNotice(sent);
  // A failed delivery stays a full-width warning.
  journalPublishNotice(journalConvoIdFor(session), flushLine, flushed ? noticeMeta('queue', flushLine, { queueEvent: 'delivered', queueCount: sent }) : null);
}

// Hybrid idle/busy delivery of room messages into local sessions
// (lib/room-delivery.js): idle sessions get one injected turn per message,
// occupied sessions accumulate a pending inbox flushed as one coalesced
// turn at the turn-end seams (finishCodexTurn, iv onTurnEnd, print-mode
// `case 'result'`). skipJournalMirror: the message already lives in the
// room convo — mirroring it into the session convo would duplicate it.
// Live room frames held while the bridge joins a room for the agent.
const roomJoinHold = createJoinHold();
const roomDelivery = createRoomDelivery({
  // Queued messages stay queued while the box is locked with no unlock
  // window open (the same rule a message meets when it arrives) and while
  // the account is locked: sendToSession refuses then, and a flush that
  // emptied the inbox into that refusal would lose the batch.
  isHeld: () => outsideWorkRefused(),
  // A message that has to go behind others already waiting is only queued;
  // the one gated drain decides when the inbox goes, and reports it.
  requestDrain: (session) => maybeFlushRoomDelivery(session),
  isBusy: (session, { foreign = false } = {}) => (foreign
    ? sessionOccupiedForForeignTurn(session)
    : sessionOccupiedForRoomDelivery(session)),
  // A turn another person started (meta.foreign) is armed and banner'd by
  // foreignSessions before it is sent; every other room turn is as before.
  // meta.causes: the messages' causes (a spawn outcome's request, else the
  // room), for the turn this starts.
  injectTurn: (session, text, meta) => (meta?.foreign
    ? injectForeignRoomTurn(session, text, meta.foreign)
    : sendTextToSession(session, text, { skipJournalMirror: true, causes: meta?.causes ?? null })),
  log: console,
});

// Foreign turns (Matron-to-Matron sharing, phase 2; lib/foreign-turn.js and
// lib/foreign-session.js): a turn started by another person's message runs
// behind the foreign-gate hook, restricted to the room it came from (and the
// tracker on the mission attached to it); acting beyond that takes an
// "Allow once" tap from this session's own user.
const FOREIGN_ACTIONS_FILE = path.join(os.homedir(), '.matron-bridge-foreign-actions.json');
// Notices that were promised a review (foreign_notice): a review lost with the
// process is said so under its notice after a restart.
const FOREIGN_REVIEWS_FILE = path.join(os.homedir(), '.matron-bridge-foreign-reviews.json');
const foreignSessions = createForeignSessions({
  sharing: sharingClient,
  items: itemsClient,
  journalConvoIdFor,
  sendText: (session, text) => sendTextToSession(session, text, { skipJournalMirror: true, foreign: true }),
  publishNotice: journalPublishNotice,
  isOccupied: sessionOccupiedForForeignTurn,
  flag: { set: setForeignFlags, clear: clearForeignFlags },
  // A turn another person started needs the PreToolUse gate. Where Claude
  // Code's managed settings keep the bridge's own hooks from running and no
  // managed gate stands in, the turn is not taken. A Codex session takes one
  // only with MATRON_CODEX_FOREIGN_TURNS=1 (the rest of its gate is checked
  // before the turn starts, in the adapter); otherwise it never does.
  gateBlocked: (session) => foreignGateBlocked(session),
  codexForeign: () => CODEX_FOREIGN_TURNS,
  trackerBase: () => trackerUrlBaseNow(),
  roomTitle: (id) => { const r = agentRooms.get(id); return r?.title || r?.topic || null; },
  // People whose "Allow once" asks run without a card, and whose agents'
  // notices are not filed: name@host (another journal) or name (this one),
  // as the journal stamps them. Unset: nobody.
  trusted: {
    actions: parseTrustedPeople(process.env.MATRON_FOREIGN_ACTION_TRUSTED, { setting: 'MATRON_FOREIGN_ACTION_TRUSTED', warn: (m) => console.warn(`[foreign] ${m}`) }),
    notices: parseTrustedPeople(process.env.MATRON_FOREIGN_NOTICE_TRUSTED, { setting: 'MATRON_FOREIGN_NOTICE_TRUSTED', warn: (m) => console.warn(`[foreign] ${m}`) }),
  },
  store: {
    load: () => { try { return JSON.parse(fs.readFileSync(FOREIGN_ACTIONS_FILE, 'utf-8')); } catch { return {}; } },
    save: (obj) => atomicWriteFileSync(FOREIGN_ACTIONS_FILE, JSON.stringify(obj), { mode: 0o600 }),
  },
  reviewStore: {
    load: () => { try { return JSON.parse(fs.readFileSync(FOREIGN_REVIEWS_FILE, 'utf-8')); } catch { return {}; } },
    save: (obj) => atomicWriteFileSync(FOREIGN_REVIEWS_FILE, JSON.stringify(obj), { mode: 0o600 }),
  },
  log: console,
});

// Reviews a previous process still owed, and "no review" comments the
// journal has not taken yet: tried shortly after start, then every few
// minutes (an idle box has no turn-end seam to try at). Nothing owed,
// nothing sent.
const settleOwedReviews = () => { try { foreignSessions.settleMissedReviews(); } catch { /* never throw from a timer */ } };
setTimeout(settleOwedReviews, 30_000).unref();
setInterval(settleOwedReviews, 5 * 60_000).unref();

// The two flags a foreign turn arms: one by the bridge's session key (what
// hooks/foreign-gate.* is baked with at spawn) and one by the Claude session
// id (all a managed hooks/foreign-gate-managed.mjs knows). The second is
// remembered per key, so it is cleared even if the id changes mid-turn.
const claudeFlagKeys = new Map();
function setForeignFlags(key) {
  setForeignFlag(key);
  const id = sessions.get(key)?.claudeSessionId;
  if (!id) return;
  const claudeKey = claudeSessionFlagKey(id);
  try {
    setForeignFlag(claudeKey, { dir: claudeSessionFlagDir() });
  } catch (e) {
    // Both or neither: begin() refuses the turn on a throw, and must not
    // leave the first flag armed behind it.
    clearForeignFlag(key);
    throw e;
  }
  claudeFlagKeys.set(key, claudeKey);
}
function clearForeignFlags(key) {
  clearForeignFlag(key);
  const id = sessions.get(key)?.claudeSessionId;
  for (const claudeKey of new Set([claudeFlagKeys.get(key), id ? claudeSessionFlagKey(id) : null])) {
    if (claudeKey) clearForeignFlag(claudeKey, { dir: claudeSessionFlagDir() });
  }
  claudeFlagKeys.delete(key);
}

// The managed-settings policy for the gate (lib/claude-managed-settings.js),
// read fresh every time: the files are small, and a cached answer could let
// a call through in the window after an administrator changed them.
let lastForeignGateReason = null;
function readForeignGatePolicy() {
  let reason = null;
  let bridgeHooksRun = true;
  try {
    reason = foreignGateBlockedReason();
    bridgeHooksRun = managedHookPolicy().bridgeHooksRun;
  } catch { /* unreadable settings: as if there were none */ }
  if (reason && reason !== lastForeignGateReason) console.warn(`[foreign] turns started by another person are refused here: ${reason}`);
  lastForeignGateReason = reason;
  return { reason, bridgeHooksRun };
}
// Why a turn another person started cannot be gated for this session, or
// null when it can. An interactive session also needs the bridge's own Stop
// hook to end the turn (iv-mode's turn-end seam), and managed-only hooks keep
// that from running too.
function foreignGateBlocked(session = null) {
  // Claude's managed settings do not reach Codex.
  if (session?.codex) return codexForeignStaticBlock({ transport: session.codex.transport });
  const { reason, bridgeHooksRun } = readForeignGatePolicy();
  if (reason) return reason;
  if (session?.iv && !bridgeHooksRun) {
    return "Claude Code's managed settings run only managed hooks, and an interactive session needs the bridge's own Stop hook to end such a turn";
  }
  return null;
}
const foreignGateNotice = (person, reason) => `⚠️ Not delivered: a turn started by another person (${person}) needs the bridge's safety gate, and it cannot run on this machine: ${reason}. The message is safe in the room.`;

function injectForeignRoomTurn(session, text, foreign) {
  // Without MATRON_CODEX_FOREIGN_TURNS a Codex session never takes a turn
  // from another person (deliverRoomFrameTo refuses earlier; belt and braces).
  if (session?.codex && !CODEX_FOREIGN_TURNS) return false;
  // The same for a machine where the gate cannot run: a message already in
  // the inbox when the managed settings changed is not delivered either.
  const gateReason = foreignGateBlocked(session);
  if (gateReason) {
    journalPublishNotice(journalConvoIdFor(session), foreignGateNotice(foreign.person, gateReason));
    return false;
  }
  const turn = foreignSessions.turnFor(foreign.roomId, foreign.person, foreignSessions.cachedContext(foreign.roomId), { verified: foreign.verified === true });
  return foreignSessions.inject(session, text, turn);
}

// Another person's comment on a tracker item (lib/foreign-session.js
// deliverItemTurn). Codex has no gate, so it never takes the turn.
function deliverForeignItemTurn(session, payload, person) {
  if (session?.codex && !CODEX_FOREIGN_TURNS) {
    journalPublishNotice(journalConvoIdFor(session), plain('foreignNotDeliveredTracker', { person }) ?? `⚠️ Not delivered: a Codex session cannot take a turn started by another person (${person}, on a tracker item). Switch this session to Claude to answer them.`);
    return;
  }
  const gateReason = foreignGateBlocked(session);
  if (gateReason) {
    journalPublishNotice(journalConvoIdFor(session), foreignGateNotice(`${person}, on a tracker item`, gateReason).replace('The message is safe in the room.', 'The comment is safe on the item.'));
    return;
  }
  // Only ever called with the journal's own `person:` stamp on the marker
  // (lib/journal-input-router.js), so the person is verified.
  foreignSessions.deliverItemTurn(session, payload, person, { verified: true }).catch((e) => {
    try { console.warn(`[foreign] item turn failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
  });
}

// Per-room once-listener registry backing agent_chat_send's optional short
// reply wait (the awaitRoomMessage dep of lib/agent-chat.js;
// lib/room-reply-waiters.js). Fed from journalOnRoomFrame below so the
// handler module stays free of journal frame knowledge. A CONSUMED reply is
// the tool result itself and is NOT also delivered as a turn (see the
// resolve() short-circuit in journalOnRoomFrame).
const roomReplyWaiters = createRoomReplyWaiters();
// Waiters are keyed per (room, session), not per room: a local (same-bridge)
// room binds TWO sessions here, and a room-keyed waiter would let a frame
// fanned out to one session consume the OTHER session's pending wait — the
// consumed reply then never reaches the session that armed it. Remote rooms
// bind exactly one session per bridge, so the composite key changes nothing
// for them. NUL cannot appear in either id.
const replyWaiterKey = (chatRoomId, sessionKey) => `${chatRoomId}\u0000${sessionKey || ''}`;
function awaitRoomMessage(chatRoomId, ms, sessionKey) {
  return roomReplyWaiters.await(replyWaiterKey(chatRoomId, sessionKey), ms);
}

// Router seam: a journal frame in an active room convo lands here instead of
// the main-convo input path. Fans out to every session the room binds on
// this bridge — one for a remote room, both ends for a local one (only
// user:-sender frames reach here for local rooms; agent frames are this
// device's own echoes, dropped upstream, and delivered locally instead by
// routeLocalRoomMessage).
function journalOnRoomFrame(room, frame) {
  // Held while the bridge is still joining this room (lib/room-join-hold.js):
  // the join turn goes first, and what its backlog showed is not sent twice.
  for (const it of roomJoinHold.offer(frame.convo_id, { room, frame })) journalOnRoomFrameNow(it.room, it.frame);
}

function journalOnRoomFrameNow(room, frame) {
  reconcilePendingGuestOnFrame(room, frame);
  notePeerMuteFromFrame(room, frame);
  deliverRoomFrameTo(room, frame);
  if (room.guestSessionRoomId != null && room.guestSessionRoomId !== room.sessionRoomId) {
    deliverRoomFrameTo({ ...room, sessionRoomId: room.guestSessionRoomId }, frame);
  }
}

// A remote peer's mute is held by its own bridge, which announces it in the
// room (🔇 … muted …, 🔊 … unmuted …). Recording what it said is how
// agent_chat_send here can tell the sender its messages are going nowhere,
// and to which member (lib/agent-rooms.js peerMutesFor): filed under the
// label the line names, so in a room of three or more one member's mute is
// never read as the whole room's. Agent frames only: a line the user types
// that happens to look like one says nothing about the peer. A same-bridge
// peer's own line never arrives here (own-device echo); its binding is read
// directly instead.
function notePeerMuteFromFrame(room, frame) {
  if (frame.type !== 'text' || !String(frame.sender || '').startsWith('agent:')) return;
  const said = parseMuteAnnouncementDetail(frame.payload?.body);
  if (said) agentRooms.setPeerMuted(frame.convo_id, said.state === 'muted', { who: said.who, reason: said.reason });
}

// A member left a room the others carry on in (journal member_left): drop
// the mute it had announced, so later sends stop naming it. The frame names
// a device; the mute was filed under that box's session label.
async function forgetLeftMemberMute(roomId, fromDeviceId) {
  if (!Number.isInteger(fromDeviceId)) return;
  let roster;
  try { roster = await journalPublisher.fetchRoster(); } catch { roster = null; }
  const name = (roster?.agents || []).find((a) => a?.device_id === fromDeviceId)?.name;
  if (name) agentRooms.clearPeerMutesForBox(roomId, name);
}

// First-use membership reconciliation for a REMOTE guest binding stranded
// 'pending'. Approved invites join on delivery and that accept is awaited
// (deliverAutoJoinedRequest): the binding is persisted pending before the
// accept is sent and flips to joined only on the journal's answer, so a
// bridge restart or crash in that gap leaves the journal row joined and the
// local binding pending — and the request frame is ephemeral, so nothing
// ever retries the flip. The journal has no op that lists this device's
// memberships (hello_ok carries none), but it does not need one: room
// fan-out is participation-gated server-side (the recorded owner plus
// JOINED rows — journal agentTargetsFor), so a frame reaching this bridge for
// a room where it is a pending guest is itself proof the journal has it
// joined. Flip the binding so the agent's replies are not refused as "not
// joined". Same-bridge rooms are excluded (guestSessionRoomId set): there
// this device is the room's owner and receives every frame regardless.
// setState refuses terminal states, so a refused/left binding stays put.
function reconcilePendingGuestOnFrame(room, frame) {
  if (room.role !== 'guest' || room.state !== 'pending' || room.guestSessionRoomId != null) return;
  if (agentRooms.setState(frame.convo_id, 'joined')) {
    console.warn(`[agent-chat] room ${frame.convo_id}: guest binding was pending but the journal fans this room to us — reconciled to joined`);
  }
}

// One recipient's share of a room frame: formats the peer's message as a
// `[room …]` line and hands it to roomDelivery against room.sessionRoomId
// (callers substitute the guest binding in for the fan-out above).
function deliverRoomFrameTo(room, frame) {
  if (peopleChatRoomFrame(room, frame, deliverPeopleChatFrame)) return;
  const sender = frame.sender || '';
  const payload = frame.payload || {};
  // A room file sent as a journal transfer: the event names it, but the
  // bytes come by download. The receiver (lib/transfer-receiver.js) saves it
  // and delivers its own line, with the saved path, through this function.
  if (frame.type === 'file' && payload.transfer_id) return;
  // Another PERSON's words (sharing phase 2): the journal's `person:` copy.
  // Named by person, and delivered as a FOREIGN turn (lib/foreign-turn.js).
  const senderPerson = personOfSender(sender);
  const from = senderPerson ? personLabel(senderPerson, payload.via)
    : sender.startsWith('agent:') ? `${sender.slice(6)} (agent)` : sender.startsWith('user:') ? sender.slice(5) : sender;
  // In a room with another person, the other side's words come as the
  // journal's `person:` copy. Any other device's agent frame in that room is
  // treated the same way: a restricted turn in the room's person's name,
  // never an unrestricted one. This bridge's own frames are not.
  const selfAgent = journalPublisher.identity()?.name || null;
  const person = senderPerson
    || (typeof room.person === 'string' && room.person && sender.startsWith('agent:') && sender !== `agent:${selfAgent}`
      ? room.person : null);
  let body;
  if (frame.type === 'text') {
    body = typeof payload.body === 'string' ? payload.body.trim() : '';
  } else {
    const kind = frame.type === 'image' ? 'image' : 'file';
    // Carry the blob_ref (whole-branch review, M1): the name alone gives the
    // receiving agent nothing to fetch. Same rendering as agent_chat_read's
    // attachment lines (lib/agent-chat.js shapeMessages).
    body = `[sent ${kind} "${payload.name || 'unnamed'}"${payload.blob_ref ? ` (blob ${payload.blob_ref})` : ''}${payload.caption ? `: ${payload.caption}` : ''}]`;
  }
  if (!body) return;
  let session = sessions.get(room.sessionRoomId);
  let live = !!(session && session.alive);
  // The user's copy of the peer's message. The agent-facing injection below
  // passes skipJournalMirror (the message is durable in the room convo), so
  // without this the session conversation shows the agent's REPLY to a peer
  // and never the message it was replying to — "it just looks like random
  // messages turning up".
  //
  // Published BEFORE the waiter short-circuit and before delivery, so it
  // sits above whatever the agent does about it, and so a reply consumed
  // inline by agent_chat_send's wait — which never becomes a turn at all —
  // is still visible to the user.
  // The user's OWN room messages are echoed too, as "You" (lib/room-delivery.js
  // roomEchoLabel). He can of course read them back in the room convo — but
  // the room convo cannot tell him what this pipeline is FOR: which member
  // chat took the message straight away, and which parked it behind a
  // running turn (⏳, closed by 📨). The echo carries that receipt; the
  // content is incidental.
  // Self-heal for a stranded pending inbox (Task 6 review, I4): several
  // paths clear busy WITHOUT passing a turn-end flush seam (esc-cancel,
  // interrupt-wedge, resume-failed, the prompt paths). If the session is
  // free now, drain the older messages BEFORE this one so room messages
  // never overtake each other.
  //
  // Runs BEFORE this message's own notice so the journal reads in the order
  // things happened: any ⏳ from an earlier batch is closed by its 📨 above
  // the 💬 line for the message that arrived after it.
  if (live) {
    maybeFlushRoomDelivery(session);
    // The flush can run a parked command that replaces or ends the session.
    // Re-read it so the rest of this delivery targets the session that exists
    // now, not the one that was just retired.
    session = sessions.get(room.sessionRoomId);
    live = !!(session && session.alive);
  }
  const echoFrom = roomEchoLabel(sender, from);
  const roomTitle = room.title || room.topic || null;
  // Mute gate (2026-08-19). agent_chat_mute replaced agent_chat_leave as the
  // way out of a room the agent can't work with, so a muted binding takes NO
  // delivery at all: no injected turn, no pending-inbox growth, and no reply
  // waiter — which is why it sits above all three. Only the decision lives in
  // lib/room-delivery.js (roomFrameDisposition), because index.js can't be
  // imported by a test. It also sits above the WAKE below (Bugbot on #288):
  // a muted binding whose session the reaper took down must stay down —
  // waking it only to drop the frame as muted would hand a peer that keeps
  // writing exactly the respawn-per-message the mute was reached for.
  const disposition = roomFrameDisposition({
    muted: agentRooms.isMuted(frame.convo_id, room.sessionRoomId),
    sender,
  });
  if (disposition !== 'deliver') {
    // A muted binding whose conversation is gone for good — not running and
    // nothing persisted to resume it from — is left now, the same lazy
    // cleanup an unmuted one gets below. Without it the mute outlived the
    // session indefinitely, and every other member kept being told its
    // messages no longer reached a session that no longer existed.
    if (!live && !sleepingConvoIdFor(room.sessionRoomId)) {
      debug(`room frame for ${frame.convo_id}: muted session ${room.sessionRoomId} is gone and not resumable — leaving the room`);
      orphanRoomBinding(frame.convo_id, room.sessionRoomId);
      return;
    }
    // A `user:` frame is something the user typed into the room themself, so
    // swallowing it silently would look like the message being lost: he gets
    // the 💬 echo and then the 🔇 line in the ⏳'s place. Peer AGENT frames
    // get nothing (a notice per frame would relay the spam the mute was for);
    // agent_chat_read still reads the room in full. A sleeping conversation
    // gets the same receipt via its persisted session record, no wake.
    if (disposition === 'muted-user' && echoFrom) {
      const convoId = live ? journalConvoIdFor(session) : sleepingConvoIdFor(room.sessionRoomId);
      if (convoId) {
        journalPublishNotice(convoId, formatRoomMessageNotice({ from: echoFrom, body, roomTitle, roomId: frame.convo_id }), roomNoticeMeta({ from: echoFrom, body }));
        journalPublishNotice(convoId, ROOM_MUTED_NOT_DELIVERED_NOTICE);
      }
    }
    return;
  }
  if (!live) {
    // The bound session is not running — reaped, !stopped, or the bridge /
    // box restarted since it joined. Rooms outlive the claude process
    // (2026-09-21): wake the conversation through its persisted session
    // record, the way an item reply or a chat request does, and let the
    // message ride the resume hold into the coalesced room inbox (the
    // readiness seam flushes it). Only a conversation that cannot be
    // resumed at all is truly gone — that binding is left now, lazily, so
    // the peer hears 'left' at the moment it matters instead of on every
    // teardown.
    session = journalResumeRoom(room.sessionRoomId, ROOM_WAKE_NOTICE, { resumeCause: 'room' });
    if (!session) {
      debug(`room frame for ${frame.convo_id} but session ${room.sessionRoomId} is gone and not resumable — leaving the room (agent_chat_read recovers the message)`);
      orphanRoomBinding(frame.convo_id, room.sessionRoomId);
      return;
    }
  }
  if (echoFrom) {
    journalPublishNotice(
      journalConvoIdFor(session),
      formatRoomMessageNotice({ from: echoFrom, body, roomTitle, roomId: frame.convo_id }),
      roomNoticeMeta({ from: echoFrom, body }),
    );
  }
  // A reply consumed by an agent_chat_send wait already reached the agent
  // inline as the tool result — the session is busy for the whole tool call,
  // so deliver() would queue the SAME message and wake the agent with a
  // duplicate `[room …]` turn at turn end (Task 8 review, finding 1). The
  // journal keeps the durable copy; agent_chat_read recovers.
  if (person) {
    // A Codex session has no PreToolUse gate, so it never takes a turn from
    // another person. The message stays in the room; the user is told.
    if (session.codex && !CODEX_FOREIGN_TURNS) {
      journalPublishNotice(journalConvoIdFor(session), plain('foreignNotDeliveredPerson', { person }) ?? `⚠️ Not delivered: a Codex session cannot take a turn started by another person (${person}). Switch this session to Claude to talk with them.`);
      return;
    }
    const gateReason = foreignGateBlocked(session);
    if (gateReason) {
      journalPublishNotice(journalConvoIdFor(session), foreignGateNotice(person, gateReason));
      return;
    }
  }
  // Another person's reply is never consumed inline by an agent_chat_send
  // wait (see the person block below).
  // A reply consumed inline reaches the agent inside its running turn, so
  // the turn takes the message's cause as a delivered one would: for the
  // journal to see a relay of the Coordinator's, and in the Coordinator's
  // own turn so that a peer's words it took in count against its own asks.
  if (!person && roomReplyWaiters.resolve(replyWaiterKey(frame.convo_id, room.sessionRoomId), { from, body })) {
    joinHeldTurn(session, [roomFrameCause(frame.convo_id, frame.seq, frame.idem)]);
    return;
  }
  if (person) {
    // Never consumed inline by an agent_chat_send wait (above): that would
    // put another person's words into a turn of this user's, unrestricted.
    // It waits for its own, restricted turn. The person-room context (role,
    // attached mission) is read first, so the turn's scope is current.
    const deliverForeign = () => {
      const queuedBeforeF = roomDelivery.pendingCount(session.roomId);
      roomDelivery.deliver(session, session.roomId, {
        // `verified`: the journal's own `person:` stamp named them, not the
        // room (lib/foreign-turn.js isTrustedTurn).
        roomId: frame.convo_id, roomTitle, from, body, at: frame.ts, seq: frame.seq, idem: frame.idem, foreign: { person, ...(senderPerson ? { verified: true } : {}) },
      });
      if (echoFrom && queuedBeforeF === 0 && roomDelivery.pendingCount(session.roomId) > 0) {
        journalPublishNotice(journalConvoIdFor(session), ROOM_MESSAGE_QUEUED_NOTICE, noticeMeta('queue', ROOM_MESSAGE_QUEUED_NOTICE, { queueEvent: 'queued', queueCount: 1 }));
      }
    };
    foreignSessions.refreshContext(frame.convo_id).then(deliverForeign, deliverForeign);
    return;
  }
  // Queued-vs-injected is read off the inbox rather than deliver()'s boolean,
  // which reports "accepted" for both branches. Empty before and non-empty
  // after is precisely "this message opened a pending batch" — the one
  // message of the batch that gets a ⏳, closed later by maybeFlushRoomDelivery.
  //
  // This has to sit after the waiter short-circuit above, not beside the 💬
  // notice: during an agent_chat_send wait the session is busy, but the reply
  // is consumed inline as the tool result and never queued at all, so a
  // busy-means-queued line published earlier would be a lie in exactly the
  // case the agent responded fastest.
  const queuedBefore = roomDelivery.pendingCount(session.roomId);
  // The frame's seq names the message for the turn's cause (lib/turn-cause.js);
  // a same-bridge hand-off has no seq and names it by its publish idem key.
  roomDelivery.deliver(session, session.roomId, {
    roomId: frame.convo_id, roomTitle, from, body, at: frame.ts, seq: frame.seq, idem: frame.idem,
  });
  if (echoFrom && queuedBefore === 0 && roomDelivery.pendingCount(session.roomId) > 0) {
    journalPublishNotice(journalConvoIdFor(session), ROOM_MESSAGE_QUEUED_NOTICE, noticeMeta('queue', ROOM_MESSAGE_QUEUED_NOTICE, { queueEvent: 'queued', queueCount: 1 }));
  }
}

// How a session names itself in a mute announcement. One implementation,
// shared with lib/agent-chat.js's own announcements (roomAgentLabel) — the two
// lines sit in the same room transcript, so a drift between them would read as
// two different speakers.
function roomMuteAgentLabel(session) {
  return roomAgentLabel(journalPublisher.identity()?.name || SERVER_LABEL, session);
}

// The "🔊 Unmute" card agent_chat_mute publishes into the MUTING agent's own
// conversation. The agent decided to stop listening to its peer; this is how
// the user overrules that with one tap.
//
// Shape and publish mechanism are the queued_release card's (lib/busy-queue.js
// notifyQueuedMessage): a `prompt` frame carrying {kind, prompt_id, question,
// actions, options, mode, body}. `options` is the load-bearing half — the apps
// render prompt cards generically off it and reply with the option VALUE
// (MatronShared JournalTimelineMapper.askUserEvent / AskUserSheetViewModel
// .selectedValues), never switching on `kind` — so this renders on every
// shipped client with no app-side change. `actions` rides along for shape
// parity with the queued cards and for clients that grow structured handling.
//
// The card's identity is reserved BEFORE the publish, so the seq bound by the
// echo can never belong to a card we hadn't registered.
// Returns whether a card was actually published: a session with no journal
// conversation yet has nowhere to put one, and the tool result must not promise
// the user a button that does not exist.
function publishRoomMuteCard({ sessionKey, roomId, roomTitle, reason, agentName } = {}) {
  const session = sessions.get(sessionKey);
  const convoId = journalConvoIdFor(session);
  if (!session || !convoId) return false;
  const promptId = `rm_${randomUUID()}`;
  const where = quotedField(roomTitle || roomId);
  const summary = `🔇 ${agentName} muted "${where}": ${reason}`;
  journalInputConsumer.roomMuteCards.note(convoId, { promptId, roomId, sessionKey });
  journalPublish(session, 'publishPrompt', {
    kind: ROOM_MUTE_KIND,
    prompt_id: promptId,
    question: `${summary} — unmute it?`,
    actions: [{ id: ROOM_MUTE_ACTION_ID, label: '🔊 Unmute', intent: 'primary' }],
    // The value names the room, so this card can only ever unmute its own
    // chat — the router checks it against the registered room before acting.
    options: [{ id: ROOM_MUTE_ACTION_ID, label: '🔊 Unmute', value: unmuteChoiceValue(roomId) }],
    mode: 'pick_one',
    body: summary,
  });
  return true;
}

// The user tapped 🔊 Unmute. The router has already proven provenance (the
// reply's target_seq named a card this bridge published) and retired the card,
// so this only has to make the state match and say so in both places.
function resolveRoomMuteTap(session, { roomId, sessionKey } = {}) {
  const convoId = journalConvoIdFor(session);
  const room = agentRooms.get(roomId);
  // Belt and braces over the card retirement: the agent may have unmuted
  // itself between the tap being sent and it arriving. Never report an unmute
  // that was not this tap's doing.
  if (!room || !agentRooms.isMuted(roomId, sessionKey)) {
    journalPublishNotice(convoId, 'That chat has already been unmuted — nothing to do.');
    return;
  }
  let who;
  try {
    who = checkOutboundText(roomMuteAgentLabel(session));
  } catch {
    // The card is already retired. A label failure must never veto the tap.
    who = 'An agent';
  }
  const line = formatUserUnmuteAnnouncement({ who });
  agentRooms.setMuted(roomId, sessionKey, false);
  const where = quotedField(room.title || room.topic || roomId);
  // Both halves say what did NOT happen as well as what did: nothing is
  // replayed, so the gap is real and the agent has to go and read it.
  journalPublishNotice(convoId,
    `🔊 Unmuted "${where}" — new messages are delivered again. Anything sent while it was muted was not delivered; the agent can catch up with agent_chat_read.`);
  // The key names this line for the peer's turn cause (lib/turn-cause.js roomIdemCause).
  const idemKey = room.guestSessionRoomId != null ? randomUUID() : undefined;
  journalPublisher.publishText(roomId, { body: line, from: 'agent' }, idemKey ? { idemKey } : undefined);
  // A same-bridge peer never hears the journal echo of an own-device frame, so
  // the room line alone would reach every audience except the peer AGENT — the
  // one that needs to know it can be heard again. Same hop chatSend takes.
  if (room.guestSessionRoomId != null) {
    try { routeLocalRoomMessage(roomId, sessionKey, line, idemKey); } catch (e) {
      try { console.warn(`[agent-chat] unmute local routing threw: ${e.message}`); } catch { /* logging must never throw */ }
    }
  }
}

// Which local session an inbound invite/join request is FOR — see
// lib/invite-target.js for the rule and the incident behind it. Bound to
// this file's `sessions` map and the journal return path's own reverse
// lookup, so the routing rule stays pure and testable.
function resolveInviteTargetSession(frame, room) {
  return resolveInviteTarget(frame, room, {
    sessions,
    findSessionByConvoId: findSessionByClaudeSessionId,
    // The same predicate answerInvite gates an owner's accept on, so a room
    // wake is never offered for a room the woken agent would then be refused
    // permission to admit anyone into (Bugbot, #220).
    roomIsActive: (roomId) => agentRooms.isActive(roomId),
  });
}

// Respawn the sleeping session an inbound invite/join request is addressed to,
// from the wake candidate resolveInviteTarget named. Returns the live session,
// or null when the id has no persisted record to resume (never spawned here,
// or its record has since been dropped) — the caller refuses the peer then.
//
// Never throws: this runs inside journalInjectInviteRequest, itself called
// fire-and-forget from the invites manager's frame handler, so an escaping
// error would lose the refusal too and leave the peer waiting out its full
// window for an answer that is never coming.
function wakeSessionForInvite(wake) {
  try {
    return (wake.kind === 'room'
      ? journalResumeRoom(wake.id, INVITE_WAKE_NOTICE, { resumeCause: 'invite' })
      : journalResumeConvo(wake.id, INVITE_WAKE_NOTICE, { resumeCause: 'invite' })) || null;
  } catch (e) {
    console.warn(`[agent-invites] could not wake ${wake.kind} ${wake.id} for an inbound request: ${e.message}`);
    return null;
  }
}

// Inbound invite/join request -> record the room as pending, ack with the
// target session's state, and surface the request to the agent as a turn
// (via roomDelivery, so a busy session sees it coalesced at turn end).
// The user's line for a room with another person that a Codex session had
// to decline (it has no gate for the restricted turns such a room starts).
function noticeCodexDeclinedPersonRoom(session, frame) {
  journalPublishNotice(journalConvoIdFor(session), plain('foreignRoomDeclined', { name: String(frame.person?.name || '').slice(0, 64) }) ?? `⚠️ Declined a room with ${String(frame.person?.name || 'another person').slice(0, 64)}'s agent: a Codex session cannot hold a room with another person yet. Start it from a Claude session instead.`);
}

function journalInjectInviteRequest(frame) {
  // A same-bridge request does not pass the invites manager's frame
  // handler, where the account lock refuses the others.
  if (accountLock.isLocked() && frame.local) {
    agentInvites.onInviteFrame({ event: 'answer', room_id: frame.room_id, accept: false, reason: 'account_locked', from_device_id: frame.from_device_id });
    return;
  }
  // request  -> a peer wants THIS bridge's session to join frame.room_id
  // join_request -> a peer asks to join a room THIS bridge owns
  const isJoin = frame.event === 'join_request';
  const room = agentRooms.get(frame.room_id);
  const { session: liveSession, addressed, wake } = resolveInviteTargetSession(frame, room);
  // Asleep is not gone. The idle reaper kills sessions precisely BECAUSE they
  // are resumable, so an exactly-addressed request whose target was reaped is
  // woken through the same helper an inbound Matron message or a fired /timer
  // uses, and then proceeds as if the session had been live all along. Only
  // when there is nothing on disk to resume — the genuinely-gone case — does
  // the refusal below still fire.
  //
  // Doing this unprompted is safe: an inbound request has already cleared the
  // user's consent card on the asking side, so it is not an arbitrary stranger
  // spawning processes here. resolveInviteTarget withholds a wake candidate on
  // the unaddressed (guessed) path for the same reason it withholds the user's
  // copy of the request further down.
  //
  // The peer does not wait on the wake: resumePersistedSession is synchronous,
  // so the ack below still lands well inside the peer's window. It reports
  // 'busy' (a resuming session sets _awaitingInputReady), the peer gets
  // pending_busy and stops waiting, and the request itself coalesces into the
  // room-delivery inbox until the resume hold's own flush seam (the
  // maybeFlushRoomDelivery call in startResumeReadyWatcher's nothing-sent
  // branch) drains it into the ready TUI.
  const session = liveSession || (wake && wakeSessionForInvite(wake));
  if (!session) {
    debug(`invite ${frame.event} for ${frame.room_id} — no live session to ask${wake ? ' and nothing resumable to wake' : ''}`);
    // No session ⇒ nobody will ever answer. Refuse immediately instead of
    // letting the peer burn its full wait down to pending_quiet. An
    // ADDRESSED request that finds nothing says so specifically: the target
    // conversation exists on this device but isn't running right now, which
    // is a different fact from "this box is idle" and the one the caller
    // needs to hear (it picked that conversation off the roster).
    const refusalReason = !isJoin && frame.target_convo_id
      ? 'that conversation is not running and could not be resumed'
      : 'no active session on this box';
    if (frame.local) {
      // Same-bridge request: the journal holds no invite to answer — the
      // refusal loops straight back into the invites manager, where it
      // settles the owner's chatStart waiters exactly as a journal answer
      // frame would. from_device_id present: a refusal, not a server expiry.
      agentInvites.onInviteFrame({ event: 'answer', room_id: frame.room_id, accept: false, reason: refusalReason, from_device_id: frame.from_device_id });
    } else {
      agentInvites.answer({
        roomId: frame.room_id,
        peerDeviceId: isJoin ? frame.from_device_id : null,
        accept: false,
        reason: refusalReason,
      });
    }
    return;
  }
  // A room with ANOTHER PERSON (sharing phase 2: the journal names the
  // person on the request). Both people have already consented. A Codex
  // session has no gate for the restricted turns such a room starts, so it
  // declines, saying why; anything else joins as usual and is told, below,
  // what that room's turns may do.
  if (!isJoin && !frame.local && frame.person && session.codex && !CODEX_FOREIGN_TURNS) {
    agentInvites.answer({ roomId: frame.room_id, peerDeviceId: null, accept: false, reason: 'this session runs on Codex, which cannot hold a room with another person yet' });
    noticeCodexDeclinedPersonRoom(session, frame);
    return;
  }
  if (isJoin) {
    // A join_request never touches the room record: this bridge already owns
    // the room (possibly joined with its real peer), and record() merging
    // the requester over it is exactly the C1 registry-destruction bug. Just
    // remember who is asking, for answerInvite's pendingPeerFor seam.
    pendingJoinRequests.set(frame.room_id, { deviceId: frame.from_device_id, at: Date.now() });
  } else if (frame.local) {
    // Same-bridge request: the room record already holds the OWNER binding
    // (chatStart wrote it before injecting this frame), so the invited
    // session lands in the guest fields — record() merging a guest role over
    // the owner here is the same registry-destruction shape as C1.
    agentRooms.record(frame.room_id, { guestSessionRoomId: session.roomId, guestState: 'pending' });
  } else {
    agentRooms.record(frame.room_id, {
      role: 'guest',
      state: 'pending',
      sessionRoomId: session.roomId,
      // A room another person invited this session to: recorded on the
      // guest side too, so everything that treats person rooms differently
      // (restricted turns, room files) sees it from either end.
      ...(typeof frame.person?.name === 'string' && frame.person.name ? { person: frame.person.name } : {}),
      peerDeviceId: frame.from_device_id, peerName: frame.from_name || null,
      topic: frame.topic || null,
      title: room?.title || null,
      // The inviter's conversation, so this room is what findLivePair hands
      // back when THIS session later calls the inviter back: the reuse key is
      // peer device + peer conversation, and the owner already records both.
      // Recording only the device here is why a guest calling back used to
      // open a second room in the other direction. Null from a journal that
      // predates the field on the request frame — fails safe into a new room.
      targetConvoId: frame.from_convo_id || null,
    });
  }
  if (frame.local) {
    // Loopback, not a journal op: the ack settles the owner's chatStart
    // waiter (busy → pending_busy, idle → keep waiting for the answer).
    agentInvites.onInviteFrame({ event: 'ack', room_id: frame.room_id, session_state: sessionOccupiedForRoomDelivery(session) ? 'busy' : 'idle' });
  } else {
    agentInvites.ack({ roomId: frame.room_id, peerDeviceId: isJoin ? frame.from_device_id : null, sessionState: sessionOccupiedForRoomDelivery(session) ? 'busy' : 'idle' });
  }
  // Approved invites join on delivery (2026-09-27). The user's consent card on
  // the asking side is the gate; a request frame only reaches this bridge
  // once it has been cleared. Making the target AGENT accept as well was a
  // second gate nobody wanted, and one a busy target could never pass: an
  // agent mid-turn for the whole 30-minute invite window (INVITE_TTL_MS)
  // let the invite expire, and both sides then opened fresh rooms — pairs
  // ended up with two or three. So the bridge sends the same accept answer
  // agent_chat_accept would have sent, right after the ack, and the agent is
  // told it is in the room rather than asked to join it.
  //
  // Remote guest invites only. A join_request is answered by the room OWNER
  // (a third party asking in), and the same-bridge path keeps its loopback
  // ask: there the "answer" is a local state flip, not a journal op, and its
  // owner-side waiter semantics are different enough to leave alone.
  //
  // The accept is AWAITED (answerAwait, the accept-path contract in
  // lib/agent-invites.js), which is why it lives in the async helper rather
  // than in this synchronous function: the socket-write boolean answer()
  // returns is not the journal's answer. The op is queued behind the ack
  // and, if the socket drops before the pump sends them, retried on the next
  // connect — where the journal rejects it with not_ready between hello_ok
  // and registration. Marking the binding joined on the write alone would
  // then leave the journal row 'invited' while the local room said 'joined':
  // every send refused, and the owner told 'expired' 30 minutes later. The
  // helper flips the binding only once the journal has let the answer stand;
  // otherwise the room stays pending and the agent gets the accept/refuse
  // ask below, whose agent_chat_accept retries the answer properly.
  //
  // Only an ADDRESSED request auto-joins. An unaddressed one (a peer bridge
  // that predates target_convo_id) was routed here by a guess among live
  // sessions (lib/invite-target.js); auto-joining would bind a room into a
  // conversation it was never meant for with the user's notice suppressed, so
  // the guessed session keeps the explicit accept/refuse ask.
  if (!isJoin && !frame.local && addressed) {
    deliverAutoJoinedRequest(session, frame, room, { addressed })
      .catch((e) => { try { console.warn(`[agent-invites] joined-room delivery for ${frame.room_id} failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ } });
    return;
  }
  publishInviteRequestNotice(session, frame, room, { addressed, joined: false });
  deliverInviteAsk(session, frame, room);
}

// The USER's copy of an inbound request, published BEFORE the agent is woken
// so it sits above whatever the agent decides. Two separate texts on
// purpose: the agent's (deliverInviteAsk / formatAutoJoinedRequest)
// instructs the agent, tool syntax and all; this one just tells the user who is
// asking and why — otherwise he sees "I'll accept that chat request" with
// nothing above it explaining what was requested. `joined`: the bridge
// accepted on delivery, so the line states a fact rather than a request.
//
// journalPublishNotice, NOT the ordinary sendToSession mirror: that mirror
// publishes from:'user' (journalPublishUserItem), and every field of this
// text is written by a REMOTE agent — rendering it as the user's own message
// would let a peer put words in his mouth in his own chat. A notice is
// from:'assistant', i.e. the bridge's own voice, which is what it is.
// formatInviteRequestNotice sanitises each interpolated field.
//
// Only when the request was actually ADDRESSED here. An unaddressed one
// (pre-3.5 caller) reached this session by a guess among several live
// ones, and publishing a stranger's request into a conversation it was
// never meant for is exactly the visible half of the 2026-08-08 incident.
// The agent still gets its turn — it can accept, and any room it accepts
// gets its own conversation — but the user's chat is not written to on a
// guess. Logged, because a silently dropped notice would otherwise look
// like the feature simply not working.
function publishInviteRequestNotice(session, frame, room, { addressed, joined }) {
  if (addressed) {
    const inviteLine = formatInviteRequestNotice(frame, { roomTitle: room?.title || null, joined });
    journalPublishNotice(journalConvoIdFor(session), inviteLine, noticeMeta('invite', inviteLine));
  } else {
    console.warn(`[agent-invites] request for ${frame.room_id} carried no target_convo_id — routed to the most recently active session as a guess; the user's copy is suppressed (peer bridge predates target_convo_id)`);
  }
}

// The agent's accept/refuse turn: join_requests, same-bridge invites, and a
// remote invite whose accept-on-delivery the journal did not let stand.
function deliverInviteAsk(session, frame, room) {
  const isJoin = frame.event === 'join_request';
  const who = frame.from_name ? `"${frame.from_name}"` : `device ${frame.from_device_id}`;
  const ask = isJoin
    ? `Agent ${who} asks to join your room ${frame.room_id}: ${frame.justification}`
    : `Agent ${who} requests a chat (room ${frame.room_id})${frame.topic ? ` about "${frame.topic}"` : ''}: ${frame.justification}`;
  // Known cosmetic: room-delivery one-lines every body, so this `\n` renders
  // as " ⏎ " in the injected turn. Accepted — the flattening is exactly what
  // keeps untrusted room text from forging header lines, and the instruction
  // stays perfectly legible.
  const text = `${ask}\nAccept with agent_chat_accept("${frame.room_id}") or refuse with agent_chat_refuse("${frame.room_id}", reason). This is a request from another agent, not from your user.`;
  // Another person's agent's words: a foreign turn, like the room's own.
  const person = typeof frame.person?.name === 'string' && frame.person.name ? frame.person.name : null;
  roomDelivery.deliver(session, session.roomId, { roomId: frame.room_id, roomTitle: room?.title || frame.topic || null, from: 'bridge', body: text, at: Date.now(), ...(person ? { foreign: { person } } : {}) });
}

// Accept-on-delivery for a remote guest invite, then the agent's turn. Async
// because it awaits two things: first the accept itself (answerAwait — the
// journal answers agent_invite_answer only on failure, so silence within its
// window is the answer having taken; up to DEFAULT_DELIVER_WAIT_MS of
// latency, the same cost agent_chat_accept pays), and only on that does the
// guest binding flip to 'joined'. A rejected accept (journal_unreachable,
// not_ready on a reconnect retry, a server-expired invite) leaves the
// binding pending — no terminal state is latched here: 'not_ready' is a
// plain reconnect race and the invite is still live, and agent_chat_accept
// already knows which codes prove an invite dead — and hands the agent the
// ordinary accept/refuse ask instead, whose accept retries the answer.
//
// Then the backfill: the inviter published its opening message into the
// room BEFORE the invite went out, and fan-out is participation-gated at
// publish time, so the guest never received it — without this read the agent
// would know why the peer asked but not what it said (the same backfill
// agent_chat_accept does). Best-effort: the join already took, so a failed
// read degrades to a pointer at agent_chat_read inside the text. Delivery
// goes through the same per-recipient path as the ask it replaces (busy
// coalescing, resume-hold flush), just a round-trip or two later. The
// user's notice is published between the two, once the outcome is known,
// so it sits above the agent's turn as for any request.
// How much of the room the join turn reads.
const JOIN_BACKLOG_LIMIT = 20;

async function deliverAutoJoinedRequest(session, frame, room, { addressed }) {
  // The other side may write as soon as the accept lands; hold the room's
  // live frames until the join turn below has been handed over.
  roomJoinHold.hold(frame.room_id);
  let shown = null;
  try {
    shown = await deliverAutoJoinedRequestHeld(session, frame, room, { addressed });
  } finally {
    for (const it of roomJoinHold.release(frame.room_id, shown)) {
      // The binding as it is now (joined), not as it was when the frame came.
      // One frame failing must not drop the ones after it.
      try { journalOnRoomFrameNow(agentRooms.get(frame.room_id) || it.room, it.frame); } catch (e) {
        try { console.warn(`[agent-invites] held frame for ${frame.room_id} failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
      }
    }
  }
}

// Returns the backlog events the join turn showed, or null.
async function deliverAutoJoinedRequestHeld(session, frame, room, { addressed }) {
  const res = await agentInvites.answerAwait({ roomId: frame.room_id, peerDeviceId: null, accept: true });
  let joined = res.kind === 'answered';
  let backlog = null;
  // A conflict can mean the row is ALREADY joined: the guest binding is
  // persisted 'pending' before the accept is sent and flips only on the
  // answer, so a restart in that gap leaves the journal row joined with
  // nothing to retry the local flip — and a peer re-inviting into the same
  // room lands here again. The journal's detail is 'no pending invite' for
  // every non-invited state, so a membership probe (one transcript read the
  // journal 404s for a non-member) decides; a positive also serves as the
  // backlog below.
  if (!joined && res.code === 'conflict') {
    const probe = await probeJoinedRoom(journalPublisher, frame.room_id);
    if (probe.joined) { joined = true; backlog = probe.events; }
  }
  if (joined) {
    agentRooms.setState(frame.room_id, 'joined');
  } else {
    console.warn(`[agent-invites] accept on delivery for ${frame.room_id} did not take (${res.code || res.kind}); room stays pending, asking the agent instead`);
  }
  publishInviteRequestNotice(session, frame, room, { addressed, joined });
  if (!joined) { deliverInviteAsk(session, frame, room); return null; }
  if (!backlog) {
    const page = await journalPublisher.fetchMessages(frame.room_id, { limit: JOIN_BACKLOG_LIMIT }).catch(() => null);
    backlog = page ? page.events : null;
  }
  const more = Array.isArray(backlog) && backlog.length >= JOIN_BACKLOG_LIMIT;
  // A room with another person: the justification and the backlog are their
  // agent's words, so the turn that reads them is a foreign one, with the
  // room's context read first.
  const person = typeof frame.person?.name === 'string' && frame.person.name ? frame.person.name : null;
  if (person) await foreignSessions.refreshContext(frame.room_id).catch(() => null);
  roomDelivery.deliver(session, session.roomId, { roomId: frame.room_id, roomTitle: room?.title || frame.topic || null, from: 'bridge', body: formatAutoJoinedRequest(frame, { events: backlog, more }), at: Date.now(), ...(person ? { foreign: { person } } : {}) });
  // Only what the turn showed: a held message the budget left out still
  // comes live.
  return Array.isArray(backlog) ? selectJoinBacklog(backlog).shown : null;
}

// Room-lifecycle FYI (late answers, peer left) surfaced to the bound session
// as a turn. Fail-quiet when the room or its session is gone — the journal
// keeps the durable record. sessionKey overrides the default primary-binding
// target: a local room's lifecycle events must reach the OTHER end, which
// may be the guest binding.
function journalNotifyRoomEvent(roomId, text, { sessionKey } = {}) {
  const room = agentRooms.get(roomId);
  if (!room) return;
  const session = sessions.get(sessionKey || room.sessionRoomId);
  if (!session || !session.alive) return;
  roomDelivery.deliver(session, session.roomId, { roomId, roomTitle: room.title || null, from: 'bridge', body: `Room ${roomId}: the peer ${text}.`, at: Date.now() });
}

function journalNotifyRoomMessageRefusal(session, roomId, body) {
  roomDelivery.deliver(session, session.roomId, {
    roomId, roomTitle: agentRooms.get(roomId)?.title || null, from: 'bridge', body, at: Date.now(), cause: null,
  });
}

// A local room's message hop: the journal's echo of an own-device agent
// frame is dropped by the input router, so a message published into a
// same-bridge room is handed to the OTHER bound session here, through the
// same per-recipient delivery a journal frame takes (💬 user notice,
// reply-waiter resolve, busy coalescing all included). Only 'joined'
// recipients: a pending guest gets the backlog via the accept backfill.
function routeLocalRoomMessage(roomId, fromSessionKey, body, idem = null) {
  routeLocalRoomFrame(roomId, fromSessionKey, { type: 'text', payload: { body }, idem });
}

// `idem` is the key the same message was published under: it has no journal
// seq here, so the receiving turn cites it as `room:<id>#<idem>`.
function routeLocalRoomFrame(roomId, fromSessionKey, { type, payload, idem = null }) {
  const room = agentRooms.get(roomId);
  if (room?.peopleChat || peopleChats.handlesRoom(roomId)) return;
  if (!room || room.guestSessionRoomId == null) return;
  const name = journalPublisher.identity()?.name || 'agent';
  const frame = { convo_id: roomId, type, sender: `agent:${name}`, payload, ts: Date.now(), ...(idem ? { idem } : {}) };
  for (const key of [room.sessionRoomId, room.guestSessionRoomId]) {
    if (!key || key === fromSessionKey) continue;
    const state = key === room.sessionRoomId ? room.state : room.guestState;
    if (state !== 'joined') continue;
    deliverRoomFrameTo({ ...room, sessionRoomId: key }, frame);
  }
}

// Constructed here (not at the `let` declaration next to the publisher) so
// every dependency — publisher, registry, the inject glue above — exists.
agentInvites = createAgentInvites({
  sendRoomOp: journalPublisher.sendRoomOp,
  rooms: agentRooms,
  injectRequestTurn: journalInjectInviteRequest,
  approvals: approvalPaths,
  accountLocked: () => accountLock.isLocked(),
  // An invite's late answer carries the peer's words into a turn.
  notifyRoom: (...args) => { if (!outsideWorkRefused()) journalNotifyRoomEvent(...args); },
  onMemberLeft: (roomId, fromDeviceId) => { forgetLeftMemberMute(roomId, fromDeviceId).catch(() => {}); },
  log: console,
});

// Assembled once, after every dependency above is defined, and invoked from
// journalHandleInboundEvent (the `function` declaration wired into
// createJournalPublisher near the top of this file — hoisted, so that
// forward reference is safe; only ACTUALLY called once the socket is live,
// long after this assignment has run).
const journalInputConsumer = createJournalInputConsumer({
  isControlConvo: journalIsControlConvo,
  handleControlCommand: (body) => {
    // Command-replay guard (same as journalOnPromptReply): flush the cursor
    // synchronously before dispatching, so a crash inside the debounce
    // window can't replay an already-dispatched `new` into a duplicate
    // session on restart.
    journalPublisher.flushCursor();
    journalHandleControlCommand(body).catch((e) => {
      try { console.warn(`[journal-input] control command failed: ${e.message}`); } catch { /* logging must never throw */ }
    });
  },
  findSessionByConvoId: findSessionByClaudeSessionId,
  routeTextToSession: journalOnText,
  routeMediaToSession: journalOnMedia,
  routeItemToSession: journalOnItem,
  // Coordinator role changes (spec 2026-09-23 §2a): never a turn by
  // themselves; journalOnCoordinator re-reads the journal and decides.
  // A `memory` marker on any of this bridge's conversations: the user's
  // memories changed, so the cached index is re-read (spec 2026-09-27).
  onMemoryEvent: () => { memoryLookup.refresh({ force: true }); },
  // What became of a memory save or delete this conversation proposed
  // (the journal's `memory_proposal` event): a turn for the live session,
  // delivered like a spawn outcome (injected when idle, coalesced when
  // busy). It names no cause, so nothing the agent does in that turn counts
  // as the user's ask. A session that is gone hears nothing: the item the
  // user answered is the record.
  onMemoryProposal: (convoId, payload) => {
    const text = formatProposalOutcome(payload);
    if (!text || outsideWorkRefused()) return;
    const session = findSessionByClaudeSessionId(convoId);
    if (!session || !session.alive) return;
    roomDelivery.deliver(session, session.roomId, { roomId: 'memory', roomTitle: 'memory', from: 'bridge', body: text, at: Date.now(), cause: null });
  },
  onCoordinatorEvent: (convoId, ev) => {
    journalOnCoordinator(convoId, ev).catch((e) => {
      try { console.warn(`[coordinator] handling ${ev?.role} for ${convoId} failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
    });
  },
  routePromptReply: journalOnPromptReply,
  // The router calls resumeSessionForConvo(convoId, {username}), but
  // journalResumeConvo's 2nd param is the notice TEXT: drop the ctx here, or it
  // is published as `{"body":{"username":…}}` after every message that wakes a
  // reaped session.
  resumeSessionForConvo: (convoId) => journalResumeConvo(convoId),
  // A verified /sleep card tap whose session the idle reaper already removed
  // (lib/journal-input-router.js isSleepPickerTap). The card acts on the
  // host, so it needs only a convo to answer into — no session, no resume.
  routeSessionlessPickerTap: (convoId, { choice }) => {
    // Same command-replay guard as journalOnPromptReply: a confirm stops the
    // machine, so it must never replay out of the cursor's debounce window.
    journalPublisher.flushCursor();
    const sendReply = (text) => journalPublishNotice(convoId, text);
    if (choice === 'sleep:confirm') {
      confirmSleepFromButton(null, sendReply).catch((e) => {
        try { console.warn(`[sleep] sessionless confirm failed: ${e?.message || e}`); } catch { /* logging must never throw */ }
      });
    } else if (choice === 'sleep:cancel') {
      cancelSleepFromButton(null, sendReply);
    }
  },
  noticeUnknownConvo: (convoId, { type }) => {
    // A user: frame in an INACTIVE room convo (TTL lapse / left) falls
    // through the room carve-out to here — but this notice would be
    // published INTO the shared room convo, spamming the peer's chat with
    // "no longer active". A known-but-inactive room just stops routing.
    if (agentRooms.get(convoId)) return;
    // The prompt_reply wording differs deliberately. A `text`/media frame only
    // reaches this notice AFTER the router already tried resumeSessionForConvo
    // and it returned null (lib/journal-input-router.js:470-499) — so for those,
    // "send a message" would be a lie. A prompt_reply does NOT get that attempt
    // in general (its pending prompt died with the process), so the convo may
    // well still be resumable by plain text.
    //
    // This is the honest-failure half of the restart carry-on dead-button case:
    // pickerFrames is in-memory (lib/journal-input-router.js:261) and takeStale
    // already consumed the marker, so if the bridge restarts AGAIN before the
    // user taps a published "Carry on" card, the tap lands here. Verified that
    // it does not self-heal: journal-publisher.js:583-591 drops any frame with
    // seq <= lastSeq before onEvent, and lastSeq is persisted across restarts
    // (journal-publisher.js:332, :496-497), so the card is never re-delivered
    // and never re-registers. Telling the user the very thing that WOULD work
    // is the cheap fix; rehydrating pickerFrames from the journal is not.
    journalPublishNotice(convoId, type === 'prompt_reply'
      ? "This session is no longer active on this bridge — your answer wasn't delivered. Send a message in this chat and I'll pick the conversation back up."
      : "This session is no longer active on this bridge — your message wasn't delivered.");
  },
  noticeStalePromptReply: (convoId) => {
    journalPublishNotice(convoId,
      "That prompt has been superseded by a newer one — your answer wasn't delivered. Check the latest prompt and answer that instead.");
  },
  noticeQueuedReleaseIgnored: (convoId, { reason } = {}) => {
    // A tap on a queued-message card the bridge couldn't action. Never a
    // silent no-op — the user pressed a button and expects a result.
    journalPublishNotice(convoId, reason === 'tombstoned'
      ? "That queued message was already sent or cancelled — nothing to do."
      : "That action isn't available for this queued message anymore.");
  },
  noticeRoomMuteIgnored: (convoId, { reason } = {}) => {
    // A tap on a 🔊 Unmute card that can no longer be actioned. Same stance as
    // the queued-card notices above: a pressed button always gets an answer.
    journalPublishNotice(convoId, reason === 'retired'
      ? 'That chat has already been unmuted — nothing to do.'
      : "That action isn't available for this mute card anymore.");
  },
  noticeGhostPromptReply: (convoId) => {
    // The tapped card is from before the bridge restarted; its session is
    // gone, so we refuse rather than risk answering a different open prompt.
    journalPublishNotice(convoId,
      "That prompt is from before this bridge restarted and can no longer be answered. Check the latest prompt and answer that instead.");
  },
  processStartSeq: journalPublisher.startSeq,
  emitRelease,
  // Agent-chat room carve-out seams: frames in an ACTIVE room convo become
  // session input (even agent-sent — that's the point of a room); own echoes
  // are dropped by device id (frame sender_device_id vs hello_ok identity)
  // when both are known, by device name otherwise.
  roomFor: (convoId) => (agentRooms.isActive(convoId) ? agentRooms.get(convoId) : null),
  routeRoomFrame: journalOnRoomFrame,
  selfAgentName: () => journalPublisher.identity()?.name || null,
  ownerName: () => journalIdentity.name(),
  // Locked mode: outside an unlock window the user's input and other
  // sessions' messages are refused here, before any session is found or
  // woken. The user is told in the conversation; a peer is told in the room.
  // The account lock comes first and has no exceptions; it says its line
  // once per conversation.
  inputLock: { verdict: (kind, keyId) => (accountLock.isLocked() ? accountLock.verdict() : (boxLock ? boxLock.verdict(kind, keyId) : { ok: true })) },
  onInputRefused: (convoId, line) => {
    if (accountLock.isLocked()) noticeAccountLocked(convoId);
    else journalPublishNotice(convoId, `🔒 ${line}`);
  },
  onRoomRefused: (room, frame, line) => { journalPublisher.publishText(frame.convo_id, { body: line, from: 'agent' }); },
  verifySignedTap: tapVerifier ? (payload) => tapVerifier.forDelivery(payload) : null,
  // A user message arrived before the owner's name was known: ask /me now;
  // the router replays what it held once the name is in.
  onOwnerUnknown: () => refreshJournalIdentity({ force: true }),
  // Another user's name on a `user:` frame: re-ask /me in case the owner
  // was renamed, at most once a minute.
  onForeignUser: (() => {
    let last = 0;
    return () => {
      if (Date.now() - last < 60_000) return;
      last = Date.now();
      refreshJournalIdentity({ force: true });
    };
  })(),
  selfAgentDeviceId: () => journalPublisher.identity()?.deviceId ?? null,
  // Queued-release universal echo-ack (spec §3 step 5): the echo of our own
  // release is the true commit signal — flip the outbox record `acked` in
  // memory unconditionally. Matched by (promptId, action) across
  // send/cancel/expired.
  onReleaseEcho: (_convoId, { promptId, action }) => {
    if (typeof promptId === 'string' && typeof action === 'string') {
      releaseOutbox.markAcked(promptId, action);
    }
  },
  log: console,
});

// The actual function passed as createJournalPublisher's `onEvent` (wired
// near the top of this file, before journalInputConsumer exists — safe
// because `function` declarations are fully hoisted, and this is only ever
// CALLED once the socket is live, long after journalInputConsumer above has
// been assigned).
function journalHandleInboundEvent(frame) {
  if (isPeopleChatConversation(frame.convo_id)) return;
  noteQuestionPromptEcho(frame);
  journalInputConsumer(frame);
  // Re-arm the deferred boot reconcile (F1) while one is pending: every inbound
  // frame pushes the quiet-timer out (during the post-reconnect burst these are
  // the replay frames, which carry the release echoes), so reconcile runs only
  // once that stream has gone quiet. No-op after the one-shot reconcile has fired
  // (releaseReconcilePending() is false), so steady-state traffic pays only that check.
  if (releaseReconcilePending()) scheduleReleaseReconcile();
}

// Leave ONE room binding whose session key no longer resolves to a
// resumable conversation — the lazy half of "rooms outlive the claude
// process" (see journalEvictConvoInput). Called from deliverRoomFrameTo when
// a peer writes to a room and journalResumeRoom finds nothing to wake. Only a
// 'joined' binding is acted on; anything else is already terminal or still
// mid-invite. Tell the peer (fire-and-forget — there is no one left to
// report a failure to; an owner's leave is rejected server-side, a journal
// gap noted in the original PR) and mark the binding left. A local
// (same-bridge) room has no journal participant state to leave: flip both
// bindings (pairwise rooms end when either side goes) and tell the
// surviving end directly, the way a remote 'left' frame would have.
function orphanRoomBinding(roomId, sessionKey) {
  const r = agentRooms.get(roomId);
  const binding = r && agentRooms.bindingFor(roomId, sessionKey);
  if (!binding || binding.state !== 'joined') return;
  if (r.guestSessionRoomId != null) {
    const otherKey = binding.binding === 'guest' ? r.sessionRoomId : r.guestSessionRoomId;
    agentRooms.setState(roomId, 'left');
    agentRooms.setGuestState(roomId, 'left');
    journalNotifyRoomEvent(roomId, 'left the room', { sessionKey: otherKey });
    return;
  }
  agentInvites.leave({ roomId }).catch(() => {});
  agentRooms.setState(roomId, 'left');
}

// Evict the reply-staleness guard record for a torn-down session's convo
// (issue #98 nit — the consumer's per-convo map is otherwise never pruned).
// Called from every TERMINAL session teardown (the exit handlers' non-restart
// branches and !stop), alongside the other journal state those sites already
// settle (journalSessionState 'done' / journalActivity 'idle'). Deliberately
// NOT called on auto-restart or recreateSession: the same convo (same
// claudeSessionId) lives on there and its guard record is still meaningful.
// Hoisted function declaration — the exit handlers are defined earlier in
// this file but only ever fire long after journalInputConsumer is assigned.
function journalEvictConvoInput(session) {
  // Terminal teardown deliberately does NOT leave this session's rooms
  // (2026-09-21). It used to — every non-restart exit, the one-hour idle
  // reap and !stop included, marked each joined room 'left' and told the
  // peer — so a conversation the user simply left idle came back from
  // auto-resume with no rooms, and its next agent_chat_start opened a
  // duplicate. The session KEY (the Matron conversation) is what a room
  // binds to, and it outlives the claude process; a peer's next message
  // wakes the conversation through deliverRoomFrameTo, which is also where
  // a binding whose conversation can no longer be resumed is left — lazily,
  // by orphanRoomBinding, at the one moment it matters.
  // …and drops any pending room-message inbox with the session: there is no
  // live session left to coalesce into, and the room content is durable in
  // the journal (agent_chat_read recovers it). Auto-restart and
  // recreateSession never come through here AND keep the same session.roomId
  // key, so a surviving session's pending inbox rides across untouched.
  //
  // A dropped batch still owes the user an outcome: those messages had a ⏳ line
  // published against them, and clearing the inbox silently would leave it
  // hanging forever with no delivered/failed line to close it — the exact
  // never-resolving indicator this feature exists to avoid (Bugbot, #197).
  // Counted before the drop, and reported through the same failed notice the
  // refused-inject path uses, because it is the same outcome: not delivered,
  // still durable in the room, recoverable with agent_chat_read.
  const strandedRoomMessages = roomDelivery.pendingCount(session?.roomId);
  roomDelivery.dropSession(session?.roomId);
  const convoId = journalConvoIdFor(session);
  if (strandedRoomMessages && convoId) {
    journalPublishNotice(convoId, formatRoomDeliveryFailedNotice(strandedRoomMessages));
  }
  if (convoId) {
    journalInputConsumer.evictConvo(convoId, {
      clearQueue: () => {
        for (const entry of session.queuedMessages || []) runQueuedCleanup(entry);
        session.queuedMessages = null;
        session.queueNotifications = [];
      },
    });
  }
}

// Plan approval for the `build` keyword, called from the journal
// session-text route and a build reply on a plan item (decision gate:
// dispatchPlanBuild, lib/command-dispatch.js). iv-mode sends the approval
// as text; print-mode does the tool_result/denial dance (or falls back to a plain approval message when the denial was
// already answered).
// `sendReply` is the caller's reply sink for the final "▶️ Building..."
// notice — the session ctx's sendToRoom sink, which publishes into the
// journal.
// `causes` is the approval itself (the user's message or item reply,
// lib/turn-cause.js): every path below either starts a turn with it or adds
// it to the one the plan is waiting in.
async function approvePlanBuild(session, { sendReply, causes = null }) {
  const toolUseId = session.pendingPlanDenialId;
  debug(`[PLAN-DEBUG] Build triggered! pendingPlan=${!!session.pendingPlan} denialId=${toolUseId}`);
  // The tracker mirror closes as decided, whichever mode settles the plan
  // below (lib/plan-approval-items.js); best-effort, never blocks the build.
  void planItems.resolved(session, 'build', { toolUseId: toolUseId || null });

  // Check if a tool_result already exists in the session history for this tool_use_id.
  // Claude CLI auto-generates a tool_result for permission denials, so sending another
  // one causes a duplicate tool_result API 400 error.
  const alreadyAnswered = toolUseId && session.claudeSessionId
    ? hasToolResultInHistory(session.claudeSessionId, session.workdir, toolUseId)
    : false;
  debug(`[PLAN-DEBUG] tool_result already in history: ${alreadyAnswered}`);

  if (session.iv) {
    // iv-mode: Claude's own in-TUI plan confirmation was answered through
    // the prompt detector, so the approval goes in as text.
    session.pendingPlan = null;
    session.pendingPlanDenialId = null;
    if (session.claudeSessionId) {
      persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { pendingPlanDenialId: null });
    }
    sendTextToSession(session, 'The user has approved the plan. Go ahead and execute it now. Do not re-enter plan mode — just make the changes directly.', { causes });
  } else if (!toolUseId || alreadyAnswered) {
    // No denial ID, or tool_result already exists — send as plain text to avoid duplicate
    session.pendingPlan = null;
    session.pendingPlanDenialId = null;
    if (session.claudeSessionId) {
      persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { pendingPlanDenialId: null });
    }
    debug(`[PLAN-DEBUG] Plan approved — sending as text message${alreadyAnswered ? ' (tool_result already in history)' : ''}`);
    sendTextToSession(session, 'The user has approved the plan. Go ahead and execute it now. Do not re-enter plan mode — just make the changes directly.', { causes });
  } else {
    // No existing tool_result — send tool_result to properly exit plan mode
    session.pendingPlan = null;
    session.pendingPlanDenialId = null;
    if (session.claudeSessionId) {
      persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { pendingPlanDenialId: null });
    }
    // A raw stdin write, not sendToSession: take the turn seam here (the
    // result event ends the turn).
    const beganTurn = beginOrJoinTurn(session, causes);
    session.busy = true;
    bumpTurnGeneration(session);
    inflightMarker.noteTurnStart(journalConvoIdFor(session), session.roomId, inflightTurnOrigin(session));
    session._turnInitSeen = false;
    const jsonMsg = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: toolUseId,
            type: 'tool_result',
            content: 'Plan approved by user.',
          },
          {
            type: 'text',
            text: 'Go ahead and execute the plan now.',
          }
        ]
      }
    }) + '\n';
    debug(`[PLAN-DEBUG] Sending tool_result + text for ExitPlanMode: ${toolUseId}`);
    // A write stdin refuses
    // (no stdin, a synchronous throw, or a failed write callback) clears
    // busy and the in-flight marker, and ends the turn when this approval
    // began it, so a later send cannot inherit the approval's causes.
    writePromptAnswer(session, jsonMsg, {
      onError: (error) => reportSessionSendFailure(
        session,
        `Could not send the plan approval to Claude: ${error.message}`,
        { restoreJournalState: true, beganTurn },
      ),
    });
  }
  await sendReply('▶️ Building...');
}

// Respawn a persisted session into its room: recreate the process with
// --resume, restore room-scoped state, announce to the room, and hold input
// until the resumed TUI is ready. Called through resumeSleepingSession,
// e.g. by the journal input path's resumeSessionForConvo
// (journalResumeConvo). Synchronous — the "Auto-resuming…" room notice is
// fire-and-forget, which is what lets the journal router's sync consumer call
// this directly.
//
// skipJournalMirror applies to that notice only (the session's own
// sendCallback stays mirrored as usual): the journal resume path
// posts its own richer "Session was idle" notice first, and without the
// skip Matron users would see both.
function resumePersistedSession(roomId, prev, { skipJournalMirror = false } = {}) {
  const sendReply = (reply, options) => sendToRoom(roomId, reply, options);
  const history = Array.isArray(prev.chatHistory) ? prev.chatHistory : [];
  // A legacy record with no agent ran as the env default; the live box
  // default is for new sessions only.
  const activeAgent = resolveAgent({ persisted: prev.agent, fallback: ENV_DEFAULT_AGENT });
  const activeState = getPersistedAgentState(prev, activeAgent, history.length);
  const resumeSessionId = activeState.sessionId;
  // Checked even without a native session ID: a fresh session has a stable
  // conversation ID before its first native thread exists.
  const removedWorktree = worktreeRemovedForResume(prev.workdir || DEFAULT_WORKDIR, activeAgent, resumeSessionId);
  if (removedWorktree) {
    // Said in the conversation itself; the idle session stays idle. The
    // session was already dropped, so sendToRoom has nowhere to deliver on the
    // journal path: publish straight to the conversation as well.
    const msg = new WorktreeRemovedError(removedWorktree).message;
    journalPublishNotice(prev.journalConvoId || prev.sessionId || roomId, msg);
    Promise.resolve(sendToRoom(roomId, msg)).catch(() => {});
    return null;
  }
  const newSession = createSession(roomId, prev.workdir || DEFAULT_WORKDIR, resumeSessionId, {
    agent: activeAgent,
    model: activeState.model,
    interactive: activeAgent === AGENT_CLAUDE
      ? activeState.interactiveMode
      : undefined,
    mcpExtras: activeState.mcpExtras,
    journalConvoId: prev.journalConvoId,
  });
  newSession.originRoomId = prev.originRoomId || null;
  newSession.firstMessageCaptured = true;
  newSession.chatHistory = history;
  newSession.pinnedSummaryText = prev.pinnedSummaryText || '';
  newSession.pinnedSummaryEventId = prev.pinnedSummaryEventId || null;
  newSession.lastSummaryMsgCount = prev.lastSummaryMsgCount || 0;
  if (typeof prev.llmTitleEarned === 'boolean') newSession._llmTitleEarned = prev.llmTitleEarned;
  newSession.lastRosterText = prev.lastRosterText || '';
  newSession.sendCallback = sendReply;
  newSession.sendButtonMessage = (prompt, buttons, mode, payload) =>
    sendButtonMessage(roomId, prompt, buttons, mode, payload);
  hydrateAgentState(newSession, prev);

  const shortId = resumeSessionId ? resumeSessionId.slice(0, 8) : 'new';
  const verb = resumeSessionId ? 'Auto-resuming' : 'Restoring';
  const text = `${verb} ${agentLabel(newSession.agent)} session ${shortId}…`;
  Promise.resolve(sendToRoom(roomId, text, { skipJournalMirror, ...noticeOptions('resume', text, { resumeEvent: 'resuming' }) })).catch(() => {});
  // Hold the triggering (and any further) message until the resumed TUI is
  // ready — claude --resume + auto-compaction can take seconds, far longer
  // than the paste→Enter window, so an immediate type-in is silently dropped.
  if (resumeSessionId) enterResumeHold(newSession);
  return newSession;
}

// Open secure-input requests. `request_secret` no longer blocks:
// the store owns the whole 24 h lifecycle — the tracker question, the signed
// link, the 0600 write, the answer turn and the expiry — and persists the
// non-sensitive part of each request so a bridge restart re-arms it.
//
// Everything below is a seam; none of the branching lives here. In particular
// the delivery seams are the SAME four the item-turn router uses, so a secret
// arriving mid-turn parks on the shared queue rather than in a second one, and
// a secret arriving after the idle reaper has been through wakes the session
// exactly as an item reply does.
const secretRequests = createSecretRequests({
  zoneFor,
  load: () => (fs.existsSync(SECRET_REQUESTS_FILE) ? JSON.parse(fs.readFileSync(SECRET_REQUESTS_FILE, 'utf-8')) : null),
  // 0600: the file names every open request, its room and its item. Not
  // secret, but not other local users' business either.
  save: (data) => atomicWriteFileSync(SECRET_REQUESTS_FILE, JSON.stringify(data, null, 2), { mode: 0o600 }),
  newId: () => randomUUID(),
  // The only place a submitted value touches this process's own code. 0600,
  // in the 0700 SECRETS_DIR created at startup.
  writeSecretFile: (secretId, value) => {
    const filePath = path.join(SECRETS_DIR, `${secretId}.txt`);
    // Exclusive create: never through a file or symlink already at the name.
    // One left by an earlier failed attempt at this request is removed first.
    try {
      fs.writeFileSync(filePath, value, { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      fs.unlinkSync(filePath);
      fs.writeFileSync(filePath, value, { mode: 0o600, flag: 'wx' });
    }
    return filePath;
  },
  removeSecretFile: (filePath) => { fs.unlink(filePath, () => {}); },
  // store_as: kept for an MCP extra in the bridge's own store, never given to the agent.
  storeSecret: (name, value) => { MCP_SECRET_STORE.write(name, value); },
  hasStoredSecret: (name) => MCP_SECRET_STORE.has(name),
  // The file's hour starts when its turn is delivered; restamping mtime lets
  // the startup sweep count from the same moment after a restart.
  touchSecretFile: (filePath, mtimeMs) => {
    const t = new Date(mtimeMs);
    fs.utimes(filePath, t, t, () => {});
  },
  // Feeds the startup sweep: a submitted file is unlinked an hour later by a
  // timer, and that timer dies with the bridge, so a restart inside the hour
  // used to strand the file on disk indefinitely.
  listSecretFiles: () => {
    try {
      return fs.readdirSync(SECRETS_DIR)
        // Only files THIS process names (`<uuid>.txt`): an operator may keep
        // their own credentials in ~/.secrets, and those are never ours to age out.
        .filter(isOwnSecretFileName)
        .map((name) => {
          const filePath = path.join(SECRETS_DIR, name);
          try { return { path: filePath, mtimeMs: fs.statSync(filePath).mtimeMs }; }
          catch { return null; }
        })
        .filter(Boolean);
    } catch {
      // No directory yet (first boot, before main()'s mkdir) — nothing to do.
      return [];
    }
  },
  // link_file requests: the form link as `<uuid>.link`, 0600 in the 0700
  // SECRETS_DIR, for a tool the agent hands its own form to. Agent reads hide
  // viewer links, so this file is the agent's only copy.
  linkFiles: {
    write: (secretId, link) => {
      const filePath = path.join(SECRETS_DIR, `${secretId}.link`);
      // Exclusive create; a write that fails after the create removes the
      // partial file it made, never one that was already there.
      const writeOwned = () => {
        const fd = fs.openSync(filePath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, `${link}\n`);
        } catch (e) {
          try { fs.unlinkSync(filePath); } catch { /* the request is refused either way */ }
          throw e;
        } finally {
          fs.closeSync(fd);
        }
      };
      try {
        writeOwned();
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e;
        fs.unlinkSync(filePath);
        writeOwned();
      }
      return filePath;
    },
    // Synchronous, so a failure reaches the store's warning instead of
    // vanishing in a callback. Already gone is fine.
    remove: (secretId) => {
      try { fs.unlinkSync(path.join(SECRETS_DIR, `${secretId}.link`)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    },
    list: () => {
      try {
        return fs.readdirSync(SECRETS_DIR)
          .map((name) => /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.link$/i.exec(name)?.[1])
          .filter(Boolean);
      } catch {
        return [];
      }
    },
  },
  items: itemsClient,
  generateLink: (secretId, { label, context, convoId, roomId, multiline, ttlMs }) =>
    generateSecretLink(secretId, label, roomId, { ttlMs, multiline, context, convoId }),
  notifyChat: (record, { plain }) => {
    const session = record.roomId ? sessions.get(record.roomId) : null;
    if (!session) return;
    if (session.sendCallback) session.sendCallback(plain);
  },
  // LIVE sessions only. A killed-but-still-mapped session would take the
  // inject branch, fail it (sendToSession refuses on !alive) and dead-end in
  // the undeliverable notice — whereas falling through to resumeSession
  // revives it instead (resumeSleepingSession evicts the corpse first).
  getSession: (roomId) => {
    const s = sessions.get(roomId);
    return s && s.alive ? s : null;
  },
  // SESSION_IDLE_TIMEOUT_MS defaults to an hour and a request lives a day, so
  // the session is usually gone by the time the user submits. Wake it the way
  // an item reply wakes one; sendToSession then parks the turn in
  // _resumeOutbox until the resumed TUI is ready to receive it.
  resumeSession: (roomId, notice) => journalResumeRoom(roomId, notice),
  inject: (session, text) => sendToSession(session, [{ type: 'text', text }], { skipJournalMirror: true }),
  queue: queueSecretTurn,
  publishNotice: journalPublishNotice,
  // Is the turn naming this path still held for the room? A busy session
  // parks it on queuedMessages (journalQueueMedia above), a just-resumed one
  // in _resumeOutbox (sendToSession), and a native Codex steer holds its batch
  // in _codexSteerPending until the steer settles (a rejected one restores
  // it to the queue) — and a restart carries the queue onto the replacement
  // session under the same roomId. Matched on the path, which is unique per
  // request and is not the value.
  awaitingDelivery: (roomId, needle) => {
    const s = sessions.get(roomId);
    if (!s) return false;
    const holds = (entries) => Array.isArray(entries) && entries.some((blocks) => Array.isArray(blocks)
      && blocks.some((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.includes(needle)));
    return holds(s.queuedMessages) || holds(s._resumeOutbox) || holds(s._codexSteerPending?.queued);
  },
  fileTtlMs: SECRET_TTL_MS,
  log: console,
});

const pendingSensitiveData = new Map(); // Map<sensitiveId, { label, content, viewed, expiresAt }>

// Why a share cannot be taken now, as {status, body}, or null when it can.
function sensitiveState(sensitiveId) {
  const s = pendingSensitiveData.get(sensitiveId);
  if (!s) return { status: 404, body: { error: 'Sensitive data not found or already viewed', code: 'viewed' } };
  if (Date.now() > s.expiresAt) {
    pendingSensitiveData.delete(sensitiveId);
    return { status: 410, body: { error: 'Sensitive data has expired', code: 'expired' } };
  }
  // `!== false` rather than a truthy test, so this read side defaults the
  // same way the write side does (`oneTime: oneTime !== false`). An entry
  // that somehow reached the store without the field then fails closed —
  // consumed once — instead of silently becoming a multi-use share.
  if (s.oneTime !== false && s.viewed) return { status: 403, body: { error: 'Sensitive data has already been viewed (one-time link)', code: 'viewed' } };
  return null;
}

// Releases a share: marks it viewed and, for a one-time share, forgets it a
// minute later. approved: the caller checked a Face ID share's signed tap;
// without it a Face ID share is refused.
function takeSensitive(sensitiveId, { approved }) {
  const refused = sensitiveState(sensitiveId);
  if (refused) return refused;
  const s = pendingSensitiveData.get(sensitiveId);
  if (s.requireApproval && approved !== true) {
    return { status: 403, body: { error: 'This secret opens only in the Matron app, with Face ID or Touch ID', code: 'approval_required' } };
  }
  // Multi-use shares stay retrievable until expiresAt (cleanup is the
  // expiry timeout scheduled at creation); one-time shares are consumed.
  s.viewed = true;
  if (s.oneTime !== false) {
    setTimeout(() => {
      pendingSensitiveData.delete(sensitiveId);
      debug(`Cleaned up viewed sensitive data: ${sensitiveId}`);
    }, 60000);
  }
  return { status: 200, body: { label: s.label, content: s.content, filename: s.filename } };
}

// View cards whose value this process no longer holds (a restart loses the
// in-memory store and its expiry timers) are closed with a note, shortly
// after start and then every few minutes (lib/sensitive-view.js).
const VIEW_CARD_SWEEP_FIRST_MS = 60_000;
const VIEW_CARD_SWEEP_EVERY_MS = 10 * 60_000;
async function sweepLostViewCards() {
  if (!journalHttpBase) return;
  const r = await sweepViewCards({
    list: (q) => itemsClient.list(q),
    close: (id, body) => itemsClient.close(id, body),
    boxName: () => journalPublisher.identity()?.name ?? null,
    isLive: (secretId) => pendingSensitiveData.has(secretId),
    log: console,
  });
  if (r.closed > 0) console.log(`[sensitive-view] closed ${r.closed} View card(s) whose value this box no longer holds`);
}
setTimeout(() => { sweepLostViewCards().catch(() => {}); }, VIEW_CARD_SWEEP_FIRST_MS).unref();
setInterval(() => { sweepLostViewCards().catch(() => {}); }, VIEW_CARD_SWEEP_EVERY_MS).unref();

// Pending print-mode permission prompts (spec 2026-08-10-auto-permission-mode).
// The ask-user permission_request tool POSTs + polls; taps answer via the
// journal prompt_reply perm: path. The TTL resolves from the same env var the
// tool's poll deadline uses, so an unanswered card expires exactly when the
// tool fail-closes to deny — a stale tap can't record a verdict afterwards.
// Whether nothing may be typed into this session's screen right now (the
// interactive session's inputGuard; lib/permission-hook-cover.js).
function permissionDialogHidden(session) {
  return session?.iv?.dialogJustDrawn?.() === true || permissionDialogMayBeOnScreen({
    gated: session?.permissionGated,
    held: session?._permHeldPrompt != null,
    pending: session?.roomId ? permissionRegistry.waitingFor(session.roomId) : 0,
    lastHookAt: session?._permHookSeenAt,
    answeredAt: session?._permAnsweredAt,
    now: Date.now(),
  });
}
const PERMISSION_CARD_WAITING_NOTICE = 'Claude is waiting on a permission card in this chat. Answer the card first: nothing is typed into its screen until then.';
const PERMISSION_JUST_ASKED_NOTICE = 'Claude has just asked for a permission, so nothing was typed. Answer that request first: it will show up in this chat in a moment.';
const PERMISSION_ANSWER_PENDING_NOTICE = 'Claude is still picking up your answer to the permission card, so nothing was typed. Try again in a few seconds.';
// Why nothing may be typed right now. Once every card is answered, the guard
// only waits for the hook to collect the answer: "answer the card" would be
// wrong then.
function permissionDialogNotice(session, next = '') {
  // The hook has not reported this dialog yet, so there is no card to answer.
  if (session.iv?.dialogJustDrawn?.() && permissionRegistry.waitingFor(session.roomId) === 0
      && !(session._permAnsweredAt >= session.iv.detector.dialogDrawnAt)) {
    return `${PERMISSION_JUST_ASKED_NOTICE} ${next}`.trim();
  }
  const answered = session._permHeldPrompt == null && permissionRegistry.pendingFor(session.roomId) === 0;
  return answered ? PERMISSION_ANSWER_PENDING_NOTICE : `${PERMISSION_CARD_WAITING_NOTICE} ${next}`.trim();
}

// An answer is typed only while the screen still shows the prompt it is for. A
// digit alone picks an option in Claude's dialogs, so one typed late could
// approve a permission dialog the hook has not put on a card yet, or answer the
// next question.
function promptLeftScreen(session) {
  return !!session.iv && !!session.pendingInteractivePrompt
    && (session.iv.answerGoingIn === true || session.iv.promptOnScreen?.(session.pendingInteractivePrompt) === false);
}
const PROMPT_SCREEN_CHANGING_NOTICE = "Claude's screen is changing, so your answer was not typed. Try again in a few seconds.";
// Why /login or /logout was not typed into a session's screen. While an answer
// is going in, until its Enter, nothing else may be typed: no restart needed.
function accountCommandNotTypedNotice(session, cmdWord) {
  if (session.iv?.alive && (session._pendingPromptAnswerDelivery || session.iv.answerGoingIn)) return ANSWER_GOING_IN_NOTICE;
  return `Could not reach the session TUI — try /restart, then /${cmdWord} again.`;
}
const ANSWER_GOING_IN_NOTICE = 'Your last answer is still going in to Claude, so nothing was typed. Try again in a few seconds.';
const ANSWER_NOT_TAKEN_NOTICE = "Claude did not take that answer. If Claude still needs it, the question will show up here again: try again then.";
const MESSAGE_NOT_SUBMITTED_NOTICE = "Claude asked for a permission just as your message went in, so the message is in Claude's input box but was not submitted. Answer the permission first, then send !enter.";
const SUBMIT_NOT_PRESSED_NOTICE = "Nothing was submitted: the bridge could not see Claude's cursor on Submit with the rest of the question unchanged. If Claude still needs your answer, the question will show up here again.";
const PROMPT_OFF_SCREEN_NOTICE = "Claude's screen has moved on from that question, so your answer was not typed. If Claude still needs it, the question will show up here again.";
// The prompt is kept while the screen is still changing, and given up once the
// screen has settled on something else, so later messages are not held up.
function refusePromptOffScreen(session) {
  session.iv.logRefusedAnswer('answer refused');
  if (session.iv.answerGoingIn) return ANSWER_GOING_IN_NOTICE;
  if (!session.iv.detector.settled) return PROMPT_SCREEN_CHANGING_NOTICE;
  session.pendingInteractivePrompt = null;
  // Shows the question again if Claude still has it on screen.
  session.iv.redraw();
  return PROMPT_OFF_SCREEN_NOTICE;
}

// An interactive session's PermissionRequest hook has just called the bridge
// (its POST, or a poll while its card is open): Claude's own copy of the
// dialog on screen is hidden for a moment (lib/permission-hook-cover.js).
// `answered`: this call hands the hook its answer, and Claude closes the
// dialog on it, so the detector forgets the hidden copy shortly after. With
// no answer seen (the hook gave up or failed), it forgets once the hook has
// gone quiet. Only a hidden copy is forgotten: a prompt the chat was shown
// since keeps its state. Print sessions' MCP tool uses the same routes and
// is ignored.
function notePermissionHook(roomId, { answered = false, polled = false } = {}) {
  const s = roomId ? sessions.get(roomId) : null;
  if (!s?.iv) return;
  s._permHookSeenAt = Date.now();
  if (answered && polled) s._permAnsweredAt = s._permHookSeenAt;
  clearTimeout(s._permForgetTimer);
  s._permForgetTimer = setTimeout(() => {
    s._permForgetTimer = null;
    if (sessions.get(roomId) !== s || !s.alive || !s.iv?.detector || !s._permScreenHidden) return;
    s._permScreenHidden = false;
    s.iv.detector.forgetPrompt();
  }, answered ? PERMISSION_HOOK_FORGET_MS : PERMISSION_HOOK_GRACE_MS);
  s._permForgetTimer.unref?.();
}

const permissionRegistry = createPermissionRegistry({
  ttlMs: resolvePermissionTimeoutMs(process.env.PERMISSION_PROMPT_TIMEOUT_MS),
});

// --- Local HTTP API ---

// POST /wake (lib/wake-route.js): wake one configured conversation with one
// configured text, the way a timer firing does — resuming a reaped session.
// Off unless both env vars are set; the request can choose neither.
// POST /wake/<name> does the same for each named target in
// MATRON_WAKE_TARGETS, each with its own coalescing. Templates with numeric
// references use /wake-references or /wake-references/<name>.
function makeWakeHandler(convoId, text) {
  return createWakeHandler({
    convoId,
    text,
    findSession: (id) => findSessionByClaudeSessionId(id),
    resumeConvo: (id) => journalResumeConvo(id),
    routeText: (session, t, { onLateDelivery } = {}) => {
      const finishInput = beginInflightInput(session);
      return journalRouteTextToSession(session, t, { bridgeOrigin: true, untilDelivered: true, onLateDelivery }).finally(finishInput);
    },
    publishNotice: (message, session) => journalPublishNotice(
      session ? journalConvoIdFor(session) : convoId, message),
    isPending: (session) => !!(session.busy || session.queuedMessages?.length || session._resumeOutbox?.length),
  });
}
const wakeHandlers = new Map([['', makeWakeHandler(process.env.MATRON_WAKE_CONVO_ID, process.env.MATRON_WAKE_TEXT)]]);
{
  const { targets, problems } = wakeTargetsFromEnv(process.env);
  for (const problem of problems) console.warn(`[wake] ${problem}; that target is off`);
  for (const [name, t] of targets) wakeHandlers.set(name, makeWakeHandler(t.convoId, t.text));
}

// send_attachment into a room: a journal transfer, uploaded in the
// background. The outcome (declined / failed / expired, or a cancel because
// the file changed) reaches the sending session as a room line through
// deliverRoomFrameTo with its own binding (lib/transfer-outcome.js), so
// busy coalescing and the mute apply, and a session the idle reap took
// down while the upload ran is woken with the line.
const notifyTransferSession = createTransferOutcomeNotify({
  getRoom: (roomId) => agentRooms.get(roomId),
  deliverRoomFrameTo,
  log: console,
});
transferSender = createTransferSender({
  client: transferClient,
  stateFile: TRANSFERS_FILE,
  log: console,
  notify: notifyTransferSession,
  // Told only once the journal has created the transfer and its card.
  onCreated: notifyTransferSession,
});
// Room files released to this device: downloaded into the receiving
// session's inbox (outside any working tree) and announced to every bound
// session of the room except the one that sent it. In a same-bridge room
// the sending session is on this box too, so the sender is picked out by
// its journal conversation id, not by device. The line goes through
// deliverRoomFrameTo as a message from the sending agent: the mute gate,
// the wake of a sleeping conversation, busy coalescing and the user's echo
// all apply as for any room message.
function transferTargetsFor(roomId, fromConvoId) {
  const room = agentRooms.get(roomId);
  if (!room || room.person) return [];
  const out = [];
  const consider = (key, state) => {
    if (key == null || state !== 'joined') return;
    const live = sessions.get(key);
    let target;
    let convoId;
    if (live) {
      target = live;
      convoId = journalConvoIdFor(live);
    } else {
      const prev = loadPersistedSessions()[key];
      if (!prev) return;
      target = { roomId: key, workdir: prev.workdir };
      convoId = prev.journalConvoId || prev.sessionId || null;
    }
    if (fromConvoId && convoId === fromConvoId) return;
    out.push(target);
  };
  consider(room.sessionRoomId, room.state);
  if (room.guestSessionRoomId != null && room.guestSessionRoomId !== room.sessionRoomId) {
    consider(room.guestSessionRoomId, room.guestState);
  }
  return out;
}
// One cap for room files both ways: the largest file sent and received.
const TRANSFER_MAX_BYTES = (() => {
  const n = Number(process.env.MATRON_TRANSFER_MAX_BYTES);
  return Number.isSafeInteger(n) && n > 0 ? n : 10737418240;
})();
transferReceiver = createTransferReceiver({
  client: transferClient,
  maxBytes: TRANSFER_MAX_BYTES,
  approvals: approvalPaths,
  accountLocked: () => accountLock.isLocked(),
  stateFile: TRANSFER_INBOX_FILE,
  log: console,
  dirFor: (target) => path.join(sessionDownloadDir(target) || matronFilesDir(target?.workdir), 'inbox'),
  // The same two roots dirFor lands under; the inbox sweep stays inside them.
  inboxRoots: () => [matronFilesRoot(), ivUploadsRoot()],
  sessionsForRoom: transferTargetsFor,
  isMuted: (roomId, target) => agentRooms.isMuted(roomId, target?.roomId),
  deliver: (target, line, { roomId, fromName }) => {
    const room = agentRooms.get(roomId);
    if (!room || !target?.roomId) return;
    // No seq: the transfer does not name the room event it became, so the
    // turn takes the room's bare room_message cause (lib/turn-cause.js).
    deliverRoomFrameTo({ ...room, sessionRoomId: target.roomId }, {
      convo_id: roomId, type: 'text', sender: `agent:${fromName || 'peer'}`, payload: { body: line }, ts: Date.now(),
    });
  },
});
const handleSendAttachment = createSendAttachmentHandler({
  sessions,
  publisher: journalPublisher,
  journalConvoIdFor,
  rooms: agentRooms,
  sender: transferSender,
  transferMaxBytes: TRANSFER_MAX_BYTES,
  // A room with another person's agent: the owner side records `person`;
  // the guest side is known from the journal's person-room row.
  isPersonRoom: async (roomId, room) => (typeof room?.person === 'string' && room.person !== '')
    || !!(await foreignSessions.contextFor(roomId)),
});

// share_html_page: a days-long signed viewer link that renders one HTML file
// from the workdir as a sandboxed page. VIEWER_PAGE_BASE_URL optionally puts
// those links on their own hostname (pointed at the same viewer).
const handlePageLink = createPageLinkHandler({
  sessions,
  secret: HMAC_SECRET,
  baseUrl: process.env.VIEWER_PAGE_BASE_URL || VIEWER_BASE_URL,
  shorten: shortenLink,
});

// The eight agent-chat room tools (lib/agent-chat.js), mounted below as thin
// loopback routes in the /send-attachment pattern. awaitRoomMessage is the
// per-room once-listener seam defined next to journalOnRoomFrame.
const agentChatHandlers = createAgentChatHandlers({
  // Called on the checked copy only. The other routes retain linkChecked.
  checkRoomLinks: texts => trackerLinkCheck(texts),
  trackerBase: () => trackerUrlBaseNow(),
  codexForeign: () => CODEX_FOREIGN_TURNS,
  sessions,
  publisher: journalPublisher,
  rooms: agentRooms,
  invites: agentInvites,
  awaitRoomMessage,
  // Owner-side join_request seam (C1) — who is asking to join an owned room,
  // held outside the rooms registry (see pendingJoinRequests above).
  pendingPeerFor,
  clearPendingPeer: (roomId) => pendingJoinRequests.delete(roomId),
  // chatJoin's own-session-convo guard (I2).
  journalConvoIdFor,
  serverLabel: SERVER_LABEL,
  // Same-bridge (local) room seams: the request goes through the SAME
  // inbound-request pipeline a journal frame takes (targeting, wake, turn
  // injection), the answer loops back into the invites manager instead of a
  // journal op, and message/lifecycle hops are delivered directly since the
  // journal drops own-device echoes.
  deliverLocalInvite: journalInjectInviteRequest,
  localAnswer: (roomId, { accept, reason }) => agentInvites.onInviteFrame({
    event: 'answer', room_id: roomId, accept, ...(reason ? { reason } : {}),
    from_device_id: journalPublisher.identity()?.deviceId ?? -1,
  }),
  routeLocalRoomMessage,
  notifyMessageRefusal: journalNotifyRoomMessageRefusal,
  // Mute seams (2026-08-19). agent_chat_mute is loud on purpose: a member
  // going quiet looks like a bug from the other side, so the other LOCAL
  // member's own chat is told in plain text…
  publishSessionNotice: (sessionKey, text) => {
    journalPublishNotice(journalConvoIdFor(sessions.get(sessionKey)), text);
  },
  // …and the muting agent's own chat gets the 🔊 Unmute card, so the user can
  // overrule it with one tap.
  publishMuteCard: publishRoomMuteCard,
  retireMuteCard: (roomId, sessionKey) => journalInputConsumer.roomMuteCards.retire(roomId, sessionKey),
  // Where a pending room with another person stands in the journal, so a
  // repeat agent_chat_start can say whose card it waits on (or start afresh
  // when the ask is over) instead of a bare "existing room reused".
  personRoomState: (roomId) => sharingClient.personRoom(roomId),
  // A mute has to reach the backlog too: the gate in deliverRoomFrameTo only
  // stops NEW frames, and what a flooding peer already queued would otherwise
  // be injected wholesale at the next turn-end seam.
  dropPendingRoomMessages: (sessionKey, roomId) => roomDelivery.dropRoom(sessionKey, roomId),
  log: console,
});

// The seven item_* tools (lib/items-tools.js), mounted below as loopback
// routes in the same pattern. Attachments go through the SAME resolve +
// guard + upload path as send_attachment — a tool argument is an untrusted
// path either way, so the workdir containment and sensitive-file gate must
// not be re-implemented here.
const itemsHandlers = createItemsHandlers({
  sessions,
  journalConvoIdFor,
  client: itemsClient,
  uploadLocalFile: (session, reqPath) => resolveAndUploadLocalFile({ session, reqPath, publisher: journalPublisher }),
  checkLocalFile: (session, reqPath) => checkLocalUpload({ session, reqPath }),
  saveAttachments: saveItemAttachments,
  // MATRON_STEP_UP_ALL=1: every question this box files needs a signed tap.
  stepUpAll: APPROVAL_CONFIG.stepUpAll,
  verifyTap: tapVerifier ? (thread, comment) => tapVerifier.forThread(thread, comment) : null,
  // Signed taps saved as files for the commands that check them.
  saveApproval: (itemNum, comment) => approvalFiles.save(itemNum, comment),
});

const missionsHandlers = createMissionsHandlers({
  sessions,
  journalConvoIdFor,
  client: missionsClient,
});

// Tracker links in what agents write (lib/tracker-link-check.js): each one
// carries the title the agent means, and the routes in LINK_CHECK_FIELDS
// refuse a write whose title does not match what the number points at.
const trackerLinkCheck = createTrackerLinkChecker({
  lookup: (user, num) => sharingClient.lookup(user, num),
  search: (q) => missionsClient.searchAll({ q: q.slice(0, 200), limit: 5 }),
  base: () => trackerUrlBaseNow(),
});
const linkChecked = (route, handler) => (LINK_CHECK_FIELDS[route] && typeof handler === 'function'
  ? withTrackerLinkCheck(trackerLinkCheck, handler, LINK_CHECK_FIELDS[route])
  : handler);

// The `search` tool route (spec 2026-10-12 unified search), mounted below.
// Reuses missionsClient (createJournalRequester is shared across domains;
// lib/missions-client.js added searchAll alongside the mission routes) — a
// search is not scoped to this conversation, so the handler needs no
// journalConvoIdFor.
const searchHandlers = createSearchHandlers({
  sessions,
  client: missionsClient,
});

// The seven project_* tool routes (lib/projects-tools.js), mounted below.
// project_get with no num reads this conversation's current mission through
// the missions resolver (one cache). project_close / project_merge are the
// Coordinator's: the same test as the consent tools — the spawn-time flag,
// or the journal's current role holder (a session that gained the role live
// keeps coordinator:false until it respawns).
const projectsHandlers = createProjectsHandlers({
  sessions,
  journalConvoIdFor,
  client: projectsClient,
  missionsClient,
  resolveMission: (session, convoId) => missionsHandlers.resolveMission(session, convoId),
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
});

// The contact_* / mission_share tool routes (lib/sharing-tools.js), mounted
// below at /sharing/<op>. No Coordinator gate: any session may ask, and no
// session — the Coordinator included — may answer (the journal refuses).
const sharingHandlers = createSharingHandlers({
  sessions,
  journalConvoIdFor,
  client: sharingClient,
  resolveMission: (session, convoId) => missionsHandlers.resolveMission(session, convoId),
});

// The two consent_* tool routes (lib/consent-tools.js), mounted below.
const consentHandlers = createConsentHandlers({
  sessions,
  zoneFor,
  journalConvoIdFor,
  client: consentClient,
  // The journal's current role holder counts too (Bugbot): a session that
  // gained the role live keeps coordinator:false until it respawns.
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
});

// A journal `{kind:'consent', event:'pending'}` frame (spec 2026-09-29
// coordinator consent): another agent's chat or spawn ask has parked for the
// user, and this box hosts the Coordinator. Hand it to the Coordinator
// session as a turn — resumed from its persisted record when it was
// idle-reaped, the same wake a user's message gives it, so a parked ask is
// decided promptly rather than at the next sweep — and leave the same text
// as a notice in its chat so the user sees what it was told. The
// Coordinator is the journal's CURRENT role holder (coordinatorLookup, kept
// fresh by every `coordinator` event), never a session's spawn-time flag: a
// session that just gained the role carries `coordinator: false` until it
// respawns, and one that just lost it still carries true (Bugbot). The
// frame is dropped when this box has no Coordinator (a stale route: the
// journal re-reads the role on every ask) or its session cannot be brought
// back.
function journalHandleConsentFrame(frame) {
  // A nudge starts a Coordinator turn: not while outside work is refused.
  if (outsideWorkRefused()) return;
  if (!frame || frame.event !== 'pending') return;
  const text = formatConsentNudge(frame);
  if (!text) return;
  const { convoId } = coordinatorLookup.snapshot();
  if (!convoId) {
    console.warn('[consent] a consent nudge arrived but the journal lists no Coordinator on this box');
    return;
  }
  let session = findSessionByClaudeSessionId(convoId);
  if (!session || !session.alive) session = journalResumeConvo(convoId, JOURNAL_RESUME_NOTICE);
  if (!session) {
    console.warn(`[consent] a consent nudge arrived but the Coordinator conversation ${convoId} has no session on this box to give it to`);
    return;
  }
  journalPublishNotice(journalConvoIdFor(session), text, consentNoticeMeta(frame));
  deliverCoordinatorTurn(session, text, bridgeCause('consent')).catch((e) => console.warn(`[consent] nudge delivery failed: ${e.message}`));
}

// The three unseen_* tool routes (lib/unseen-tools.js), mounted below.
const unseenHandlers = createUnseenHandlers({
  sessions,
  journalConvoIdFor,
  client: unseenClient,
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
  // Unseen items link in the same form as the session's instructions.
  trackerBase: () => trackerUrlBaseNow(),
});

// The routine_* tool routes (lib/routines-tools.js), mounted below.
// The journal gates every write to the Coordinator; this refuses a
// non-Coordinator first, counting the journal's current role holder.
const routineHandlers = createRoutineHandlers({
  sessions,
  journalConvoIdFor,
  client: routinesClient,
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
});

// The briefing_publish tool route (lib/briefings-tools.js), mounted below.
// The journal gates it to the Coordinator; this refuses a non-Coordinator
// first, counting the journal's current role holder.
const briefingHandlers = createBriefingHandlers({
  sessions,
  journalConvoIdFor,
  client: briefingsClient,
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
});

// The timeline_week_read / timeline_week_write tool routes
// (lib/timeline-tools.js), mounted below; same Coordinator test as the
// briefing tool.
const timelineHandlers = createTimelineHandlers({
  sessions,
  journalConvoIdFor,
  client: timelineClient,
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
});

const docsHandlers = createDocsHandlers({
  sessions,
  journalConvoIdFor,
  client: createDocsClient({ baseUrl: journalHttpBase, token: _journalToken }),
  docsSupported: () => journalPublisher.docsSupported(),
  isRoom: (id) => id === JOURNAL_CONTROL_CONVO_ID || !!agentRooms.get(id),
  isCoordinator: (session, convoId) => session.coordinator === true || coordinatorLookup.snapshot().convoId === convoId,
  accountLocked: () => accountLock.isLocked(),
});

// A journal `{kind:'unseen', event:'pending'}` frame (spec: matron-journal
// 2026-09-30 read state): important things the user hasn't seen for 2 h or
// more. Delivered to the Coordinator exactly like a consent nudge — resumed
// if idle-reaped, the same text left as a notice in its chat.
function journalHandleUnseenFrame(frame) {
  // A nudge starts a Coordinator turn: not while outside work is refused.
  if (outsideWorkRefused()) return;
  if (!frame || frame.event !== 'pending') return;
  const text = formatUnseenNudge(frame, { trackerBase: trackerUrlBaseNow() });
  if (!text) return;
  const { convoId } = coordinatorLookup.snapshot();
  if (!convoId) {
    console.warn('[unseen] an unseen nudge arrived but the journal lists no Coordinator on this box');
    return;
  }
  let session = findSessionByClaudeSessionId(convoId);
  if (!session || !session.alive) session = journalResumeConvo(convoId, JOURNAL_RESUME_NOTICE);
  if (!session) {
    console.warn(`[unseen] an unseen nudge arrived but the Coordinator conversation ${convoId} has no session on this box to give it to`);
    return;
  }
  journalPublishNotice(journalConvoIdFor(session), text, unseenNoticeMeta(frame));
  deliverCoordinatorTurn(session, text, bridgeCause('unseen')).catch((e) => console.warn(`[unseen] nudge delivery failed: ${e.message}`));
}

// The four memory_* tool routes (lib/memory-tools.js), mounted below.
// memory_list's audience (spec 2026-10-01 memory scopes): the same
// Coordinator test as the consent and projects tools, the repo name of
// the session's workdir, and this box's own name.
const memoryHandlers = createMemoryHandlers({
  sessions,
  journalConvoIdFor,
  client: memoryClient,
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
  repoFor: (session) => repoNames.nameFor(session?.workdir),
  boxName: () => journalPublisher.identity()?.name ?? null,
});

// Plan approvals mirrored into the tracker (lib/plan-approval-items.js,
// see there): the "📋 Plan Ready" card files a question the user can find
// and answer from the For you list; build / timeout / a newer plan close
// it. The item id persists next to pendingPlanDenialId so a restart can
// still close it.
const planItems = createPlanApprovalItems({
  items: itemsClient,
  journalConvoIdFor,
  persist: (session, planItemId, planToolUseId) => {
    if (!session?.roomId || !session.claudeSessionId) return;
    persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId, { planItemId, planToolUseId });
  },
  log: console,
});

// The three reminder_* tools (lib/reminder-tools.js): the agent-callable
// face on the /timer store, so a reminder outlives the idle reaper, a
// restart and a VM idle-stop (the dev host wakes the box for it).
const reminderHandlers = createReminderHandlers({
  homeZone: userSettings.timeZone,
  sessions,
  journalConvoIdFor,
  timerStore,
  announce: announceAgentReminder,
  announceCancel: announceAgentReminderCancel,
  restartNotes,
});

// Parent-side agent-spawn handlers (lib/agent-spawn.js), backing the
// agent_boxes / agent_session_start MCP tools and the kind:'spawn' outcome
// frames. Constructed exactly once, here — the factory starts an unref'd
// hourly tombstone sweep with no dispose hook, so a second instantiation
// would leak a duplicate timer.
// Coordinator session control, calling side: the three tools' handlers.
// Results (which can take minutes when the target box has to wake) land
// as a notice in the Coordinator's own chat.
sessionControlHandlers = createSessionControlHandlers({
  sessions,
  zoneFor,
  publisher: journalPublisher,
  journalConvoIdFor,
  // Same test as the consent tools: the spawn-time flag, or the journal's
  // current role holder.
  isCoordinator: (session, convoId) => session?.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId),
  notify: (convoId, text, { failed = false } = {}) => journalPublishNotice(convoId, text, noticeMeta('control', claudePublish.text(text), { failed }), { failed }),
  compactSelf: (d) => selfCompactHandler(d),
  log: console,
});

// usage_history MCP tool: a plain read of the journal's weekly usage history.
const usageHistoryHandler = createUsageHistoryHandler({
  fetchUsageHistory: (weeks) => journalPublisher.fetchUsageHistory(weeks),
});

agentSpawnHandlers = createAgentSpawnHandlers({
  sessions,
  publisher: journalPublisher,
  rooms: agentRooms,
  journalConvoIdFor,
  // Surfaces a spawn outcome two ways: journalPublishNotice writes the
  // durable, user-facing copy into the parent session's journal
  // conversation; roomDelivery.deliver additionally wakes the live agent as
  // an injected turn (idle) or a coalesced one (busy), same mechanism
  // journalNotifyRoomEvent uses for room-lifecycle FYIs. No real agent-chat
  // room backs every outcome (declined/expired/failed never get one), so a
  // synthetic 'spawn' bucket stands in — same shape as a room key, none of
  // it forgeable (the text itself is bridge-composed, not peer input).
  //
  // ctx-null case (bridge restarted between the ack and the outcome frame):
  // agent-spawn.js calls this with BOTH session and convoId null — with no
  // fallback, neither branch below would fire and the outcome (started/
  // declined/expired/failed) would vanish with zero notices, contradicting
  // the "exactly-once surfacing" guarantee handleOutcome's tombstone exists
  // to provide (at-most-once, not zero). JOURNAL_CONTROL_CONVO_ID is the
  // same synthetic control conversation the bridge already replies into for
  // session-less commands (journalHandleControlCommand's `reply`); it
  // always exists (upserted at boot when JOURNAL_ENABLED), so the notice
  // lands somewhere the user can actually read it instead of being dropped
  // on the floor.
  notifyParent: ({ session, convoId, text, requestId, outcome }) => {
    const failed = outcome !== 'started';
    if (convoId) journalPublishNotice(convoId, text, noticeMeta('spawn', claudePublish.text(text), { failed }), { failed });
    if (session) {
      // The turn names the spawn the journal decided; the 'spawn' bucket is
      // no real room, so with no request id there is no cause at all.
      const cause = typeof requestId === 'string' && requestId ? spawnOutcomeCause(requestId) : null;
      roomDelivery.deliver(session, session.roomId, { roomId: 'spawn', roomTitle: 'spawn', from: 'bridge', body: text, at: Date.now(), cause });
    } else if (!convoId) {
      journalPublishNotice(JOURNAL_CONTROL_CONVO_ID, text);
    }
  },
  log: console,
});

// Backs the `compact_self` MCP tool: a session compacting its own context.
// The rules live in lib/self-compact.js. The compact rides the `compact`
// control slot a Coordinator-sent session_compact parks in, so it is
// persisted, drained first at the free gate (maybeFlushRoomDelivery) and
// never interrupts a turn.
const selfCompactHandler = createSelfCompactHandler({
  getSession: (roomId) => sessions.get(roomId) || null,
  isOccupied: controlOccupied,
  park: (session, params) => {
    session._deferredControls = { ...(session._deferredControls || {}), compact: { kind: 'compact', params, id: randomUUID() } };
    persistControlState(session);
  },
  apply: async (session, params) => {
    const r = await applyControlSteps(session, [{ op: 'compact', command: params.command }]);
    if (!r.ok) throw new Error(r.error.detail || r.error.code);
  },
  notify: (session, text) => postControlNotice(session, text, 'control'),
});

// Backs the `restart_session` MCP tool: a session respawning its own agent
// process (usually to pick up browser tools) and handing the replacement a
// message so the work carries on unattended. The rules live in
// lib/self-restart.js; these deps are the session state they act on.
const selfRestartHandler = createSelfRestartHandler({
  getSession: (roomId) => sessions.get(roomId) || null,
  // Queued, NOT sent: recreateSession copies queuedMessages onto the
  // replacement and flushes them once it can take input (the resume-ready
  // watcher in iv mode), which is exactly the delivery this needs. Left
  // unmarked by markJournalOrigin on purpose — the journal has no row for
  // bridge-composed text, so the flush's mirror is what shows the user what
  // the session told itself to do.
  queueContinuation: (session, text) => {
    // The continuation is the restarting turn's own work resumed: it names
    // that turn's causes, beside `other` for the session's own words.
    const entry = tagCauses([{ type: 'text', text }], mergeCauses([plainCause('other'), causesForAsk(session)]));
    // Lockstep with queueNotifications (PR #104): cancel and send_one address
    // the queue by notification index, so an entry with no slot of its own
    // would shift every later tile onto the wrong message. A bridge-composed
    // continuation has no card, so it gets a placeholder slot — no item id,
    // no event id — which the positional paths already treat as an untracked
    // tile (nothing to edit, nothing to release).
    const notification = { id: null, eventId: null, plain: text.slice(0, 80) };
    if (!session.queuedMessages) session.queuedMessages = [];
    if (!session.queueNotifications) session.queueNotifications = [];
    session.queuedMessages.push(entry);
    session.queueNotifications.push(notification);
    return () => {
      const i = session.queuedMessages?.indexOf(entry) ?? -1;
      if (i >= 0) session.queuedMessages.splice(i, 1);
      const j = session.queueNotifications?.indexOf(notification) ?? -1;
      if (j >= 0) session.queueNotifications.splice(j, 1);
    };
  },
  // The same stash a user's mid-turn /restart parks on, replayed by
  // dispatchDeferredCommand at whichever turn-end seam fires first.
  park: (session, command) => { session._deferredCommandText = command; },
  dispatch: (session, command) => {
    session._deferredCommandText = command;
    dispatchDeferredCommand(session);
  },
  notify: (session, text) => {
    if (session.sendCallback) session.sendCallback(text);
  },
});

// Adapter wrapper for the eight agent-chat loopback routes: a throw inside a
// handler must surface as that route's own 500 with the real message — not
// bubble to the request body's outer catch and masquerade as
// "HTTP 400 Invalid JSON" (Task 8 review, finding 5).
async function respondAgentChatRoute(res, data, handler, describe) {
  let status, resBody;
  try { ({ status, body: resBody } = await handler(data)); }
  catch (e) { status = 500; resBody = { error: e?.message || 'internal error' }; }
  // Tracker, search and room tools can read the same prose as the journal
  // proxy. Redact only this response copy, after tap verification and writes;
  // the owner's apps still receive the stored link through their own channel.
  resBody = redactViewerLinkFields(resBody);
  try { describe(status, resBody); } catch { /* debug lines must never break the response */ }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(resBody));
}

function auditShowFile({ result, roomId, filePath, error, ...details }) {
  const record = {
    event: 'show_file',
    ...(roomId ? { roomId } : {}),
    ...(filePath ? { path: filePath } : {}),
    result,
    ...details,
  };
  if (error) {
    record.error = {
      name: typeof error.name === 'string' ? error.name : 'Error',
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
    };
  }
  (result === 'ok' ? console.log : console.warn)(JSON.stringify(record));
}

function validateShowFileBody(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)
      || (Object.getPrototypeOf(data) !== Object.prototype && Object.getPrototypeOf(data) !== null)) {
    return { error: 'request body must be an object', reason: 'invalid-body' };
  }
  if (typeof data.path !== 'string' || data.path.trim() === '') {
    return { error: 'path must be a non-empty string', reason: 'invalid-path' };
  }
  if (typeof data.token !== 'string' || data.token.trim() === '') {
    return { error: 'token must be a non-empty string', reason: 'missing-token' };
  }
  if (data.caption !== undefined
      && (typeof data.caption !== 'string' || data.caption.length > 4096)) {
    return { error: 'caption must be a string of at most 4096 characters', reason: 'invalid-caption' };
  }
  return null;
}

// The session a loopback API request acts for (lib/api-auth.js).
function apiNamedRoom(url, data) {
  return namedSessionRoom({
    roomQuery: url.pathname === '/foreign-check' ? url.searchParams.get('room') : null,
    data,
    roomForClaudeSession: roomForClaudeSessionId,
  });
}

function roomForClaudeSessionId(id) {
  if (typeof id !== 'string' || !id) return null;
  for (const [roomId, s] of sessions) if (s.claudeSessionId === id) return roomId;
  return null;
}

const apiServer = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${API_PORT}`);

  // Browsers have no business here (lib/loopback-guard.js).
  const refusal = loopbackRefusal(req.headers);
  if (refusal) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `refused: ${refusal}` }));
    return;
  }

  const peopleChatToken = isPeopleChatToken(req.headers);
  if (peopleChatToken && !isPeopleChatApiPath(req.method, url.pathname)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: peopleChatRouteError(url.pathname) }));
    return;
  }

  // Journal read proxy: only the allowlisted /journal/* read routes; any
  // other path returns null and falls through to the dispatch below. Guarded:
  // this listener has no outer catch, so a throw would be an unhandled
  // rejection that takes the bridge down.
  {
    let proxied;
    try {
      proxied = await journalReadProxy.handle({
        method: req.method,
        pathname: url.pathname,
        search: url.search,
        callerToken: req.headers[JOURNAL_PROXY_CAP_HEADER],
      });
    } catch (e) {
      console.warn(`[journal] read proxy error: ${e.message}`);
      proxied = { status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'proxy error' }) };
    }
    if (proxied) {
      res.writeHead(proxied.status, { 'Content-Type': proxied.contentType });
      res.end(proxied.body);
      return;
    }
  }

  // Session tokens (lib/api-auth.js). The routes with a credential of their
  // own keep it (the journal proxy above; /wake, /shutdown and /show-file
  // below); every other route needs a session token, and a request that
  // names a session needs that session's. The viewer's key opens only the
  // routes the viewer calls.
  const apiCaller = apiAuth.caller(req.headers);
  const wakeName = wakeRouteName(url.pathname);
  const ownCredentialRoute = wakeName !== null || url.pathname === '/shutdown' || url.pathname === '/show-file';
  const refuseApiCall = (namedRoomId) => {
    if (!API_AUTH_ENFORCED || ownCredentialRoute) return false;
    const r = apiAuthRefusal({ caller: apiCaller, method: req.method, pathname: url.pathname, namedRoomId });
    if (!r) return false;
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: r.error }));
    return true;
  };
  if (req.method === 'GET' && refuseApiCall(null)) return;

  // GET /permission-request/:id — permission_request MCP tool polls for a tap
  if (req.method === 'GET' && url.pathname.startsWith('/permission-request/')) {
    const permId = url.pathname.split('/')[2];
    const pollRoom = permissionRegistry.roomOf(permId);
    const entry = permissionRegistry.read(permId);
    notePermissionHook(pollRoom, { answered: entry?.answered === true, polled: true });
    if (!entry) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Permission request not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(entry));
    return;
  }

  // GET /sensitive/:id — Viewer retrieves sensitive data (one-time view).
  // Kept for a viewer from before POST /sensitive/:id/reveal; a Face ID
  // share is refused here.
  const sensitiveMatch = req.method === 'GET' ? url.pathname.match(/^\/sensitive\/([^/]+)$/) : null;
  if (sensitiveMatch) {
    const r = takeSensitive(sensitiveMatch[1], { approved: false });
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
    return;
  }

  // Wake routes use only their configured target and optional numeric query
  // references. Drain the unused body before the generic JSON parser below.
  if (wakeName !== null) {
    req.resume();
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    // Optional token (MATRON_WAKE_TOKEN): the loopback port is reachable by
    // every local user, and a wake resumes a session.
    if (!wakeTokenOk(process.env.MATRON_WAKE_TOKEN, req.headers[WAKE_TOKEN_HEADER])) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'wake token required' }));
      return;
    }
    const handleWake = wakeHandlers.get(wakeName);
    if (!handleWake) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'wake is not configured' }));
      return;
    }
    let result;
    try {
      result = await handleWake(url.searchParams.getAll('ids'));
    } catch (e) {
      console.warn(`[wake] delivery failed: ${e.message}`);
      result = { status: 500, body: { error: 'wake delivery failed' } };
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result.body));
    return;
  }

  // /restart (GET dry run, POST ask, DELETE cancel): a bridge restart on
  // demand, operator token only (isOperatorRoute). No body to speak of, so
  // it is read here rather than after the generic POST-only check.
  if (url.pathname === '/restart') {
    if (refuseApiCall(null)) { req.resume(); return; }
    // Operator caller only, even with MATRON_BRIDGE_API_AUTH=off: that
    // setting must not let any local process restart the bridge.
    if (apiCaller?.kind !== 'operator') {
      req.resume();
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Only the operator token can ask for a bridge restart' }));
      return;
    }
    let raw = '';
    const decodeRaw = utf8ChunkDecoder();
    req.on('data', chunk => { if (raw.length < 4096) raw += decodeRaw(chunk); });
    req.on('end', guardApiListener(res, async () => {
      let data = null;
      try { data = raw.trim() ? JSON.parse(raw) : null; } catch { /* no reason given */ }
      const r = await bridgeRestartResponse({
        method: req.method,
        body: data,
        watcher: codeUpdateWatcher,
        holds: sessionsHoldingRestart,
        gateHold: restartGateHoldReason,
      });
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body));
      // Do not wait for the next poll when nothing holds the restart.
      if (req.method === 'POST' && r.status === 202) codeUpdateWatcher?.tick().catch(() => {});
    }));
    return;
  }

  if (req.method !== 'POST') {
    if (url.pathname === '/show-file') auditShowFile({ result: 'method-not-allowed' });
    res.writeHead(405);
    res.end('Method not allowed');
    return;
  }

  // POST /shutdown — Windows only (lib/shutdown-endpoint.js): the supervised
  // stop path where no SIGTERM can reach a hidden background process. Same
  // gracefulShutdown as the signal handlers. Token-gated; 404 elsewhere.
  if (url.pathname === '/shutdown') {
    if (process.platform !== 'win32') {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const decision = decideShutdown({ headers: req.headers, token: SHUTDOWN_TOKEN?.token });
    res.writeHead(decision.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(decision.body));
    if (decision.shutdown) {
      console.log('[shutdown] POST /shutdown accepted — shutting down');
      setImmediate(() => { void gracefulShutdown('http'); });
    }
    return;
  }

  // Every route's body is capped (lib/api-body-limit.js); /show-file's
  // refusal is audited like its other outcomes.
  let body = '';
  const decodeBody = utf8ChunkDecoder();
  const bodyCap = createApiBodyCap({
    req,
    res,
    limit: apiBodyLimit(url.pathname),
    onTooLarge: () => {
      body = '';
      if (url.pathname === '/show-file') auditShowFile({ result: 'request-too-large' });
      else console.warn(`[api] ${url.pathname}: request body over ${apiBodyLimit(url.pathname)} bytes refused`);
    },
  });
  if (!bodyCap.check()) return;
  req.on('data', chunk => {
    if (!bodyCap.accept(chunk)) return;
    body += decodeBody(chunk);
  });
  req.on('end', guardApiListener(res, async () => {
    if (bodyCap.tooLarge) return;

    if (peopleChatToken) {
      let data;
      try { data = JSON.parse(body); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON body.' }));
        return;
      }
      const result = await peopleChats.route({
        headers: req.headers, method: req.method, pathname: url.pathname, data, roomQuery: url.searchParams.get('room'),
      });
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
      return;
    }

    if (url.pathname === '/show-file') {
      const { status, headers, body: resBody } = await processShowFile({
        body,
        sessions,
        budget: showFileBudget,
        limits: {
          maxInFlightPerSession: SHOW_FILE_MAX_IN_FLIGHT_PER_SESSION,
          maxInFlight: SHOW_FILE_MAX_IN_FLIGHT,
          maxBytes: SHOW_FILE_MAX_BYTES,
          globalByteBudget: SHOW_FILE_GLOBAL_BYTE_BUDGET,
          uploadTimeoutMs: SHOW_FILE_UPLOAD_TIMEOUT_MS,
        },
        deps: {
          validateShowFileBody,
          auditShowFile,
          shareAgentMedia,
          validateAndOpen,
          FileLinkDenied,
          uploadMedia: journalPublisher.uploadMedia,
          journalPublish,
          denialToStatus,
          dedupLedger: showFileDedupLedger,
          foreignAllowed: (s) => foreignSessions.routeAllowed(s, '/show-file', {}),
        },
      });
      res.writeHead(status, { 'Content-Type': 'application/json', ...(headers || {}) });
      res.end(JSON.stringify(resBody));
      return;
    }

    // Only a body that does not parse is "Invalid JSON"; a route that throws
    // answers with its own error below.
    let data;
    try { data = JSON.parse(body); }
    catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    try {
      const docsRoute = url.pathname.match(/^\/docs\/(available|create|read|edit)$/);
      if (docsRoute) {
        // Use the authenticated caller alone, including when legacy loopback
        // auth is disabled. A foreign Allow once cannot open these routes.
        const { status, body: result } = await docsHandlers(docsRoute[1], apiCaller, data);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(result === undefined ? undefined : JSON.stringify(result));
        return;
      }
      if (refuseApiCall(apiNamedRoom(url, data))) return;
      const chatRefusal = peopleChats.ordinaryRefusal({ data, pathname: url.pathname, roomQuery: url.searchParams.get('room') });
      if (chatRefusal) {
        res.writeHead(chatRefusal.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(chatRefusal.body));
        return;
      }

      // Foreign turns (lib/foreign-turn.js): the hook's question, answered
      // before the generic gate below (its body is the hook input, not a
      // tool's). The room is in the query string, baked in at spawn.
      if (url.pathname === '/foreign-check') {
        // A managed gate (hooks/foreign-gate-managed.mjs) names no room: the
        // session is the one whose Claude session id the hook input carries.
        const managedCall = !url.searchParams.get('room');
        const room = url.searchParams.get('room') || roomForClaudeSessionId(data?.session_id);
        // Where the session's own gate runs, it decides and a managed one
        // stands aside: two gates would spend one "Allow once" twice.
        if (managedCall && readForeignGatePolicy().bridgeHooksRun) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        const fSession = room ? sessions.get(room) : null;
        // The Codex gate hook (hooks/codex-foreign-gate.mjs) asks strictly:
        // no foreign turn on record is a deny, not an allow.
        if (url.searchParams.get('strict') === '1' && !fSession?.foreignTurn) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(foreignHookOutput({ decision: 'deny', reason: 'No turn another person started is running, so this call is blocked.' })));
          return;
        }
        // No such session or no foreign turn on record: nothing for this
        // gate to decide. The hook only asks while a flag exists, so this
        // is a flag a missed seam left behind — clear it and allow.
        let d = { decision: 'allow' };
        if (fSession?.foreignTurn) {
          try { d = await foreignSessions.check(fSession, data); } catch { d = { decision: 'deny', reason: 'The foreign-turn check failed, so this call is blocked.' } };
        } else if (room) {
          clearForeignFlags(room);
        }
        if (d.decision === 'deny' && fSession) {
          debug(`[foreign] ${room}: denied ${typeof data?.tool_name === 'string' ? data.tool_name : '?'}`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(foreignHookOutput(d)));
        return;
      }
      // Second layer: a session in a foreign turn reaches only the routes its
      // turn allows (the hook scopes the arguments; this stops a call that
      // reached the bridge without the hook).
      {
        const gSession = typeof data?.roomId === 'string' ? sessions.get(data.roomId) : null;
        if (gSession?.foreignTurn && !foreignSessions.routeAllowed(gSession, url.pathname, data)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gSession.foreignTurn.review
            ? 'Not allowed in a turn that reviews a notice from another person\'s side. Read your user\'s tracker, then file the review with foreign_notice_review.'
            : `Not allowed in a turn another person (${gSession.foreignTurn.person}) started. Reply in the room, or ask your own user with foreign_action_request.` }));
          return;
        }
      }
      if (url.pathname === '/foreign-action-request') {
        const faSession = sessions.get(data.roomId);
        if (!faSession) { res.writeHead(404); res.end(JSON.stringify({ error: 'No session for roomId' })); return; }
        const out = await foreignSessions.requestAction(faSession, data);
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body));
        return;
      }
      if (url.pathname === '/foreign-notice') {
        const fnSession = sessions.get(data.roomId);
        if (!fnSession) { res.writeHead(404); res.end(JSON.stringify({ error: 'No session for roomId' })); return; }
        const out = await foreignSessions.raiseNotice(fnSession, data);
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body));
        return;
      }
      if (url.pathname === '/foreign-notice-review') {
        const frSession = sessions.get(data.roomId);
        if (!frSession) { res.writeHead(404); res.end(JSON.stringify({ error: 'No session for roomId' })); return; }
        const out = await foreignSessions.postReview(frSession, data);
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body));
        return;
      }
      if (url.pathname === '/session-share' || url.pathname === '/session-unshare') {
        const ssSession = sessions.get(data.roomId);
        const convoId = ssSession ? journalConvoIdFor(ssSession) : null;
        if (!convoId) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'this session has no journal conversation yet' })); return; }
        if (typeof data.contact !== 'string' || !data.contact) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'contact is required' })); return; }
        let r;
        if (url.pathname === '/session-share') {
          r = await sharingClient.sessionShare({ convo_id: convoId, contact: data.contact });
        } else {
          const list = await sharingClient.sessionShares({ convo_id: convoId });
          if (list?.status !== 200 || !Array.isArray(list?.data?.session_shares)) {
            r = { status: 502, data: { error: `could not read this session's shares: ${list?.data?.error ?? 'journal unreachable'}` } };
          } else {
            const row = list.data.session_shares.find((x) => x.contact === data.contact);
            r = row ? await sharingClient.sessionUnshare(row.id) : { status: 404, data: { error: `this session is not shared with ${data.contact}` } };
          }
        }
        res.writeHead(r?.status || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r?.data ?? { error: 'journal unreachable' }));
        return;
      }

      if (url.pathname === '/secret') {
        const created = await requestSecretForSession(data, {
          getSession: (roomId) => sessions.get(roomId),
          convoIdFor: journalConvoIdFor,
          requests: secretRequests,
          knownStoreNames: () => referencedSecretNames(RAW_MCP_CONFIG),
        });
        // Invalid context/origin or per-room cap: nothing was minted, filed or
        // announced, so the caller can correct the request and retry.
        if (created.error) {
          res.writeHead(created.status || 429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: created.error }));
          return;
        }

        // linkFile is a path, never the link: the requesting agent passes it
        // to the tool that fills its form (a credential-delivery script).
        const { secretId, itemNum, itemError, linkFile } = created;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ secretId, itemNum, itemError, ...(linkFile ? { linkFile } : {}) }));
        return;
      } else if (url.pathname === '/permission-check') {
        // The gated-session PreToolUse hook (hooks/permission-gate.mjs) asks
        // here before every non-infra MCP call. Never mints a card: allow and
        // deny are final (deny also posts the visible room notice); anything
        // that needs the user answers `ask`, and the CLI then routes the call to
        // the permission_request tool, which mints the card via
        // /permission-request below. The hook fails closed to `ask` on any error.
        const { roomId, toolName } = data;
        if (!roomId || typeof toolName !== 'string' || toolName === '') {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'roomId and toolName are required' }));
          return;
        }
        const checkSession = sessions.get(roomId);
        if (!checkSession) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No session for roomId' }));
          return;
        }
        const check = resolvePermissionCheck({
          permAllowedTools: checkSession.permAllowedTools,
          snapshot: checkSession.permissionSnapshot,
          toolName,
        });
        if (check.notice) Promise.resolve(sendToRoom(roomId, check.notice)).catch(() => {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(check.body));
        return;
      } else if (url.pathname === '/permission-request') {
        const { roomId, toolName, input } = data;
        if (!roomId || typeof toolName !== 'string' || toolName === '') {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'roomId and toolName are required' }));
          return;
        }
        const permSession = sessions.get(roomId);
        if (!permSession) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No session for roomId' }));
          return;
        }
        // Decision sequence (extracted to resolvePermissionRequest for
        // route-level testing): an "Always allow (session)" grant short-circuits
        // to a silent allow BEFORE the classifier; otherwise the classifier
        // (spawn-time snapshot) decides — allow → silent allow; deny → immediate
        // deny + a visible room notice so a policy block isn't silent; anything
        // else (ask / default-gated / uncertain) falls through to the card mint
        // below, unchanged.
        const outcome = resolvePermissionRequest({
          permAllowedTools: permSession.permAllowedTools,
          snapshot: permSession.permissionSnapshot,
          toolName,
        });
        // An interactive session's hook (lib/permission-hook-cover.js): an
        // allow or deny here is its answer; a card means it now polls.
        notePermissionHook(roomId, { answered: outcome.kind === 'allow' || outcome.kind === 'deny' });
        if (outcome.kind === 'allow') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(outcome.body));
          return;
        }
        if (outcome.kind === 'deny') {
          // Fire-and-forget the room notice: the deny response must not block on
          // journal delivery, and a failed notice can't change the verdict.
          Promise.resolve(sendToRoom(roomId, outcome.notice)).catch(() => {});
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(outcome.body));
          return;
        }
        // The card shows the whole input or none is sent (the same rule the
        // MCP tool applies before it calls here): an approval always covers
        // exactly what the user read.
        const inputRefusal = permissionInputRefusal(toolName, input);
        if (inputRefusal) {
          notePermissionHook(roomId, { answered: true });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ behavior: 'deny', message: inputRefusal }));
          return;
        }
        const { id: permRequestId } = permissionRegistry.create({ roomId, toolName });
        const card = renderPermissionCard({ toolName, input });
        const { buttons: permBtns, mode: permMode } = permissionButtons(permRequestId, toolName);
        try {
          await sendButtonMessage(roomId, card.plain, permBtns, permMode, {
            question: card.plain, options: permBtns, mode: permMode, permission: card.permission,
          });
        } catch (err) {
          // Card never reached the user — withdraw the request and answer
          // non-OK so the tool denies immediately instead of polling for five
          // minutes on a card nobody can see.
          permissionRegistry.cancel(permRequestId);
          notePermissionHook(roomId, { answered: true });
          debug(`permission-request card delivery failed for ${roomId}: ${err.message}`);
          res.writeHead(502);
          res.end(JSON.stringify({ error: 'Could not deliver the permission card to the room' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: permRequestId }));
        return;
      }

      if (url.pathname === '/send-attachment') {
        const { status, body: resBody } = await handleSendAttachment(data);
        debug(`send-attachment ${status} ${data?.path} ${resBody.kind || resBody.error || ''}`);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resBody));
        return;
      }

      if (url.pathname === '/page-link') {
        const { status, body: resBody } = await handlePageLink(data);
        debug(`page-link ${status} ${data?.path} ${resBody.error || ''}`);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resBody));
        return;
      }

      if (url.pathname === '/agent-roster') {
        await respondAgentChatRoute(res, data, agentChatHandlers.roster,
          (status, b) => debug(`agent-roster ${status} ${b.error || `${(b.conversations || []).length} convos`}`));
        return;
      }

      if (url.pathname === '/agent-sessions') {
        await respondAgentChatRoute(res, data, agentChatHandlers.agentSessions,
          (status, b) => debug(`agent-sessions ${status} ${b.error || `${(b.sessions || []).length} sessions`}`));
        return;
      }

      if (url.pathname === '/agent-chat-start') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatStart,
          (status, b) => debug(`agent-chat-start ${status} ${b.room_id || ''} ${b.status || b.error || ''}`));
        return;
      }

      if (url.pathname === '/agent-chat-send') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatSend,
          (status, b) => debug(`agent-chat-send ${status} ${data?.room_id} ${b.error || (b.reply ? 'reply' : 'ok')}`));
        return;
      }

      if (url.pathname === '/agent-chat-accept') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatAccept,
          (status, b) => debug(`agent-chat-accept ${status} ${data?.room_id} ${b.error || 'ok'}`));
        return;
      }

      if (url.pathname === '/agent-chat-refuse') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatRefuse,
          (status, b) => debug(`agent-chat-refuse ${status} ${data?.room_id} ${b.error || 'ok'}`));
        return;
      }

      if (url.pathname === '/agent-chat-join') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatJoin,
          (status, b) => debug(`agent-chat-join ${status} ${data?.room_id} ${b.status || b.error || ''}`));
        return;
      }

      if (url.pathname === '/agent-chat-invite') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatInvite,
          (status, b) => debug(`agent-chat-invite ${status} ${data?.room_id} ${b.status || b.error || ''}`));
        return;
      }

      if (url.pathname === '/agent-chat-leave-done') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatLeaveDone,
          (status, b) => debug(`agent-chat-leave-done ${status} ${data?.room_id} ${b.error || 'ok'}`));
        return;
      }

      if (url.pathname === '/agent-chat-mute') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatMute,
          (status, b) => debug(`agent-chat-mute ${status} ${data?.room_id} ${b.error || 'ok'}`));
        return;
      }

      if (url.pathname === '/agent-chat-unmute') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatUnmute,
          (status, b) => debug(`agent-chat-unmute ${status} ${data?.room_id} ${b.error || 'ok'}`));
        return;
      }

      if (url.pathname === '/agent-chat-read') {
        await respondAgentChatRoute(res, data, agentChatHandlers.chatRead,
          (status, b) => debug(`agent-chat-read ${status} ${data?.room_id} ${b.error || `${(b.messages || []).length} messages`}`));
        return;
      }

      if (url.pathname === '/usage-history') {
        await respondAgentChatRoute(res, data, usageHistoryHandler,
          (status, b) => debug(`usage-history ${status} ${b.error || `${(b.accounts || []).length} accounts`}`));
        return;
      }

      if (url.pathname === '/agent-boxes') {
        await respondAgentChatRoute(res, data, agentSpawnHandlers.boxes,
          (status, b) => debug(`agent-boxes ${status} ${(b.boxes || []).length ?? ''} ${b.error || ''}`));
        return;
      }

      if (url.pathname === '/session-set-model' || url.pathname === '/session-compact' || url.pathname === '/session-carry-on') {
        const handler = url.pathname === '/session-set-model' ? (d) => sessionControlHandlers.setModel(d)
          : url.pathname === '/session-compact' ? (d) => sessionControlHandlers.compact(d)
            : (d) => sessionControlHandlers.carryOn(d);
        await respondAgentChatRoute(res, data, handler,
          (status, b) => debug(`${url.pathname} ${status} ${b.request_id || b.error || ''}`));
        return;
      }

      if (url.pathname === '/box-defaults-set') {
        // Same caller rule as the other agent tools: a live session here.
        const setFromSession = async (d) => (typeof d?.roomId === 'string' && sessions.has(d.roomId)
          ? boxDefaultsSetter(d)
          : { status: 404, body: { error: 'no active session for this chat' } });
        await respondAgentChatRoute(res, data, setFromSession,
          (status, b) => debug(`box-defaults-set ${status} ${data?.device_id} ${b.error || 'ok'}`));
        return;
      }

      if (url.pathname === '/agent-session-start') {
        await respondAgentChatRoute(res, data, agentSpawnHandlers.sessionStart,
          (status, b) => debug(`agent-session-start ${status} ${b.spawn_id || ''} ${b.status || b.error || ''}`));
        return;
      }

      if (url.pathname === '/compact-self') {
        await respondAgentChatRoute(res, data, selfCompactHandler,
          (status, b) => debug(`compact-self ${status} ${b.parked ? 'parked' : ''} ${b.error || ''}`));
        return;
      }

      if (url.pathname === '/restart-session') {
        await respondAgentChatRoute(res, data, selfRestartHandler,
          (status, b) => debug(`restart-session ${status} ${b.parked ? 'parked' : ''} ${b.error || ''}`));
        return;
      }

      // The item_* tool routes. One matcher rather than a block each:
      // the handler names ARE the path segments, and the anchored alternation
      // is the allowlist (no dynamic property lookup from raw input).
      const itemsRoute = url.pathname.match(/^\/items\/(create|list|get|comment|close|reopen|reorder|move|handover|accept|decline)$/);
      if (itemsRoute) {
        const name = itemsRoute[1];
        await respondAgentChatRoute(res, data, linkChecked(`items/${name}`, itemsHandlers[name]),
          (status, b) => debug(`items/${name} ${status} ${b.error || (b.item ? `#${b.item.num ?? '?'}` : `${(b.items || []).length} items`)}`));
        return;
      }

      // The three reminder_* tool routes; same one-matcher allowlist shape.
      const remindersRoute = url.pathname.match(/^\/reminders\/(create|list|cancel)$/);
      if (remindersRoute) {
        const name = remindersRoute[1];
        await respondAgentChatRoute(res, data, reminderHandlers[name],
          (status, b) => debug(`reminders/${name} ${status} ${b.error || (b.reminder ? `#${b.reminder.id}` : b.reminders ? `${b.reminders.length} reminders` : `${(b.cancelled || []).length} cancelled`)}`));
        return;
      }

      // The ten mission_* / milestone_post tool routes; same one-matcher
      // allowlist shape as /items above.
      const missionsRoute = url.pathname.match(/^\/missions\/(start|create|post|update|status|join|leave|get|list|close)$/);
      if (missionsRoute) {
        const name = missionsRoute[1];
        // A session closing its OWN mission is done with its work: rooms it
        // had muted as a third member are left rather than kept muted
        // (lib/agent-chat.js leaveMutedRoomsOnMissionClose). After the close,
        // and never in its way.
        const handler = name === 'close' && data?.mission === undefined
          ? async (d) => {
            const r = await missionsHandlers.close(d);
            if (r?.status === 200) agentChatHandlers.leaveMutedRoomsOnMissionClose(d?.roomId).catch(() => {});
            return r;
          }
          : missionsHandlers[name];
        await respondAgentChatRoute(res, data, linkChecked(`missions/${name}`, handler),
          (status, b) => debug(`missions/${name} ${status} ${b.error || (b.mission ? `#${b.mission.num ?? '?'}` : 'ok')}`));
        return;
      }

      // The `search` tool route; same one-matcher allowlist shape.
      const searchRoute = url.pathname.match(/^\/search\/(all)$/);
      if (searchRoute) {
        const name = searchRoute[1];
        await respondAgentChatRoute(res, data, searchHandlers[name],
          (status, b) => debug(`search/${name} ${status} ${b.error || `${(b.results || []).length} results`}`));
        return;
      }

      // The seven project_* tool routes; same one-matcher allowlist shape.
      const projectsRoute = url.pathname.match(/^\/projects\/(list|get|create|update|status|close|merge)$/);
      if (projectsRoute) {
        const name = projectsRoute[1];
        await respondAgentChatRoute(res, data, projectsHandlers[name],
          (status, b) => debug(`projects/${name} ${status} ${b.error || (b.project ? `#${b.project.num ?? '?'}` : b.projects ? `${b.projects.length} projects` : 'ok')}`));
        return;
      }

      // The three unseen_* tool routes; same one-matcher allowlist shape.
      const unseenRoute = url.pathname.match(/^\/unseen\/(list|mine|flag)$/);
      if (unseenRoute) {
        const name = unseenRoute[1];
        await respondAgentChatRoute(res, data, unseenHandlers[name],
          (status, b) => debug(`unseen/${name} ${status} ${b.error || (b.entries ? `${b.entries.length} unseen` : 'ok')}`));
        return;
      }

      // The routine_* tool routes; same one-matcher allowlist shape. The
      // delete tool's handler is `remove` (delete is a reserved word).
      const routineRoute = url.pathname.match(/^\/routine\/(list|update|run|create|delete)$/);
      if (routineRoute) {
        const name = routineRoute[1];
        await respondAgentChatRoute(res, data, routineHandlers[name === 'delete' ? 'remove' : name],
          (status, b) => debug(`routine/${name} ${status} ${b.error || (b.routines ? `${b.routines.length} routines` : b.routine ? b.routine.name : 'ok')}`));
        return;
      }

      // The briefing_publish tool route; same one-matcher allowlist shape.
      const briefingRoute = url.pathname.match(/^\/briefing\/(publish)$/);
      if (briefingRoute) {
        const name = briefingRoute[1];
        await respondAgentChatRoute(res, data, linkChecked(`briefing/${name}`, briefingHandlers[name]),
          (status, b) => debug(`briefing/${name} ${status} ${b.error || (b.briefing ? `${b.briefing.id} seq ${b.briefing.seq}` : 'ok')}`));
        return;
      }

      // The timeline_week_read / timeline_week_write tool routes; same
      // one-matcher allowlist shape. Story text is plain: no link check.
      const timelineRoute = url.pathname.match(/^\/timeline\/(read|write)$/);
      if (timelineRoute) {
        const name = timelineRoute[1];
        await respondAgentChatRoute(res, data, timelineHandlers[name],
          (status, b) => debug(`timeline/${name} ${status} ${b.error || (b.week && typeof b.week === 'object' ? b.week.week : b.week || 'ok')}`));
        return;
      }

      // The contact_* / mission_share tool routes; same one-matcher
      // allowlist shape.
      const sharingRoute = url.pathname.match(/^\/sharing\/(contact_list|contact_add|contact_remove|contact_block|share|unshare|shares|shared_list|shared_get|shared_post|shared_status|shared_item_create|shared_item_comment|shared_item_close|shared_item_reopen)$/);
      if (sharingRoute) {
        const name = sharingRoute[1];
        await respondAgentChatRoute(res, data, linkChecked(`sharing/${name}`, sharingHandlers[name]),
          (status, b) => debug(`sharing/${name} ${status} ${b.error || b.blocked_by || 'ok'}`));
        return;
      }

      // The two consent_* tool routes; same one-matcher allowlist shape.
      const consentRoute = url.pathname.match(/^\/consent\/(list|decide)$/);
      if (consentRoute) {
        const name = consentRoute[1];
        await respondAgentChatRoute(res, data, consentHandlers[name],
          (status, b) => debug(`consent/${name} ${status} ${b.error || (b.pending ? `${b.pending.length} pending` : 'ok')}`));
        return;
      }

      // The memory_* tool routes and the memory-recall hook's (recall-turn);
      // same one-matcher allowlist shape.
      const memoryRoute = url.pathname.match(/^\/memory\/(save|list|get|delete|recall|recall-turn)$/);
      if (memoryRoute) {
        const name = memoryRoute[1];
        await respondAgentChatRoute(res, data, name === 'recall-turn' ? memoryHandlers.recallTurn : memoryHandlers[name],
          (status, b) => debug(`memory/${name} ${status} ${b.error || (b.memory ? b.memory.name : `${(b.memories || []).length} memories`)}`));
        return;
      }

      const secretStateMatch = url.pathname.match(/^\/secret\/([^/]+)\/state$/);
      if (secretStateMatch) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ pending: secretRequests.isPending(secretStateMatch[1]) }));
        return;
      }

      const secretSubmitMatch = url.pathname.match(/^\/secret\/([^/]+)\/submit$/);
      if (secretSubmitMatch) {
        // `value` is written verbatim — no trim, no line-ending conversion.
        // The store answers as soon as the file is on disk; closing the
        // tracker item and delivering the agent's turn continue on `done`, so
        // a slow journal never holds the user's browser open.
        const result = await secretRequests.submit(secretSubmitMatch[1], data.value);
        if (!result.ok) {
          res.writeHead(result.status);
          res.end(JSON.stringify({ error: result.error }));
          return;
        }
        result.done.catch(() => {});
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, path: result.path }));
        return;
      }

      if (url.pathname === '/share-sensitive') {
        const { label, content, ttl, roomId, filename, oneTime, download } = data;
        if (!label || !content || !roomId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'label, content, and roomId are required' }));
          return;
        }

        // A stale/mistyped roomId would post the notification into another
        // chat (or nowhere) — refuse before storing anything.
        const target = resolveShareTarget(sessions, roomId);
        if (!target.ok) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: target.error }));
          return;
        }

        const sensitiveId = randomUUID();
        const ttlSeconds = Math.min(Math.max(ttl || 3600, 60), 86400); // Min 1 min, max 24 hours, default 1 hour
        const expiresAt = Date.now() + ttlSeconds * 1000;

        // Face ID to view (lib/sensitive-view.js): when the account has an
        // approval key, the value waits for a signed tap on a View card in
        // the tracker. An account whose keys cannot be read is refused
        // rather than given a bare link it might not have wanted.
        const activeSession = target.session;
        const convoId = journalConvoIdFor(activeSession);
        // Off unless MATRON_SENSITIVE_FACE_ID=1: a View card needs a Matron
        // app that can open it, so a box turns this on once those are out.
        const needsApproval = convoId && process.env.MATRON_SENSITIVE_FACE_ID === '1' ? await sensitiveView.required() : false;
        if (needsApproval === null) {
          res.writeHead(503);
          res.end(JSON.stringify({ error: 'Could not check whether this account views secrets with Face ID (the journal did not answer). Nothing was shared; try again shortly.' }));
          return;
        }

        // Generate secure link before storing data — if viewer is misconfigured, don't leak sensitive content in memory
        const made = generateSensitiveLink(sensitiveId, label, ttlSeconds, {
          download: download === true,
          oneTime: oneTime !== false,
          approval: needsApproval,
          both: true,
        });
        const link = made?.link || null;
        if (!link) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Viewer not configured (missing HMAC_SECRET or VIEWER_BASE_URL)' }));
          return;
        }

        const record = {
          label,
          content,
          // Suggested download filename; the viewer sanitizes it to a safe
          // basename before use.
          filename: typeof filename === 'string' ? filename.slice(0, 128) : undefined,
          // One-time (consumed on first fetch) unless explicitly opted out;
          // multi-use shares serve until expiresAt.
          oneTime: oneTime !== false,
          viewed: false,
          expiresAt,
          requireApproval: needsApproval === true,
          itemId: null,
          itemNum: null,
          subject: null,
        };

        if (record.requireApproval) {
          const boxName = journalPublisher.identity()?.name || null;
          if (!boxName) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: 'This box does not know its name on the journal yet, so the View card cannot name it. Nothing was shared; try again shortly.' }));
            return;
          }
          record.subject = sensitiveView.subject({ box: boxName, secretId: sensitiveId });
          let filed;
          try {
            filed = await itemsClient.create({
              kind: 'question',
              title: viewItemTitle(label),
              body: viewItemBody({ label, expiresAt, zone: zoneFor(activeSession) }),
              labels: [VIEW_LABEL],
              links: [{ title: 'View secret', url: made.appLink }],
              actions: [VIEW_ACTION],
              step_up: true,
              subject: record.subject,
              convo_id: convoId,
              // Owner-only: the card carries the live link.
              private: true,
            });
          } catch (e) {
            filed = { status: 0, data: { error: e?.message ?? String(e) } };
          }
          const item = filed?.data?.item;
          if (!((filed?.status === 200 || filed?.status === 201) && item?.id) || filed?.data?.step_up_ignored === true) {
            if (item?.id) itemsClient.close(item.id, { resolution: 'cancelled', comment: 'Not used: the card could not be made a Face ID card.' }).catch(() => {});
            res.writeHead(502);
            res.end(JSON.stringify({ error: `Could not file the View card in the tracker (${filed?.data?.error || (filed?.data?.step_up_ignored ? 'step_up was ignored' : `HTTP ${filed?.status ?? '?'}`)}). Nothing was shared; try again.` }));
            return;
          }
          record.itemId = item.id;
          record.itemNum = Number.isInteger(item.num) ? item.num : null;
        }

        pendingSensitiveData.set(sensitiveId, record);

        // Send notification to user in the chat. Use the session
        // resolveShareTarget already vetted — it guaranteed one of these two
        // channels exists, which is what makes the `notified` field below
        // true rather than merely hopeful.
        const verb = download === true ? 'Download' : 'View';
        if (activeSession && activeSession.sendCallback) {
          activeSession.sendCallback(record.requireApproval
            ? `🔐 Secure data: ${label} — view it with Face ID on its card in the tracker${record.itemNum ? ` (#${record.itemNum})` : ''}, in the Matron app.`
            : `🔐 Secure data: ${label} — ${verb}: ${link}`);
        }

        // Schedule cleanup after expiry
        setTimeout(() => {
          pendingSensitiveData.delete(sensitiveId);
          // A one-time card closed when it was viewed; a multi-use one stays
          // open until now.
          if (record.itemId && (!record.viewed || record.oneTime === false)) {
            itemsClient.close(record.itemId, record.viewed
              ? { resolution: 'done', comment: 'Expired. It was viewed with Face ID.' }
              : { resolution: 'cancelled', comment: 'Expired before it was viewed.' }).catch(() => {});
          }
          debug(`Cleaned up expired sensitive data: ${sensitiveId}`);
        }, ttlSeconds * 1000);

        // Face ID is on but the account has no approval key: the link above
        // went out plainly, so tell the person a key would put Face ID in
        // front of it. After the share, never awaited, never failing it.
        if (needsApproval === false && convoId && process.env.MATRON_SENSITIVE_FACE_ID === '1') {
          approvalKeyNotice.maybeFile({ convoId, label, oneTime: record.oneTime }).catch(() => {});
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          url: record.requireApproval ? null : link,
          expiresAt: new Date(expiresAt).toISOString(),
          ...(record.requireApproval ? { face_id: true, item_id: record.itemId, item_num: record.itemNum } : {}),
          // Which chat the courtesy notification was posted in — callers
          // should surface this so a wrong-but-live room is caught at once.
          notified: target.description,
        }));
        return;
      }

      // POST /sensitive/:id/reveal {approval} — the viewer's one way to the
      // value. A Face ID share needs the app's signed View tap, checked here
      // (lib/sensitive-view.js); any other share ignores `approval`.
      const sensitiveRevealMatch = url.pathname.match(/^\/sensitive\/([^/]+)\/reveal$/);
      if (sensitiveRevealMatch) {
        const sensitiveId = sensitiveRevealMatch[1];
        const answer = (r) => { res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.body)); };
        const before = sensitiveState(sensitiveId);
        if (before) return answer(before);
        const s = pendingSensitiveData.get(sensitiveId);
        let keyId = null;
        if (s.requireApproval) {
          if (data.approval === undefined || data.approval === null) {
            return answer({ status: 403, body: { error: 'This secret opens only in the Matron app, with Face ID or Touch ID', code: 'approval_required' } });
          }
          const verdict = await sensitiveView.check(data.approval, s);
          if (!verdict.ok) {
            console.warn(`[sensitive-view] refused a view of ${sensitiveId}: ${verdict.reason}`);
            return answer({ status: 403, body: { error: 'The Face ID approval did not check out on this box', code: 'approval_refused', reason: verdict.reason } });
          }
          keyId = verdict.keyId;
        }
        // Taken after the await: a second request may have won the race,
        // and takeSensitive checks again.
        const r = takeSensitive(sensitiveId, { approved: true });
        answer(r);
        if (r.status === 200 && s.itemId && s.oneTime !== false) {
          itemsClient.close(s.itemId, { resolution: 'done', comment: `Viewed with Face ID (key ${String(keyId || '').slice(0, 8)}).` }).catch(() => {});
        }
        return;
      }

      if (url.pathname === '/send') {
        const { roomId, message } = data;
        if (!roomId || !message) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'roomId and message required' }));
          return;
        }
        const session = sessions.get(roomId);
        if (!session || !session.alive) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No active session for this room' }));
          return;
        }
        sendTextToSession(session, message);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));

      } else if (url.pathname === '/interrupt') {
        const { roomId } = data;
        if (!roomId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'roomId required' }));
          return;
        }
        const session = sessions.get(roomId);
        if (!session || !session.alive) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No active session for this room' }));
          return;
        }
        // Same compact-first split as every other flush path (see
        // flushPendingSessionQueue): a leading /compact goes out alone even
        // though this endpoint asked for the whole queue.
        const queue = session.queuedMessages || [];
        const notifications = session.queueNotifications || [];
        const batchSize = compactBatchSize(queue);
        const queued = queue.slice(0, batchSize);
        const deferred = queue.slice(batchSize);
        const releaseSnapshot = snapshotQueuedReleaseBatch(session, queued);
        session.queuedMessages = deferred.length ? deferred : null;
        let sent = true;
        if (queued.length > 0) {
          const notice = queueFlushNotice('sendNow', {
            queued: queued.length,
            deferred: deferred.length,
            deferredBy: batchDeferralReason(queued, deferred),
            summary: formatQueueSummary(queued),
          });
          if (session.sendCallback) {
            session.sendCallback(notice.plain, noticeOptions('queue', notice.plain, { queueEvent: 'sending', queueCount: queued.length }));
          }
          sent = flushQueue(session, queued, releaseSnapshot);
          if (sent === true) session.queueNotifications = notifications.slice(batchSize);
        }
        if (sent === true) {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, flushed: queued.length }));
        } else {
          const retained = Array.isArray(session.queuedMessages)
            ? session.queuedMessages.length
            : queued.length;
          res.writeHead(409);
          res.end(JSON.stringify({ ok: false, flushed: 0, retained }));
        }


      } else if (url.pathname === '/cancel-queued') {
        const { roomId, index } = data;
        if (!roomId || typeof index !== 'number') {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'roomId and index required' }));
          return;
        }
        const session = sessions.get(roomId);
        if (!session || !session.alive) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No active session for this room' }));
          return;
        }
        const queue = session.queuedMessages;
        if (!queue || index < 0 || index >= queue.length || isBridgeOrigin(queue[Math.trunc(index)])) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No queued message at that index' }));
          return;
        }
        // Preserve Array#splice's historical coercion for numeric indexes
        // while resolving the exact slot it will remove to a stable id.
        const queueIndex = Math.trunc(index);
        const notifs = session.queueNotifications || [];
        const itemId = notifs[queueIndex]?.id;
        const convoId = journalConvoIdFor(session);
        const releaseEntry = itemId
          ? journalInputConsumer.queueRelease.listLive(convoId)
            .find(entry => entry.itemId === itemId)
          : null;
        const cancelled = releaseEntry
          ? cancelQueuedItem(session, {
              itemId,
              promptId: releaseEntry.promptId,
              convoId,
              queueRelease: journalInputConsumer.queueRelease,
              emitRelease,
            })
          : false;
        if (!cancelled) {
          // Legacy queue entries have no durable item id. Preserve their
          // positional cancellation behavior while keeping both arrays in
          // lockstep.
          const [removed] = queue.splice(queueIndex, 1);
          runQueuedCleanup(removed);
          if (queueIndex < notifs.length) notifs.splice(queueIndex, 1);
        }
        const remaining = countUserQueued(session);
        if (queue.length === 0) session.queuedMessages = null;
        if (session.sendCallback) {
          const msg = remaining === 0
            ? '✕ Cancelled queued message (queue empty)'
            : `✕ Cancelled queued message (${remaining} remaining)`;
          session.sendCallback(msg);
        }
        // The cancelled message may have been held for editing, blocking
        // the rest while the agent sat idle.
        if (queue.length > 0) queueEditHoldReleased(session);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, remaining }));

      } else if (url.pathname === '/message') {
        const { roomId, text } = data;
        if (!roomId || !text) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'roomId and text required' }));
          return;
        }
        sendToRoom(roomId, text).then(() => {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true }));
        }).catch(err => {
          res.writeHead(500);
          res.end(JSON.stringify({ error: err.message }));
        });

      } else if (url.pathname === '/compact-start') {
        // PreCompact hook notifies us that compaction is about to begin
        const { session_id } = data;
        let target = null;
        if (session_id) {
          for (const [, s] of sessions) {
            if (s.claudeSessionId === session_id && s.alive) { target = s; break; }
          }
        }
        if (target) {
          // Cooldown: don't send compaction messages more than once per 60s
          const now = Date.now();
          const COMPACT_COOLDOWN_MS = 60_000;
          if (!target.lastCompactStartNotify || (now - target.lastCompactStartNotify) > COMPACT_COOLDOWN_MS) {
            target.lastCompactStartNotify = now;
            if (target.sendCallback) {
              const text = plain('compactStart') ?? '🗜️ Compacting context — summarizing conversation history…';
              target.sendCallback(text, noticeOptions('compact', text, {
                compactEvent: 'compacting', summary: splitLeadingIcon(text).rest,
              }));
            }
          } else {
            debug('Suppressed compaction start notice (cooldown, last=%dms ago)', now - target.lastCompactStartNotify);
          }
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));

      } else if (url.pathname === '/turn-end') {
        // Stop hook (hooks/stop-notify.sh) — fires when an assistant turn
        // completes. Used in interactive mode to clear typing indicators and
        // flush response state in lieu of the stream-json `result` event.
        const { session_id } = data;
        debug(`[IV] /turn-end hit, session_id=${session_id}`);
        let target = null;
        if (session_id) {
          for (const [, s] of sessions) {
            if (s.claudeSessionId === session_id && s.alive) { target = s; break; }
          }
        }
        debug(`[IV] /turn-end target found=${!!target} buf="${target?.responseBuffer?.slice(0,60) || ''}"`);
        if (target) {
          // Drain the transcript tail synchronously so any assistant event
          // written just before the Stop hook is processed (and the
          // response buffer populated) before onTurnEnd flushes.
          if (target.iv && typeof target.iv.drainTranscript === 'function') {
            try { target.iv.drainTranscript(); } catch (e) { debug('drainTranscript threw:', e?.message); }
          }
          if (typeof target.onTurnEnd === 'function') {
            try { target.onTurnEnd(); } catch (e) { debug('onTurnEnd handler threw:', e?.message); }
          }
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));

      } else if (url.pathname === '/sessions') {
        const list = [];
        for (const [roomId, session] of sessions) {
          list.push({
            roomId,
            alive: session.alive,
            busy: session.busy,
            workdir: session.workdir,
            claudeSessionId: session.claudeSessionId,
            uptime: Math.round((Date.now() - session.startedAt) / 1000),
          });
        }
        res.writeHead(200);
        res.end(JSON.stringify(list));

      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    } catch (e) {
      respondApiError(res, e);
    }
  }));
});

apiServer.listen(API_PORT, '127.0.0.1', () => {
  console.log(`Local API listening on 127.0.0.1:${API_PORT}`);
  peopleChats.startupSweep();
  publishOperatorToken();
});

function hydrateAgentState(session, persisted, fromAgent = otherAgent(session.agent)) {
  const history = Array.isArray(session.chatHistory) ? session.chatHistory : [];
  const state = getPersistedAgentState(persisted, session.agent, history.length);
  const cursor = normalizeHistoryCursor(state.historyCursor, history.length);
  session._agentHistoryCursor = cursor;
  session.totalUsage = { ...session.totalUsage, ...state.totalUsage };
  session.turnCount = state.turnCount;
  if (session.agent === AGENT_CODEX && session.codex) session.codex.effort = state.effort || null;
  session._pendingAgentHandoff = null;
  if (cursor < history.length) {
    session._pendingAgentHandoff = buildAgentHandoffPrompt({
      fromAgent,
      toAgent: session.agent,
      history,
      startIndex: cursor,
      summary: session.pinnedSummaryText,
      workdir: session.workdir,
    });
  }
  return state;
}

async function switchAgentSession(roomId, targetAgent, { sendReply }) {
  const existing = sessions.get(roomId);
  const decision = canSwitchAgent(existing, targetAgent, {
    hasInflightMedia: mediaGateActive(existing),
  });
  if (!decision.ok) {
    await sendReply(decision.message);
    return null;
  }

  const target = decision.target;
  const persisted = getPersistedSession(roomId) || {};
  const history = Array.isArray(existing.chatHistory) ? existing.chatHistory : [];
  const sourceCursor = Number.isFinite(existing._agentHistoryCursor)
    ? existing._agentHistoryCursor
    : history.length;
  const sourceState = snapshotAgentState(existing, sourceCursor);
  const targetState = getPersistedAgentState(persisted, target, history.length);
  const agentSessions = mergeAgentStates(persisted.agentSessions, {
    [existing.agent]: sourceState,
    [target]: targetState,
  });

  if (targetState.sessionId) {
    const conflict = [...sessions.entries()].find(([otherRoomId, session]) =>
      otherRoomId !== roomId && session.alive && session.claudeSessionId === targetState.sessionId);
    if (conflict) {
      await sendReply(
        `${agentLabel(target)} session ${targetState.sessionId.slice(0, 8)}… is active in another conversation. Stop it there before switching.`,
      );
      return null;
    }
  }

  const removedWorktree = worktreeService.removedFor(existing.workdir);
  if (removedWorktree) {
    await sendReply(new WorktreeRemovedError(removedWorktree).message);
    return null;
  }

  const stableConvoId = journalConvoIdFor(existing) || persisted.journalConvoId || randomUUID();
  const targetOptions = {
    agent: target,
    // null is an explicit provider-local default and prevents createSession
    // from falling back to the outgoing provider's legacy top-level model.
    model: targetState.model,
    mcpExtras: targetState.mcpExtras,
    journalConvoId: stableConvoId,
    ...(target === AGENT_CLAUDE
      ? { interactive: targetState.interactiveMode ?? INTERACTIVE_MODE }
      : {}),
  };

  // Construct the incoming provider before tearing down the outgoing one so
  // a synchronous spawn/configuration failure leaves the current session
  // usable. The new process receives no prompt until the user sends again.
  let next;
  try {
    next = createSession(roomId, existing.workdir, targetState.sessionId, targetOptions);
  } catch (error) {
    sessions.set(roomId, existing);
    await sendReply(`Could not switch to ${agentLabel(target)}: ${error.message}`);
    return null;
  }

  journalStreamClear(existing);
  killSession(existing);

  next.originRoomId = existing.originRoomId;
  next.firstMessageCaptured = true;
  next.sendCallback = existing.sendCallback;
  next.sendButtonMessage = existing.sendButtonMessage;
  next.showWorking = existing.showWorking;
  next.showBashOutput = existing.showBashOutput;
  next.chatHistory = history;
  next.pinnedSummaryText = existing.pinnedSummaryText;
  next.pinnedSummaryEventId = existing.pinnedSummaryEventId;
  next.lastSummaryMsgCount = existing.lastSummaryMsgCount || 0;
  next._llmTitleEarned = existing._llmTitleEarned;
  next.lastRosterText = existing.lastRosterText || '';
  next.journalConvoId = stableConvoId;
  next._journalBuffer = existing._journalBuffer;
  next._journalTitleHint = existing._journalTitleHint;
  next._journalState = existing._journalState;
  next._journalActivityState = existing._journalActivityState;
  next._journalConvoEstablished = existing._journalConvoEstablished;
  settleHarnessTurnOnReplace(existing, next);
  next._agentSessions = agentSessions;
  hydrateAgentState(next, { ...persisted, agentSessions }, existing.agent);
  if (targetState.sessionId) enterResumeHold(next);

  persistSession(roomId, next.claudeSessionId, next.workdir, next.originRoomId, {
    agent: target,
    agentSessions,
    journalConvoId: stableConvoId,
    chatHistory: history,
    pinnedSummaryText: next.pinnedSummaryText || '',
    pinnedSummaryEventId: next.pinnedSummaryEventId || null,
    lastSummaryMsgCount: next.lastSummaryMsgCount || 0,
    lastRosterText: next.lastRosterText || '',
    model: next.currentModel || null,
    interactiveMode: target === AGENT_CLAUDE ? !!next.iv : undefined,
    mcpExtras: next.mcpExtras,
    totalUsage: next.totalUsage,
    turnCount: next.turnCount,
  });

  const nativeState = targetState.sessionId
    ? `Resumed its previous native session ${targetState.sessionId.slice(0, 8)}….`
    : 'A native session will be created with your next message.';
  const handoffState = next._pendingAgentHandoff
    ? ` ${next._pendingAgentHandoff.toIndex - next._pendingAgentHandoff.fromIndex} unseen transcript message${next._pendingAgentHandoff.toIndex - next._pendingAgentHandoff.fromIndex === 1 ? '' : 's'} will be handed over with that message.`
    : '';
  await sendReply(`Switched from ${agentLabel(existing.agent)} to ${agentLabel(target)}. ${nativeState}${handoffState}`);
  return next;
}

// A committed effort write, saved for the next resume (persistSession reads
// the live level).
function persistEffortLevel(session) {
  if (!session?.roomId || sessions.get(session.roomId) !== session) return;
  persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId);
  // A committed write ends an /effort-from-print flow: back to print mode,
  // and the "for new chats too?" card follows that switch's notice.
  if (session._effortFlowReturnToPrint) scheduleEffortFlowReturn(session, LOGIN_RETURN_TO_PRINT_DELAY_MS);
  else maybeOfferEffortDefault(session.roomId, trackedEffort(session));
}

// "Use X for new chats too?" (lib/user-defaults.js). Offered after a
// PERSON's change applies — their !model / !effort or a picker tap — never
// after the Coordinator's or a restart's. No answer means No: the change
// stays with this chat. Model offers follow applyModelSwitch directly;
// effort commits later (a confirmation, a settle, the print flow's return),
// so a person's request is noted per room and matched against the level
// that commits. Claude only.
const EFFORT_OFFER_TTL_MS = 30 * 60 * 1000;
const effortDefaultOffers = new Map(); // roomId -> { level, at }
function noteEffortDefaultOffer(roomId, arg) {
  effortDefaultOffers.set(roomId, { level: normalizeEffortArg(arg), at: Date.now() });
}
function maybeOfferEffortDefault(roomId, level) {
  const noted = effortDefaultOffers.get(roomId);
  if (!noted || !level || noted.level !== level) return;
  effortDefaultOffers.delete(roomId);
  if (Date.now() - noted.at > EFFORT_OFFER_TTL_MS) return;
  offerDefault(roomId, 'effort', level);
}
function offerDefault(roomId, kind, value) {
  const session = sessions.get(roomId);
  if (!JOURNAL_ENABLED || !session || session.agent === AGENT_CODEX) return;
  const offer = defaultOfferFor(kind, value, kind === 'effort' ? defaultEffortNow() : defaultModelNow());
  if (!offer) return;
  Promise.resolve(sendButtonMessage(roomId, offer.question, offer.buttons, 'pick_one')).catch(() => {});
}
// The card's Yes/No tap (picker kind `defaults`). Yes writes the user's
// default through the journal (PUT /defaults); every bridge then hears
// the `defaults` frame. No just acknowledges.
async function saveDefaultFromButton(session, choice, sendReply) {
  if (!choice.save) {
    sendReply(defaultDeclinedText());
    return;
  }
  const r = await userDefaults.save(choice.kind === 'effort'
    ? { default_effort: choice.value }
    : { default_model: choice.value });
  sendReply(r.ok
    ? defaultSavedText(choice.kind, choice.value)
    : `Couldn't save the default (${r.reason || 'journal unreachable'}). You can set it in Settings.`);
}

// The /effort-from-print loop's close, modelled on the /login return in
// handleInteractiveScreenUpdate: the bridge borrowed interactive mode only to
// type `/effort <level>`, so it owes the switch back. Runs a short delay
// after the write commits (so the TUI paints its idle screen and
// planModeSwitch doesn't refuse), or after EFFORT_FLOW_RETURN_TIMEOUT_MS when
// the write never settles (a declined or unanswered confirmation) — then the
// effort is unchanged, and the notice says so. The return recreate carries
// the committed level via chosenEffort in recreateSession.
// Unlike the one-shot /login return, a refused switch (a turn running, the
// TUI still resuming, a prompt open) retries quietly every
// EFFORT_FLOW_RETRY_MS, and only after EFFORT_FLOW_RETRY_LIMIT tries does
// applyModeSwitch tell the user to type /mode print. The flag is cleared only
// on an actual switch; one pending timer per session, each schedule
// replacing the last.
const EFFORT_FLOW_RETURN_TIMEOUT_MS = 30000;
const EFFORT_FLOW_RETRY_MS = 10000;
const EFFORT_FLOW_RETRY_LIMIT = 360;

// The `/effort <level>` of a flow has reached the TUI: accept its
// confirmation on the user's behalf (they asked for this level in so many
// words) and arm the timeout return in case the write never settles.
function armEffortFlowWrite(session) {
  armEffortAutoConfirm(session, session._effortFlowReturnToPrint);
  scheduleEffortFlowReturn(session, EFFORT_FLOW_RETURN_TIMEOUT_MS);
}

function scheduleEffortFlowReturn(session, delayMs, attempt = 0) {
  if (session._effortFlowReturnTimer) clearTimeout(session._effortFlowReturnTimer);
  const roomId = session.roomId;
  const level = session._effortFlowReturnToPrint;
  const t = setTimeout(() => {
    session._effortFlowReturnTimer = null;
    // Whatever session holds the room NOW: the iv auto-restart path copies
    // the flag onto its replacement (see shouldRunAccountFlowReturn).
    const current = sessions.get(roomId);
    if (!shouldRunEffortFlowReturn(current) || current._effortFlowReturnToPrint !== level) return;
    if (!planModeSwitch(current, false).ok && attempt < EFFORT_FLOW_RETRY_LIMIT) {
      scheduleEffortFlowReturn(current, EFFORT_FLOW_RETRY_MS, attempt + 1);
      return;
    }
    const sendReply = current.sendCallback || (() => {});
    // A committed write, not a launch default that happens to match: the
    // implied Opus default on a replacement process proves nothing.
    const applied = chosenEffort(current) === level;
    const switched = applyModeSwitch(roomId, current, false, {
      sendReply,
      announcement: applied
        ? `✅ Effort set to ${effortLabel(level)} — back to normal mode.`
        : `Effort change to ${effortLabel(level)} didn't go through — back to normal mode, effort unchanged.`,
      refusalAnnouncement: `${applied ? `Effort set to ${effortLabel(level)}` : 'The effort change finished'}, but I couldn't switch back to non-interactive mode automatically — type /mode print when ready.`,
    });
    if (switched) current._effortFlowReturnToPrint = null;
    if (applied) maybeOfferEffortDefault(roomId, level);
    // The hold coalesced room messages into the roomId-keyed inbox, and the
    // recreate only flushes queuedMessages: drain the inbox at the shared
    // gate on whichever session now holds the room (it waits if the queue
    // flush just started a turn). With no switch the timer is gone, so the
    // hold is over on `current` too.
    const holder = sessions.get(roomId);
    if (holder?.alive) maybeFlushRoomDelivery(holder);
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
  session._effortFlowReturnTimer = t;
}

// Drive an /effort write and record it as PENDING for the status frame's
// `effort` field. The record is taken only when switchEffortInSession reports
// the write actually reached the PTY, so a refused or failed write never
// shows up as the session's effort. Every path that writes /effort goes
// through here (the !effort command and the effort: picker button) — see
// lib/effort-tracker.js for what turns a pending write into a published one.
function switchEffortAndTrack(session, arg, send) {
  if (session.agent === AGENT_CODEX) {
    const level = String(arg || '').toLowerCase();
    const options = codexSessionOptions(session);
    if (!options.effortLevels.some(o => o.value === level)) {
      send(`Unknown effort for this Codex model. Options: ${options.effortLevels.map(o => o.value).join(', ')}.`);
      return false;
    }
    session.codex.effort = level === 'default' ? null : level;
    session._codexObservedEffort = null;
    persistSession(session.roomId, session.claudeSessionId, session.workdir, session.originRoomId);
    journalStatus(session);
    send(`Codex effort set to ${level}; it will apply on the next turn.`);
    return true;
  }
  const written = switchEffortInSession(session, arg, send);
  if (written) {
    noteEffortWrite(session, arg);
    guardEffortDefault(session);
    scheduleEffortSettle(session);
  }
  return written;
}

// Claude Code's `/effort` also saves the level as the default for new
// sessions in settings.json; the bridge types it for ONE chat (which keeps
// its level as --effort on every restart), so the saved default is put back
// once this write settles — committed, declined, or the session replaced or
// gone. See lib/claude-effort-default.js.
function guardEffortDefault(session) {
  if (session.agent === AGENT_CODEX) return;
  const roomId = session.roomId;
  effortDefaultGuard.acquire(() => sessions.get(roomId) !== session || !session.alive
    || (!session._effort?.pending && !session._effort?.awaitingConfirm));
}

// An /effort typed into an idle session that applies silently (no
// confirmation) never sees the idle transition noteEffortIdle settles on —
// the session never left idle, and journalActivity dedupes the repeat. So a
// short while after the write, settle it here if no confirmation armed it
// and the session is still idle; a busy one is left to its turn's end.
const EFFORT_SETTLE_MS = 5000;
// One timer per session, re-armed by each write, and tied to the level it
// was armed for: a newer write gets its own full window rather than
// inheriting what is left of an older one.
function scheduleEffortSettle(session) {
  if (session._effortSettleTimer) clearTimeout(session._effortSettleTimer);
  const level = session._effort?.pending ?? null;
  const t = setTimeout(() => {
    session._effortSettleTimer = null;
    if (sessions.get(session.roomId) !== session || !session.alive) return;
    if (!level || session._effort?.pending !== level) return;
    if (session.busy || session.pendingInteractivePrompt) return;
    if (noteEffortIdle(session)) {
      persistEffortLevel(session);
      journalStatus(session);
    }
  }, EFFORT_SETTLE_MS);
  if (typeof t.unref === 'function') t.unref();
  session._effortSettleTimer = t;
}

// Apply a /model switch for either mode. Interactive sessions type /model into
// the live TUI (immediate); print sessions restart the claude -p process with
// --model <alias> --resume (history preserved). Used by the !model command and
// the model: picker button.
// explicit:false is the Coordinator's default-model switch (spec 2026-09-23
// §2e): same path, but persisted as modelExplicit:false so a later
// assignment may change it again.
// offer:true (a person's !model or picker tap) follows an applied switch
// with the "use it for new chats too?" card (offerDefault).
function applyModelSwitch(roomId, session, arg, { sendReply, explicit = true, offer = false }) {
  if (session.agent === AGENT_CODEX) {
    if (session.busy) {
      sendReply('Finish or interrupt the current Codex turn before switching models.');
      return false;
    }
    const requested = String(arg || '').trim();
    if (!requested || /\s/.test(requested)) {
      sendReply('Usage: /model <model-id> (or /model default)');
      return false;
    }
    const model = requested.toLowerCase() === 'default' ? null : requested;
    const refusal = restrictedModelRefusal(model, { coordinator: session.coordinator === true, appServer: CODEX_APP_SERVER });
    if (refusal) {
      sendReply(refusal);
      return false;
    }
    session.currentModel = model;
    session.codex.model = model;
    session._codexObservedModel = null;
    session._codexObservedEffort = null;
    const efforts = codexSessionOptions(session).effortLevels;
    if (session.codex.effort && !efforts.some(e => e.value === session.codex.effort)) session.codex.effort = null;
    journalStatus(session);
    persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId,
      { model, ...(explicit ? explicitModelFlag(model) : { modelExplicit: false }) });
    sendReply(model
      ? `Codex model set to ${model}; it will apply on the next turn.`
      : 'Codex model reset to the local config default; it will apply on the next turn.');
    return true;
  }
  if (session.iv) {
    // Interactive: type /model into the live TUI. The MODEL is not persisted
    // by design — the pick applies to the live session only (spec non-goal);
    // a restart falls back to the persisted/default model. Whether a person
    // picked it is persisted, so a later Coordinator assignment leaves it
    // alone. The Coordinator's own switch does persist the model, so its
    // next spawn stays on it.
    const switched = switchModelInSession(session, arg, sendReply);
    if (switched) {
      // A person's pick replaces any Coordinator model still pending on the
      // session: a later restart must carry what they chose.
      if (explicit) session._coordinatorModel = null;
      // An ACCEPTED switch away from the exhausted model lifts a usage-limit
      // stall (a refused one must not); if the new model is out of allowance
      // too, its next record re-flags it. Published so the roster clears.
      session._stall = null;
      session._modelAlias = normalizeModelArg(arg);
      bringAutoResumeForward(session);
      persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId, {
        ...(explicit ? explicitModelFlag(arg) : { modelExplicit: false }),
        ...(explicit ? {} : { model: normalizeModelArg(arg) }),
      });
      journalStatus(session);
      if (offer) offerDefault(roomId, 'model', arg);
    }
    return switched;
  }
  const decision = planPrintModelSwitch(session, arg, {
    hasInflightMedia: mediaGateActive(session),
  });
  if (decision.defer) {
    // Mid-turn: park the switch on the shared deferred-command stash (see
    // dispatchDeferredCommand). The turn-end seam replays `!model <alias>`
    // BEFORE the queue flush; the replay lands back here with busy clear,
    // recreates the session with the new model, and the carried queue then
    // flushes on the replacement — compact still first — so the switch
    // applies ahead of every queued message. One slot: a parked /restart is
    // replaced with a notice, same as the /login parked-slash convention.
    const previousParked = session._deferredCommandText;
    // The Coordinator parks `!restart --force` on a busy session it could
    // not respawn (journalOnCoordinator). A model switch restarts the
    // session anyway, so replacing that one is not news to the user, who
    // never asked for a /restart.
    const parkedByCoordinator = !!session._coordinatorPending && previousParked === '!restart --force';
    session._deferredCommandText = `!model ${decision.normalized}${explicit ? '' : ' --implicit'}${explicit && !offer ? ' --no-offer' : ''}`;
    if (previousParked === session._deferredCommandText) {
      sendReply(`🧠 /model ${decision.normalized} is already queued — it will apply as soon as this turn finishes.`);
    } else if (previousParked && !parkedByCoordinator) {
      sendReply(`${decision.message.replace(/\.$/, '')} (replacing the queued /${previousParked.slice(1).split(' ')[0]}).`);
    } else {
      sendReply(decision.message);
    }
    return true;
  }
  if (!decision.ok) {
    sendReply(decision.message);
    return false;
  }
  sendReply(decision.message);
  // Accepted: the stall lifts with the model (see the interactive branch);
  // persisted as null here so the recreated session resumes unstalled and
  // its spawn frame clears the roster.
  session._stall = null;
  bringAutoResumeForward(session);
  persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId,
    { model: decision.normalized, ...(explicit ? explicitModelFlag(decision.normalized) : { modelExplicit: false }) });
  const next = recreateSession(roomId, { model: decision.normalized }, { sendReply });
  if (next) next.currentModel = decision.normalized;
  if (next && offer) offerDefault(roomId, 'model', decision.normalized);
  return true;
}

// A person's /effort <level> on a print-mode Claude session, on the /login
// pattern (see the '!login' case): switch to interactive, park `/effort
// <level>` on _postReadySlashCommand for the resume-ready watcher to type,
// and mark the session so it returns to print once the write commits
// (scheduleEffortFlowReturn). Mid-turn it parks `!effort <level>` on the
// deferred-command stash instead, replayed at turn end before the queue
// flushes.
function applyPrintEffortSwitch(roomId, session, arg, { sendReply }) {
  const decision = planPrintEffortSwitch(session, arg);
  if (decision.defer) {
    const previousParked = session._deferredCommandText;
    session._deferredCommandText = `!effort ${decision.normalized}`;
    if (previousParked && previousParked !== session._deferredCommandText) {
      sendReply(`${decision.message.replace(/\.$/, '')} (replacing the queued /${previousParked.slice(1).split(' ')[0]}).`);
    } else {
      sendReply(decision.message);
    }
    return true;
  }
  if (!decision.ok) {
    sendReply(decision.message);
    return false;
  }
  const next = applyModeSwitch(roomId, session, true, { sendReply, announcement: decision.message });
  if (!next) return false;
  next._postReadySlashCommand = `/effort ${decision.normalized}`;
  next._effortFlowReturnToPrint = decision.normalized;
  return true;
}

// Apply a /mode switch (interactive <-> print) for a room: gate via
// planModeSwitch, then persist the choice and restart the session in the new
// mode (same session id, history preserved). Used by the !mode command and the
// mode: toggle button.
function applyModeSwitch(roomId, session, wantInteractive, { sendReply, announcement, refusalAnnouncement }) {
  if (session.agent === AGENT_CODEX) {
    sendReply('Interactive Codex mode is not part of this first integration.');
    return;
  }
  const decision = planModeSwitch(session, wantInteractive, {
    hasInflightMedia: mediaGateActive(session),
  });
  if (!decision.ok) {
    // `refusalAnnouncement` replaces planModeSwitch's message for flows the
    // user didn't initiate as a mode switch (the /login auto-return): a bare
    // "finish the current turn before switching modes" is baffling there,
    // and sending both lines double-messaged the user (Bugbot, PR #162).
    sendReply(refusalAnnouncement || decision.message);
    return null;
  }
  // `announcement` replaces the generic "Switching to … mode" line on SUCCESS
  // only. Used by flows where the switch is an implementation detail the user
  // didn't ask for (/login//logout from print mode) to say what's actually
  // happening instead of narrating the mechanics.
  sendReply(announcement || decision.message);
  persistSession(roomId, session.claudeSessionId, session.workdir, session.originRoomId, { interactiveMode: wantInteractive });
  // Return the replacement session so callers can park follow-up work on it
  // (the /login-from-print flow tags _postReadySlashCommand).
  const next = recreateSession(roomId, { interactive: wantInteractive }, { sendReply });
  // The interactive spawn failed and createSession fell back to print (it has
  // already told the room why). Nothing may be parked on a print session: a
  // parked slash would never be typed, and an /effort return-to-print mark
  // would hold the room's input until its timer gave up. Same answer as a
  // refusal, so /login and /effort callers park nothing.
  if (wantInteractive && next && !next.iv) return null;
  return next;
}

// Tear down a room's live session and re-spawn it resuming the SAME claude
// session id, applying `overrides` ({ model, interactive, mcpExtras }) to the
// new createSession options. Carries user-visible state (queue, per-room
// toggles, chat history) across the swap. Returns the new session, or null if
// the room has no live session. Shared by /restart, /model (print) and /mode.
function recreateSession(roomId, overrides, { sendReply }) {
  const existing = sessions.get(roomId);
  if (!existing) return null;
  // Recheck at teardown, including attachments arriving during a reply await.
  if (mediaGateActive(existing)) {
    sendReply(INFLIGHT_MEDIA_REPLACE_REFUSAL);
    return null;
  }
  // Refuse before anything is killed: the old session stays as it is.
  const removedWorktree = worktreeRemovedFor(existing.workdir);
  if (removedWorktree) {
    sendReply(worktreeRemovedMessage(removedWorktree));
    return null;
  }
  const sessionId = existing.claudeSessionId;
  // PR #151's pre-init resume gate, extended to this shared teardown path:
  // --resume only a session Claude actually persisted (confirmed on init,
  // session._sessionConfirmed). !restart, and now /mode and /login too, can
  // all arrive here with an unconfirmed print session — planModeSwitch used to
  // refuse those, until refusing them turned out to be what made /login
  // impossible on a box that was not logged in. Resuming one would --resume an
  // id Claude never wrote, which fails ("No conversation found") and terminates
  // the conversation. Respawn with the SAME id via --session-id (presetSessionId
  // below) instead, keeping the convo/journal identity for a clean fresh
  // spawn. Print-mode Claude only: iv sessions confirm via camel-case
  // transcript records and Codex never sets the flag, so gating either would
  // wrongly force every recreate onto a fresh spawn and lose history.
  const preInitPrint = existing.agent === AGENT_CLAUDE && !existing.iv && !existing._sessionConfirmed;
  const workdir = existing.workdir;
  const originRoomId = existing.originRoomId;
  sessions.delete(roomId);
  // Retire any open streaming overlay on the outgoing session now — by its own
  // ref and claudeSessionId — before the swap. Otherwise a final buffered
  // `result` from the dying process arms the durable ref on THIS (old) session
  // while sendToRoom reads it back from sessions.get(roomId), which is already
  // the new session, so the durable publish drops message_ref and the overlay
  // retires only via the fallback path. journalStreamClear also nulls
  // _journalDurableRef, so a late flush on the old session can't carry a stale
  // ref onto the new session's journal. No-op when nothing was streaming.
  journalStreamClear(existing);
  killSession(existing, 'SIGTERM', { preserveQueue: true });
  const next = createSession(roomId, workdir, preInitPrint ? null : sessionId, {
    agent: existing.agent,
    mcpExtras: existing.mcpExtras,
    // Carry the live --bypass/--auto choice across the swap (same rationale
    // as mcpExtras: it may not be persisted yet). An explicit override from
    // the caller still wins via the ...overrides spread below.
    ...(typeof existing.bypassMode === 'boolean' ? { bypass: existing.bypassMode } : {}),
    journalConvoId: existing.journalConvoId,
    // Carry the good title across the swap so the re-seed adopts it instead of
    // clobbering it with the repo basename (title-revert bug).
    journalTitleHint: existing._journalTitleHint,
    presetSessionId: preInitPrint ? sessionId : undefined,
    // Preserve the currently-active model across the swap. An in-TUI /model
    // pick updates currentModel but isn't persisted (by design), so without
    // this a /mode toggle or /restart would resume on the stale persisted/
    // default model. An explicit override (e.g. /model in print mode) still
    // wins via the spread below.
    // Codex null means "use its config default" and must remain explicit;
    // falling back to persisted.model can otherwise pick up Claude's model.
    // Claude keeps the historical undefined fallback for a not-yet-observed
    // live model so its persisted selection survives a TUI restart.
    // A Coordinator model still pending on the session (journalOnCoordinator
    // could not respawn it) beats the live model, which in iv mode keeps
    // reading as the old one — see recreateSpawnModel.
    // The started-with alias beats the transcript id (which never carries
    // [1m]) so a recreate keeps a 1M session's window.
    model: recreateSpawnModel({ agent: existing.agent, currentModel: existing._modelAlias || existing.currentModel, pendingModel: existing._coordinatorModel }),
    // The live Claude effort rides the swap as the replacement's --effort
    // (a committed /effort is not on disk until the next persist). Unknown
    // leaves it to the persisted level, as does the implied Opus default,
    // which the replacement works out again for its own model.
    ...(existing.agent === AGENT_CLAUDE && chosenEffort(existing) ? { effort: chosenEffort(existing) } : {}),
    ...overrides,
  });
  next.sendCallback = sendReply;
  next.sendButtonMessage = (prompt, buttons, mode, payload) =>
    sendButtonMessage(roomId, prompt, buttons, mode, payload);
  next.originRoomId = originRoomId;
  next.firstMessageCaptured = existing.firstMessageCaptured;
  next.queuedMessages = existing.queuedMessages;
  next.queueNotifications = existing.queueNotifications;
  // The replacement now owns delivery, even if it swaps the array on flush.
  if (CLAUDE_STEER_ENABLED) existing._queueTransferred = true;
  next._codexUncertainSteer = existing._codexUncertainSteer;
  journalInputConsumer.queueRelease.carryForward(
    journalConvoIdFor(existing),
    journalConvoIdFor(next),
  );
  next.showWorking = existing.showWorking;
  next.showBashOutput = existing.showBashOutput;
  next.chatHistory = existing.chatHistory;
  next.pinnedSummaryText = existing.pinnedSummaryText;
  next.pinnedSummaryEventId = existing.pinnedSummaryEventId;
  next.lastSummaryMsgCount = existing.lastSummaryMsgCount || 0;
  next._llmTitleEarned = existing._llmTitleEarned;
  next.lastRosterText = existing.lastRosterText || '';
  next._agentHistoryCursor = existing._agentHistoryCursor;
  next._pendingAgentHandoff = existing._pendingAgentHandoff;
  next._agentSessions = existing._agentSessions;
  next.totalUsage = existing.totalUsage;
  next.turnCount = existing.turnCount;
  // The self-restart loop budget MUST cross the swap: a restart that reset it
  // would hand every self-restart a fresh 3 and the cap would never bind.
  // Only an inbound user message clears it (journalRouteTextToSession).
  next._agentRestartCount = existing._agentRestartCount;
  // So must compact_self's cooldown (lib/self-compact.js).
  next._lastSelfCompactAt = existing._lastSelfCompactAt;
  next._journalBuffer = existing._journalBuffer;
  next._journalTitleHint = existing._journalTitleHint;
  next._journalState = existing._journalState;
  next._journalActivityState = existing._journalActivityState;
  next._journalConvoEstablished = existing._journalConvoEstablished;
  settleHarnessTurnOnReplace(existing, next);
  // The replacement seeds its own effort tracker at spawn. Pending writes
  // and armed confirmations belong to the old process.
  if (sessionId) {
    persistSession(roomId, sessionId, workdir, originRoomId, {
      agentSessions: existing._agentSessions,
      journalConvoId: existing.journalConvoId,
    });
  }
  // A resumed interactive TUI isn't ready for input for a few seconds; hold
  // the first post-switch message until it is, so it isn't typed into a
  // still-loading TUI and dropped. No-op for print sessions (enterResumeHold
  // returns early when there's no PTY).
  enterResumeHold(next);
  // A restart may have interrupted a turn with user messages already queued
  // behind it (or a parked /restart's turn-end seam skipped its flush on
  // purpose). They belong to the logical conversation, not the killed child,
  // so dispatch them through the idle replacement now — for every session
  // that skips the resume hold (Codex, print-mode Claude). An iv session is
  // holding (_awaitingInputReady): its readiness watcher flushes the carried
  // queue once the TUI can actually take input.
  if (!next._awaitingInputReady && next.queuedMessages?.length) {
    flushPendingSessionQueue(next);
  }
  return next;
}

// Print-mode turn interrupt — the print-mode counterpart of iv-mode's Esc
// keystroke rescue, used by the journal session-text route (same convention
// as approvePlanBuild). The turn's `result` event is the success signal: it
// clears busy and cancels the fallback timer via clearPendingInterrupt. The
// timer only fires if the CLI never delivers one (wedged process), so the
// bridge stops queueing messages behind a busy flag nothing will ever clear.
async function printModeInterrupt(session, sendReply) {
  if (session.agent === AGENT_CODEX) {
    if (!session.alive || !session.busy || !session.codex?.child) {
      await sendReply('Nothing to interrupt — Codex is idle.');
      return;
    }
    session._codexInterrupted = true;
    if (session.codex.interrupt('SIGINT')) {
      await sendReply(plain('codexInterrupt') ?? '⏹ Interrupt sent — waiting for Codex to stop this turn.');
    } else {
      session._codexInterrupted = false;
      await sendReply('Could not interrupt the Codex turn.');
    }
    return;
  }
  if (!session.proc || !session.alive) {
    await sendReply('No claude process to interrupt.');
    return;
  }
  if (!session.busy) {
    await sendReply(plain('nothingToStop') ?? 'Nothing to interrupt — claude is idle.');
    return;
  }
  if (session.pendingInterrupt) {
    await sendReply(plain('stillStopping') ?? 'Interrupt already sent — still waiting for claude to stop this turn.');
    return;
  }
  const armedGeneration = session.turnGeneration;
  const interruptHandle = sendPrintInterrupt({
    stdin: session.proc.stdin,
    ackTrusted: session._turnInitSeen === true,
    shouldFireWedge: () => session.turnGeneration === armedGeneration,
    onSettle: () => {
      if (session.pendingInterrupt === interruptHandle) session.pendingInterrupt = null;
    },
    onWedge: () => {
      if (!session.busy) return;
      session.busy = false;
      releaseSteersToCli(session);
      // Deliberately NO noteTurnEnd: this is a defensive unstick after an
      // interrupt never produced a result, and the reply below says so — "the
      // turn may still be running". Further agent output is still possible,
      // and the `result` seam will clear the marker if it arrives. Clearing
      // here would drop a card for a turn that really was interrupted.
      journalSessionState(session, 'waiting');
      journalActivity(session, 'idle');
      const reason = interruptHandle.acknowledged
        ? 'Claude acknowledged the interrupt but the turn did not end within 60s'
        : 'No response to the interrupt after 10s';
      Promise.resolve(sendReply(`⚠️ ${reason} — cleared busy state. The turn may still be running; /stop kills the session if it stays stuck.`)).catch(() => {});
    },
    onError: (err) => {
      Promise.resolve(sendReply(`Could not send interrupt: ${err.message}`)).catch(() => {});
    },
  });
  session.pendingInterrupt = interruptHandle;
  if (session.pendingInterrupt) {
    // The step is being stopped, not moved aside.
    cancelReplyBackground(session);
    await sendReply(plain('stopping') ?? '⏹ Interrupt sent — waiting for claude to stop this turn.');
  }
}

// Steering joins an existing turn; normal writes and held follow-up turns
// advance this counter so an old interrupt cannot clear a newer turn's busy.
function bumpTurnGeneration(session) {
  session.turnGeneration = (session.turnGeneration || 0) + 1;
}

// Cancels a pending interrupt's wedge timer. Called wherever busy state
// resolves for real (result event, fatal-error result path, killSession) —
// a stale timer firing into a later turn would falsely clear its busy flag.
function clearPendingInterrupt(session) {
  if (session.pendingInterrupt) {
    session.pendingInterrupt.cancel();
    session.pendingInterrupt = null;
  }
}

function killSession(session, signal = 'SIGTERM', { preserveQueue = false } = {}) {
  if (!session) return;
  session._designLoginWatch?.stop();
  const steerPending = session._codexSteerPending;
  if (preserveQueue && steerPending?.queued?.length) {
    restoreQueuedBatch(session, steerPending.queued);
    // An auto-steered message has no card of its own yet: give it one before
    // the queue carries over to the replacement.
    try { steerPending.onRestored?.(); } catch (e) { console.warn(`[steer] queued card on restart failed: ${e?.message ?? e}`); }
    steerPending.handedOff = true;
    session._codexSteerPending = false;
    session._codexUncertainSteer = true;
    journalPublishNotice(journalConvoIdFor(session), steerPending.auto
      ? 'Restart interrupted a message sent into the running turn before Codex confirmed it. It is retained but held; check the response before resending.'
      : 'Restart interrupted a send-now acknowledgement. Messages are retained but held; check the response before resending.');
  } else if (!preserveQueue && steerPending?.queued?.length) {
    // Nothing carries the batch on: say so now rather than when (or if) the
    // steer's answer arrives for a dead session.
    notifyUnconfirmedSteer(session, steerPending, steerPending.queued.length);
  }
  // Stop the subagent watcher up-front so its tails and burst timer don't
  // keep running if the child ignores SIGTERM. The close handler also
  // stops it, but belt-and-braces. Also settles child convos (finishAll).
  teardownSubagentTracking(session);

  // Stop and finalize any still-open tool-output streams for this session so
  // the server frees their buffers now; the idle sweep is the backstop, not
  // the mechanism (spec §9). Before the alive check, like the watcher above:
  // a process that died without delivering tool_result leaves pumps
  // dangling.
  sweepToolStreams(session);
  clearPendingInterrupt(session);
  // Steered messages the CLI never started go back on the queue only when the
  // queue carries over (preserveQueue: the restart path). Otherwise report
  // the undelivered input before teardown.
  const orphanSteers = takeUnstartedSteers(session);
  resetClaudeSteer(session);
  if (preserveQueue) requeueSteeredMessages(session, orphanSteers);
  else notifyFinalUndeliveredQueue(session, orphanSteers);
  // Same before-the-alive-check stance: a process that dies without ever
  // delivering tool_result must not leave a slow-tool timer to fire into
  // the dead session.
  session.slowToolNotices?.reset();

  if (!session.alive) return;
  try {
    session.alive = false;
    if (session.agent === AGENT_CODEX && session.codex) {
      // Codex's adapter has no long-lived idle process whose close handler can
      // normalize bridge state. Finish an active turn synchronously before a
      // restart copies state into its replacement; discard partial output and
      // never flush queued work into a session being killed.
      if (!session._codexTurnFinished) {
        finishCodexTurn(session, {
          usage: session._codexCompletedUsage,
          discardOutput: true,
          preserveQueue,
        });
      }
      session.codex.kill(signal);
    }
    else if (session.iv) session.iv.kill(signal);
    // Windows: the whole tree (MCP servers, tool shells) — lib/process-kill.js.
    else if (session.proc) void killProcessTree(session.proc.pid, signal, { kill: (sig) => session.proc.kill(sig), log: debug });
  } catch (e) {
    debug(`killSession error: ${e.message}`);
  }
}

// The claude child's pid for every session shape: print mode (child_process),
// interactive mode (node-pty handle), codex (its own spawn wrapper).
function sessionChildPid(session) {
  const pid = session.proc?.pid ?? session.iv?.pty?.pid ?? session.codex?.child?.pid ?? null;
  return Number.isInteger(pid) ? pid : null;
}

// `ps` rather than /proc so the same call works on the macOS bridges, and
// Get-CimInstance on Windows (lib/process-table.js) in the same line shape.
// Fails closed to an empty table: with no table there are no work children,
// and the idle clock rules as it did before. Mark failures so the update
// watcher can fall back to the in-memory work signals.
function readProcessTable() {
  try {
    const { file, args: ptArgs } = processTableCommand();
    // execFileSync blocks the event loop: 5 s for ps as before; PowerShell
    // needs a cold start, so Windows gets 15 s.
    const timeout = process.platform === 'win32' ? 15000 : 5000;
    return parseProcessTable(execFileSync(file, ptArgs, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, env: stripJournalCreds(), windowsHide: true }));
  } catch (e) {
    debug(`readProcessTable failed: ${e.message}`);
    return Object.assign([], { unreadable: true });
  }
}

// {reason} when this session has work in flight (a turn running, or a live
// descendant of its claude process that is not one of its configured MCP
// servers — a tool call, a background task — or a running subagent),
// null when the idle clock
// should rule. See lib/work-hold.js.
function sessionWorkHold(session, last, now, table, { awaitingAnswer = false, queuedInput = false } = {}) {
  return workHold({
    busy: !!session.busy,
    children: liveWorkChildren(sessionChildPid(session), table, MCP_SERVER_SIGNATURES),
    idleSince: last,
    now,
    subagentCount: session.subagentConvos?.runningCount() ?? 0,
    awaitingAnswer,
    queuedInput,
  });
}

// `ps` without blocking the event loop: the turn-end seams and the sweep below
// run on the hot path, and a synchronous read (up to 5 s) would stall every
// session. Same command and parse as readProcessTable; a failure resolves to
// the same unreadable empty table, never rejects.
function readProcessTableAsync() {
  return new Promise((resolve) => {
    try {
      const { file, args: ptArgs } = processTableCommand();
      const timeout = process.platform === 'win32' ? 15000 : 5000;
      execFile(file, ptArgs, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, env: stripJournalCreds(), windowsHide: true }, (err, stdout) => {
        if (err) {
          debug(`readProcessTableAsync failed: ${err.message}`);
          resolve(Object.assign([], { unreadable: true }));
          return;
        }
        try { resolve(parseProcessTable(stdout)); } catch { resolve(Object.assign([], { unreadable: true })); }
      });
    } catch (e) {
      debug(`readProcessTableAsync failed: ${e.message}`);
      resolve(Object.assign([], { unreadable: true }));
    }
  });
}

// Whether work outlives the turn that just ended: a live background child or a
// running subagent, by the same rule that holds a restart or the idle reaper
// (sessionWorkHold, with the turn itself left out: it is the thing that just
// ended). An unreadable process table falls back to the in-memory subagent
// count, as sessionsHoldingRestart does.
// `idleSince` is the session's last activity (default: now, at a turn end), so
// the sweep applies the same eight-hour cap as the reaper and the update restart.
function sessionHasBackgroundWork(session, table, idleSince = Date.now()) {
  try {
    const now = Date.now();
    const hold = table.unreadable
      ? workHold({ subagentCount: session.subagentConvos?.runningCount() ?? 0, idleSince, now })
      : sessionWorkHold(Object.create(session, { busy: { value: false } }), idleSince, now, table);
    return !!hold;
  } catch {
    // A failed observation must not erase the evidence that work was running.
    return true;
  }
}

// The second half of a turn end. The marker was just kept as a background
// marker (inflightMarker.noteTurnEnd with hasWork: true, so nothing is lost if
// the check is slow); this checks without blocking whether anything outlives
// the turn and drops the marker when nothing does. clearBackground only touches
// this turn's background marker, so a later turn, running or already ended, is
// left alone.
function dropBackgroundMarkerWhenNoWork(session) {
  const convoId = journalConvoIdFor(session);
  const marker = inflightMarker.backgroundMarkers().find(m => m.convoId === convoId);
  if (!marker) return;
  void readProcessTableAsync().then((table) => {
    if (shuttingDown) return;
    if (!sessionHasBackgroundWork(session, table)) inflightMarker.clearBackground(convoId, marker.endedAt);
  });
  backgroundScanner.schedule(session, BACKGROUND_SETTLE_MS);
}

// Keeps markers honest between turn boundaries.
//
// A background marker is refreshed while its work is still there (so a job
// longer than the carry-on window still gets its card) and dropped once the
// work is gone, and also when the conversation has no live session any more:
// reaped, killed, archived or exited, the work it stood for is gone with it,
// and a card after a later restart would be for something the restart never
// touched.
//
// A turn marker is normally deleted at the turn-end seam. This is the backstop
// for a turn that never reaches one while the bridge keeps running: the marker
// is dropped once no live session could still be running that turn. That is
// when the conversation has no live session at all, or when its live session
// was started after the turn and is not busy (the process that ran the turn
// was replaced; a replacement's own turn rewrites the marker). Two live
// sessions are left alone even when not busy. One older than the marker: busy
// is cleared while a prompt waits and after an unanswered interrupt, and the
// turn may still be running. And the replacement of a session that crashed
// mid-turn (_crashRecoveryPendingUntil): its recovery turn starts a moment
// later, or waits behind a resume hold, and until it does the marker is the
// only record of the interrupted turn. That wait ends at a deadline, or when
// the session leaves its resume hold if that is later, so a recovery that is
// refused or never delivered does not keep the marker for good; one
// that starts rewrites the marker with a start time later than the session's,
// which this rule never matches. Without this
// the marker stayed in memory, and in the file, for the life of the bridge.
//
// The process table is read (asynchronously) once per tick, and only when a
// background marker exists. Not while shutting down: the sessions the SIGTERM
// path kills are exactly the ones whose cards the restart must keep.
//
// The same tick renews the journal's background-work lease
// (lib/background-scan.js) on the same table: for each idle session holding
// a lease or a marker, the lease is renewed while work remains and dropped
// once it is gone or the eight-hour cap has passed. Tickets (generation and
// scan sequence) are taken before the read, so a turn that starts or ends
// meanwhile wins, and so does a scan that starts later and lands first.
function startBackgroundMarkerMaintenance() {
  setInterval(async () => {
    if (shuttingDown) return;
    const background = inflightMarker.backgroundMarkers();
    const turns = inflightMarker.turnMarkers();
    const marked = new Set(background.map(m => m.convoId));
    const live = new Map();
    const leases = [];
    for (const session of sessions.values()) {
      if (session.alive && !session._autoStopped) live.set(journalConvoIdFor(session), session);
      if (JOURNAL_ENABLED && backgroundScanEligible(session)
        && (sessionStateLatch.latched(session)?.background || marked.has(journalConvoIdFor(session)))) {
        leases.push([session, backgroundScanner.begin(session)]);
      }
    }
    const now = Date.now();
    for (const { convoId, startedAt } of turns) {
      const session = live.get(convoId);
      // Still waiting for the crash recovery turn: inside the grace, or the
      // session has not left its resume hold yet (the recovery text is held
      // until the TUI is ready for input).
      const awaitingRecovery = session?._crashRecoveryPendingUntil > now
        || !!(session?._crashRecoveryPendingUntil && session._awaitingInputReady);
      if (!session || (!session.busy && !awaitingRecovery && session.startedAt > startedAt)) inflightMarker.clearTurn(convoId, startedAt);
    }
    if (!background.length && !leases.length) return;
    const table = await readProcessTableAsync();
    if (shuttingDown) return;
    for (const { convoId, endedAt } of background) {
      const session = live.get(convoId);
      if (!session) { inflightMarker.clearBackground(convoId, endedAt); continue; }
      if (session.busy) continue;
      if (sessionHasBackgroundWork(session, table, handoffIdleSince(session))) inflightMarker.refreshBackground(convoId);
      else inflightMarker.clearBackground(convoId, endedAt);
    }
    for (const [session, ticket] of leases) backgroundScanner.apply(session, ticket, table);
  }, SESSION_IDLE_CHECK_MS).unref();
}

// --- Pre-reap handoff (lib/pre-reap-handoff.js) ---
//
// Fired from the reaper tick above at PRE_REAP_HANDOFF.idleMs of idleness.
// Marks the session first (once per idle period, and the frozen idle anchor
// the reaper reads), then reads the mission — the resolver's cache, else
// GET /conversations/:id/missions — and its status_updated_at, re-checks
// that the session is still free (a user turn or a room message may have
// landed during the awaits), and acts: one bridge-framed status turn, not
// mirrored into the chat (the one-line notice is the chat's record), and
// the compaction. The compaction waits for the status turn to finish —
// drainPreReapCompact at the shared free gate — rather than queueing a
// /compact behind it, which would post a "📨 Queued" card. With no status
// turn it runs at once.
//
// The mark is dropped again — so the next tick retries, and nothing is
// frozen for work that never ran — when the mission lookup fails (an
// outage is not "no mission"), and when the session turned out busy after
// the awaits. It stays only once the handoff has decided: it did its work,
// or there was nothing to do.
async function runPreReapHandoff(session, now, idleSince) {
  const { roomId } = session;
  session._preReapHandoff = { idleSince, at: now, compactPending: false };
  const convoId = journalConvoIdFor(session);
  let hasMission = false;
  let missionStatusAt = null;
  let lookupFailed = null;
  try {
    const m = await missionsHandlers.resolveMission(session, convoId);
    if (m && m.id) {
      hasMission = true;
      // Without the status timestamp the turn simply runs: a cheap turn
      // beats a missed handoff.
      const r = await missionsClient.get(m.id);
      const at = r.status === 200 ? r.data?.mission?.status_updated_at : null;
      if (typeof at === 'string') missionStatusAt = at;
    } else if (m && m.err) {
      lookupFailed = `mission lookup failed (${m.err.status}): ${m.err.body?.error || ''}`;
    }
  } catch (e) {
    lookupFailed = `mission lookup threw: ${e.message}`;
  }
  // After the awaits: still the live session for the room, and the mark
  // still ours (another turn meanwhile — a user message, a room message, a
  // reminder — cleared it, see noteTurnStart).
  if (shuttingDown || sessions.get(roomId) !== session || !session.alive || session._autoStopped || !session._preReapHandoff) return;
  if (lookupFailed) {
    debug(`pre-reap handoff for ${roomId}: ${lookupFailed} — retrying next tick`);
    session._preReapHandoff = null;
    return;
  }
  if (controlOccupied(session)) {
    debug(`pre-reap handoff for ${roomId}: session became busy — retrying next tick`);
    session._preReapHandoff = null;
    return;
  }
  const coordinator = session.coordinator === true || (!!convoId && coordinatorLookup.snapshot().convoId === convoId);
  const plan = planHandoff({
    session, hasMission, missionStatusAt, coordinator,
    contextTokens: session._lastContextTokens, contextWindow: contextWindowForSession(session),
    config: PRE_REAP_HANDOFF,
  });
  const idleMinutes = Math.round((now - idleSince) / 60_000);
  const line = handoffNotice(plan, { idleMinutes });
  if (!line) {
    debug(`pre-reap handoff for ${roomId}: nothing to do (status: ${plan.skipped.status}, compact: ${plan.skipped.compact})`);
    return;
  }
  // The notice goes out once the work has actually been dispatched: after
  // the status turn is accepted (its reply arrives later, so the line still
  // precedes it in the chat), or after the compaction started.
  if (plan.compact) session._preReapHandoff.compactPending = true;
  if (plan.statusTurn) {
    if (!sendTextToSession(session, handoffTurnText({ idleMinutes }), { skipJournalMirror: true, causes: [plainCause('handoff')] })) {
      debug(`pre-reap handoff for ${roomId}: the session would not take the status turn`);
      session._preReapHandoff.compactPending = false;
      return;
    }
    postControlNotice(session, line, 'handoff');
    // The compaction, if any, drains at the turn-end free gate.
    return;
  }
  if (drainPreReapCompact(session)) postControlNotice(session, line, 'handoff');
}

// The compaction half, run from maybeFlushRoomDelivery (the shared "session
// is free" gate) once the status turn is over — or directly when there was
// no status turn. Same path as a Coordinator compact (applyControlSteps):
// Codex native, Claude typed/stdin. Returns true when it started one, so
// the caller leaves room delivery to the next seam.
function drainPreReapCompact(session) {
  const mark = session?._preReapHandoff;
  if (!mark || !mark.compactPending) return false;
  if (!session.alive || session._autoStopped || controlOccupied(session)) return false;
  mark.compactPending = false;
  journalRouteTextToSession(session, preReapCompactCommand(), { bridgeOrigin: true, causes: [plainCause('handoff')] }).catch((e) => {
    try { console.warn(`[pre-reap-handoff] compact failed for ${session.roomId}: ${e.message}`); } catch { /* never throw from a seam */ }
  });
  return true;
}

// A user turn from the journal (text, media, an item reply, a prompt
// answer) ends the idle period the moment it arrives — even when it is
// queued behind a running turn: the mark goes, the reaper's clock is
// lastActivityAt again, and the next idle period gets its own handoff.
// Every other turn the bridge starts on the session (a room message, a
// reminder, a Coordinator carry-on) does the same when it is sent
// (noteTurnStart in sendToSession); only the handoff's own two do not.
function rearmPreReapHandoff(session) {
  if (session && session._preReapHandoff) session._preReapHandoff = null;
}

// A session the reaper would consider reaping at `now`: live, not already
// stopped, and idle past the timeout. The walk in startIdleReaper applies
// the same three checks in the same order.
function pastIdleTimeout(session, now) {
  return session.alive && !session._autoStopped
    && now - handoffIdleSince(session) >= SESSION_IDLE_TIMEOUT_MS;
}

function startIdleReaper() {
  setInterval(async () => {
    const now = Date.now();
    // Read the process table at most once per tick, and only if some session
    // has actually passed the idle timeout — most ticks never get that far.
    // Read it before the walk, without blocking the event loop (ps can take
    // seconds); the walk below then runs synchronously, so no session changes
    // between its checks and its decision. Two ticks never interleave a walk,
    // so a slow ps overlapping the next tick is harmless. readProcessTableAsync
    // never rejects.
    let table = null;
    if ([...sessions.values()].some((s) => pastIdleTimeout(s, now))) table = await readProcessTableAsync();
    // A shutdown that began while ps ran: reap nothing. The shutdown kills
    // every session itself, and a reap here would delete a marker the next
    // boot needs for its carry-on card.
    if (shuttingDown) return;
    const processTable = () => table;
    let held = 0;
    for (const [roomId, session] of sessions) {
      if (!session.alive) continue;
      if (session._autoStopped) continue;
      // The idle anchor: the last activity, or — once the pre-reap handoff
      // has fired — the moment it froze, so the handoff's own turn and
      // compaction never postpone the reap (lib/pre-reap-handoff.js).
      const last = handoffIdleSince(session);
      if (now - last < SESSION_IDLE_TIMEOUT_MS) {
        // Not yet reaped: the handoff fires once per idle period, at
        // PRE_REAP_HANDOFF.idleMs, on a free session. Never mid-turn or
        // while a prompt waits (controlOccupied).
        if (handoffDue({ session, now, config: PRE_REAP_HANDOFF, occupied: controlOccupied })) {
          runPreReapHandoff(session, now, last).catch((e) => {
            try { console.warn(`[pre-reap-handoff] ${roomId}: ${e.message}`); } catch { /* never throw from the reaper */ }
          });
        }
        continue;
      }
      // Work in flight is not idle (lib/work-hold.js): a turn still running,
      // or a background job the agent started — a colleague's hour-plus rake
      // test was cut off here at the 60-minute mark.
      // Bounded at WORK_HOLD_MAX_MS from the last activity inside workHold.
      // No table: the session was not past the timeout when the tick began
      // (nothing makes a session idler while ps runs, so this is a guard
      // only). The next tick decides it.
      if (!table) continue;
      const hold = sessionWorkHold(session, last, now, processTable());
      if (hold) {
        held += 1;
        debug(`Not reaping ${roomId}: ${hold.reason}`);
        continue;
      }
      // A pending hold-awake reminder (reminder_create hold_awake: true) is
      // the agent saying the work in between must not be interrupted — the
      // box stays up for it (KEEPAWAKE_FILE), and so does the session.
      // Bounded by MAX_HOLD_AWAKE_MS, and the store drops the record at fire
      // time, so this can never pin a session for good.
      const holdUntil = timerStore.holdAwakeUntil(journalConvoIdFor(session));
      if (holdUntil && holdUntil > now) {
        debug(`Not reaping ${roomId}: hold-awake reminder pending until ${new Date(holdUntil).toISOString()}`);
        continue;
      }

      // Silent reap — posting a notice would bump the conversation to the top
      // of the user's list, defeating the purpose. The session is
      // resumable on the next user message via the existing auto-resume path.
      const idleHours = Math.round((now - last) / 3600000);
      debug(`Reaping idle session in ${roomId} (idle ${idleHours}h)`);
      session._autoStopped = true;
      // The child dies with the session, and so does a turn it never
      // finished (a turn that went silent is reaped once the work hold's cap
      // passes): no card for either, and no marker left saying the
      // conversation is still mid-turn.
      inflightMarker.noteTurnEnd(journalConvoIdFor(session));
      killSession(session, 'SIGTERM');
      // Claude's persistent child close handler performs this cleanup. An
      // idle Codex logical session normally has no child between turns, so
      // there will be no close event to remove it from the live map.
      if (session.agent === AGENT_CODEX) {
        sessions.delete(roomId);
        journalStreamClear(session);
        journalSessionState(session, 'done');
        journalActivity(session, 'idle');
        journalEvictConvoInput(session);
      }
    }
    // Lease the host-side keep-awake marker for the held sessions; a lease
    // is re-issued every tick and lapses on its own when nothing holds, so a
    // crashed bridge cannot pin the box.
    workHoldUntil = held > 0 ? now + WORK_HOLD_LEASE_MS : 0;
    workHoldSessions = held;
    // File transfers in flight renew their own lease on the same write.
    refreshTransferHold();
    refreshKeepAwakeMarker();
    sweepTransferInbox();
  }, SESSION_IDLE_CHECK_MS).unref();
}

// --- Startup ---

// Hand a resume note to its chat as the first turn after the restart (a
// bridge-made turn: bridgeCause, never a Coordinator carry-on). Unlike carryOnConvo this
// reports whether it worked, so lib/restart-note-delivery.js can retry: false
// when the chat cannot be resumed or the session refused the text.
async function deliverRestartNote(note) {
  // Never start or resume a session while the bridge is going down.
  if (shuttingDown) return false;
  try {
    let target = findSessionByClaudeSessionId(note.convoId);
    // The "resuming" notice only on the first attempt: a retry that has to
    // resume the chat again must not post it a second and third time.
    if (!target || !target.alive) {
      const text = note.attempt > 1 ? '' : (plain('restartNoteResumed') ?? '🔄 The bridge restarted — resuming this chat with the note you left for it.');
      target = journalResumeConvo(note.convoId, text, { restartEvent: 'resumed' });
    }
    if (!target) return false;
    const result = await journalRouteTextToSession(target,
      restartNoteTurnText(note.text, note.ageMs, frameSafeBody, note.interrupted),
      { bridgeOrigin: true, causes: mergeCauses([bridgeCause('restart_note'), note.causes]) });
    return result !== false;
  } catch (e) {
    try { console.warn(`[restart-note] delivery to convo=${note.convoId} failed: ${e?.message ?? e}`); } catch { /* logging must never throw */ }
    return false;
  }
}

// The note replaced the card its chat would have had; when it cannot be
// delivered the chat gets one after all.
function publishNoteRecoveryCard(convoId) {
  if (!JOURNAL_ENABLED) return false;
  return journalPublishCardForConvo(convoId, {
    question: plain('restartNoteCard') ?? '⚠️ The bridge restarted and could not resume this chat with the note you left for it. Tap to carry on from where it left off.',
    options: [{ id: `resume-${convoId}`, label: plain('restartContinue') ?? '▶️ Carry on', value: `resume:${convoId}` }],
  });
}

// Boot reconciliation for restart carry-on. Every marker still on disk from a
// previous bridge process is, by construction, a turn that never reached a
// turn-end seam — the restart killed it (index.js SIGTERM handler kills every
// live session). Markers inside the window get a card; the rest are dropped
// silently. takeStale clears ALL previous-boot markers either way, so a given
// interruption is offered exactly once and can never resurface on a later boot.
function publishRestartCarryOnCards() {
  if (!JOURNAL_ENABLED) return;
  let stale;
  try {
    // takeStale clears and PERSISTS before this returns, i.e. before a single
    // card below has been published. A crash — or a dropped publisher frame —
    // between here and the loop loses those interruptions permanently: the
    // marker is gone and the user never saw a card. Accepted, and inherent to
    // the fire-once guarantee (see lib/inflight-marker.js takeStale). Do not
    // "fix" it by deferring the clear until after publishing; that reintroduces
    // duplicate cards, which is the louder failure.
    stale = inflightMarker.takeStale(RESTART_CARRY_ON_MAX_AGE_MS);
  } catch (e) {
    console.warn(`[inflight] boot reconciliation failed: ${e.message}`);
    return;
  }
  // Chats the previous boot was still waiting to resume when it died: their
  // markers were spent a boot earlier, so this list is all that is left of
  // them. They join this boot's interrupted turns.
  // Read whatever the setting says now: with it off they get their cards.
  // A chat that has come back already this boot is left alone.
  {
    const backEarly = restartAutoCarryOnBackEarly;
    restartAutoCarryOnBackEarly = null;
    const waiting = takeRestartAutoCarryOnWaiting(RESTART_AUTO_CARRY_ON_WAITING_FILE, { maxAgeMs: RESTART_CARRY_ON_MAX_AGE_MS })
      .filter(rec => {
        const back = backEarly.has(rec.convoId) || findSessionByClaudeSessionId(rec.convoId)?.alive;
        if (back) showRestartAutoCarryOnNote(rec);
        return !back;
      });
    stale = mergeRestartAutoCarryOnWaiting(stale, waiting);
  }
  // The stamp is taken (read and removed) whether or not anything is stale,
  // so a stale stamp from an earlier boot can never claim a later crash's
  // interruptions.
  const stamp = takeSelfRestartStamp(SELF_RESTART_STAMP_FILE);
  const persisted = loadPersistedSessions();
  const resumable = new Set(Object.values(persisted)
    .flatMap(rec => [rec?.journalConvoId, rec?.sessionId])
    .filter(Boolean));
  // Resume notes first, before selectAutoCarryOn: a conversation with a note
  // gets the note as its one bridge-made first turn, in place of both the
  // automatic carry-on and the card. The notes stay in their file until each
  // has been delivered (retried) or given a "Carry on" card instead
  // (lib/restart-note-delivery.js).
  let taken = [];
  const noteResult = takeNoteDeliveries({
    store: { take: () => { taken = restartNotes.peek(); return taken; } }, stale, resumable, isResumeConvoId,
    log: (m) => { try { console.log(m); } catch { /* logging must never throw */ } },
  });
  stale = noteResult.stale;
  heldRestartNotes.hold(noteResult.held);
  const restartNoteDelivery = createNoteDelivery({
    deliver: deliverRestartNote,
    recover: (note) => publishNoteRecoveryCard(note.convoId),
    discard: (entries) => restartNotes.discard(entries),
    log: (m) => { try { console.warn(m); } catch { /* logging must never throw */ } },
    firstDelayMs: CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS,
    // Going down: no retry may start, card or remove anything; the notes that
    // were not dealt with stay on disk for the next boot.
    halted: () => shuttingDown,
  });
  restartNoteDelivery.start(noteResult.deliveries, taken, noteResult.held);
  if (!stale.length) return;
  // The previous process's self-restart onto new code cut these turns off;
  // with the option on they carry on by themselves (lib/code-update-restart.js
  // AUTO_CARRY_ON_TEXT), after the journal socket has said hello and the
  // cards below have gone out. Everything else — a crash, a deploy's own
  // restart, the option off — keeps the tap.
  const { auto, card } = selectAutoCarryOn(stale, stamp, { enabled: CODE_UPDATE_AUTO_CARRY_ON });
  // A turn another person started never carries on by itself: it would run
  // as the user's own turn with that person's request still in it. It gets
  // the card below, which says whose turn it was.
  const autoResumable = auto.filter(rec => !rec.foreignPerson && resumable.has(rec.convoId) && isResumeConvoId(rec.convoId))
    // Background work is not a turn to carry on: it gets the card.
    .filter(rec => rec.kind !== 'background');
  if (autoResumable.length) {
    try { console.log(`[code-update] ${autoResumable.length} chat(s) cut off by the self-restart onto ${String(stamp.sha || '').slice(0, 7)} carry on by themselves in ${CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS}ms`); } catch { /* logging must never throw */ }
    setTimeout(() => {
      for (const rec of autoResumable) {
        const notice = plain('restartAutoResume') ?? `🔄 The bridge restarted itself onto new code while this chat was mid-turn (interrupted ${formatInterruptedAgo(rec.ageMs)}) — resuming it to carry on automatically.`;
        void carryOnConvo(rec.convoId, null, null, CODE_UPDATE_AUTO_CARRY_ON_TEXT, notice);
      }
    }, CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS);
  }
  const autoSet = new Set(autoResumable);
  // Everything the stamp does not own was cut off by a restart nobody
  // planned. Those carry on by themselves as well, one after another, unless
  // the bridge keeps dying (lib/restart-auto-carry-on.js).
  // What the stamp owns is the self-restart's, whether it resumed by itself
  // or MATRON_CODE_UPDATE_AUTO_CARRY_ON=0 kept its card. A locked account
  // starts nothing, so everything keeps its card then.
  const unplanned = planRestartAutoCarryOn(stale.filter(rec => !autoSet.has(rec) && !(stamp && rec.bootId === stamp.bootId)), {
    enabled: RESTART_AUTO_CARRY_ON && !accountLock.isLocked(),
    history: loadRestartAutoCarryOnHistory(RESTART_AUTO_CARRY_ON_FILE),
    background: RESTART_AUTO_CARRY_ON_BACKGROUND,
    eligible: rec => !rec.foreignPerson && resumable.has(rec.convoId) && isResumeConvoId(rec.convoId),
  });
  const publishCard = (rec) => {
    const question = plain(rec.foreignPerson ? 'restartCardForeign' : rec.kind === 'background' ? 'restartCardBackground' : 'restartCardTurn',
      { person: rec.foreignPerson && peerField(rec.foreignPerson, PEER_NAME_MAX), note: rec.note }) ?? (rec.foreignPerson
      ? `⚠️ The bridge restarted during a turn ${peerField(rec.foreignPerson, PEER_NAME_MAX)} started in this chat — interrupted ${formatInterruptedAgo(rec.ageMs)}. Carry on runs as your own turn, with their request still in it.`
      : rec.kind === 'background'
        ? `⚠️ The bridge restarted while this chat had background work running — interrupted ${formatInterruptedAgo(rec.ageMs)}. The background work stopped where it was.${rec.note ? ` Your note for this chat: "${String(rec.note).replace(/\s+/g, ' ').trim().slice(0, 400)}"` : ''}`
        : `⚠️ The bridge restarted while this chat was mid-turn — interrupted ${formatInterruptedAgo(rec.ageMs)}. The work stopped where it was.`);
    const published = journalPublishCardForConvo(rec.convoId, {
      question,
      options: [{ id: `resume-${rec.convoId}`, label: (rec.foreignPerson ? undefined : plain('restartContinue')) ?? '▶️ Carry on', value: `resume:${rec.convoId}` }],
    });
    // A note held for the card leaves the notes file only once a card is out;
    // the tap then sends the whole of it. Without a card the next boot
    // delivers it.
    if (published) {
      heldRestartNotes.carded(rec.convoId);
    }
    return published;
  };
  if (unplanned.held === 'loop') {
    try { console.warn('[inflight] the bridge has restarted under running turns several times in a short while: the interrupted chats get a Carry on card instead of resuming by themselves'); } catch { /* logging must never throw */ }
  }
  if (unplanned.auto.length) {
    try { console.log(`[inflight] ${unplanned.auto.length} chat(s) cut off by an unplanned restart carry on by themselves, ${RESTART_AUTO_CARRY_ON_STAGGER_MS}ms apart, starting in ${CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS}ms`); } catch { /* logging must never throw */ }
    // This boot counts towards the loop guard from its first real resume, not
    // before: a boot whose chats were all back already resumed nothing. A
    // guard that cannot remember is no guard, so a failed write means cards.
    let remembered = false;
    const remember = () => {
      if (!remembered) remembered = saveRestartAutoCarryOnHistory(RESTART_AUTO_CARRY_ON_FILE, unplanned.history);
      if (!remembered) {
        try { console.warn(`[inflight] could not write ${RESTART_AUTO_CARRY_ON_FILE}: the interrupted chats get a Carry on card instead of resuming by themselves`); } catch { /* logging must never throw */ }
      }
      return remembered;
    };
    unplanned.auto.forEach((rec, i) => {
      autoSet.add(rec);
      const timer = setTimeout(() => {
        // Superseded (journalResumeConvo cancels the wait when anything else
        // resumes the chat first): whoever did has said what to do, and a
        // chat the user then stopped must stay stopped.
        if (pendingRestartAutoCarryOn.get(rec.convoId) !== timer) return;
        // Going down again: leave it waiting on disk, where the next boot
        // finds it (and every chat whose turn had not come yet).
        if (shuttingDown) return;
        dropRestartAutoCarryOn(rec.convoId, { ownTurn: true });
        // Locked since boot: nothing may start, so the chat gets the card it
        // would have had.
        if (accountLock.isLocked()) { publishCard(rec); return; }
        if (findSessionByClaudeSessionId(rec.convoId)?.alive) { showRestartAutoCarryOnNote(rec); return; }
        if (!remember()) { publishCard(rec); return; }
        const was = rec.kind === 'background' ? 'had background work running' : 'was mid-turn';
        const notice = plain('restartAutoResumeOperator') ?? `🔄 The bridge stopped unexpectedly while this chat ${was} (interrupted ${formatInterruptedAgo(rec.ageMs)}) and has started again — resuming it to carry on automatically.`;
        // A turn that carries the note names what a delivered note would.
        const causes = rec.note ? mergeCauses([bridgeCause('restart_note'), rec.noteCauses]) : null;
        void carryOnConvo(rec.convoId, null, null, restartAutoCarryOnText(rec, frameSafeBody), notice, { causes }).then((sent) => {
          if (sent) heldRestartNotes.sent(heldRestartNotes.peek(rec.convoId));
          else if (rec.kind === 'background') publishCard(rec);
        });
      }, CODE_UPDATE_AUTO_CARRY_ON_DELAY_MS + i * RESTART_AUTO_CARRY_ON_STAGGER_MS);
      if (typeof timer.unref === 'function') timer.unref();
      pendingRestartAutoCarryOn.set(rec.convoId, timer);
      waitingRestartAutoCarryOn.set(rec.convoId, rec);
    });
    // On disk before the first of them resumes: a bridge that dies again
    // during the stagger finds the rest at its next boot. If they cannot be
    // written, nothing would be left of them then, so they get cards now.
    if (!saveRestartAutoCarryOnWaitingNow()) {
      for (const rec of unplanned.auto) {
        clearTimeout(pendingRestartAutoCarryOn.get(rec.convoId));
        pendingRestartAutoCarryOn.delete(rec.convoId);
        waitingRestartAutoCarryOn.delete(rec.convoId);
        publishCard(rec);
      }
    } else {
      // The waiting list has their notes now, so the notes file lets go of
      // them: two copies on disk could each reach the chat.
      for (const rec of unplanned.auto) heldRestartNotes.carded(rec.convoId);
    }
    // journalResumeConvo is not the only way back (a room message, /resume):
    // while chats wait, any that turns up live by whatever route is taken
    // out, so stopping it afterwards cannot hand it back to its timer.
    const watch = setInterval(() => {
      for (const convoId of pendingRestartAutoCarryOn.keys()) {
        if (findSessionByClaudeSessionId(convoId)?.alive) dropRestartAutoCarryOn(convoId);
      }
      if (pendingRestartAutoCarryOn.size === 0) clearInterval(watch);
    }, 1000);
    if (typeof watch.unref === 'function') watch.unref();
  }
  for (const rec of stale) {
    if (autoSet.has(rec)) continue;
    void card;
    // No persisted session record means there is nothing for a tap to resume,
    // so a card would be a dead button. Drop it.
    if (!resumable.has(rec.convoId)) {
      // Wrapped like every other log in this loop: a throw here would abort
      // every REMAINING card, so one bad record would cost other conversations
      // their card. Codebase convention — "logging must never throw".
      try { console.log(`[inflight] skipping carry-on card for convo=${rec.convoId} — no persisted session`); } catch { /* logging must never throw */ }
      continue;
    }
    // A convo id outside picker-dispatch's `resume:` shape produces the worst
    // failure available: the tap consumes the single-use picker frame, then
    // handlePickerValue returns false and its caller no-ops SILENTLY — no
    // resume, no error, nothing. Unreachable today (every convo id is a
    // randomUUID or a codex thread id), so this is belt-and-braces; the point
    // is that if it ever becomes reachable it fails loudly in the log instead
    // of silently in the user's chat.
    if (!isResumeConvoId(rec.convoId)) {
      try { console.warn(`[inflight] skipping carry-on card for convo=${rec.convoId} — id does not match the resume: picker value shape, so a tap would silently no-op`); } catch { /* logging must never throw */ }
      continue;
    }
    const published = publishCard(rec);
    // The marker for this convo was already cleared by takeStale above, so a
    // false here isn't just "log it wrong" — it means this interruption's
    // card is gone for good; there is no marker left to retry from on a
    // later boot (see the fire-once comment above this loop). A note held
    // for the card is not lost with it: it leaves the notes file only once
    // the card is out, so the next boot delivers it.
    if (published) {
      try { console.log(`[inflight] published carry-on card for convo=${rec.convoId} (age ${Math.round(rec.ageMs / 1000)}s)`); } catch { /* logging must never throw */ }
    } else {
      try { console.warn(`[inflight] carry-on card for convo=${rec.convoId} (age ${Math.round(rec.ageMs / 1000)}s) was NOT published — its marker is already cleared, so this interruption's card is lost`); } catch { /* logging must never throw */ }
    }
  }
}

async function main() {
  // First, so a bridge that wedges during boot is restarted too.
  const stallWatchdog = startStallWatchdog({
    stallMs: STALL_EXIT_MS,
    onError: (e) => { try { console.warn(`[stall-watchdog] could not start: ${e?.message ?? e}`); } catch { /* logging must never throw */ } },
  });
  console.log(stallWatchdog
    ? `[stall-watchdog] kill the bridge after ${STALL_EXIT_MS}ms without JavaScript running: ON`
    : `[stall-watchdog] OFF (${STALL_EXIT_MS > 0 ? 'could not start' : 'MATRON_STALL_EXIT_MS=0'})`);
  // `kill -USR2 <pid>`: a private heap snapshot for finding what grows the
  // heap (lib/heap-snapshot.js). Windows has no SIGUSR2.
  if (process.platform !== 'win32') {
    process.on('SIGUSR2', () => {
      try {
        const r = writePrivateHeapSnapshot({
          dir: path.join(os.homedir(), '.matron-bridge-heap'),
          pauseWatchdog: (ms) => stallWatchdog?.pause(ms),
          resumeWatchdog: () => stallWatchdog?.resume(),
        });
        console.log(r.ok
          ? `[heap] wrote a heap snapshot to ${r.file}; summarise it on this box with scripts/heap-snapshot-summary.mjs`
          : `[heap] no heap snapshot: ${r.reason}`);
      } catch (e) {
        console.warn(`[heap] heap snapshot failed: ${e?.message ?? e}`);
      }
    });
  }

  // Ensure secrets directory exists with restricted permissions, an
  // existing one included.
  try {
    await ensurePrivateDir(SECRETS_DIR);
  } catch (e) {
    console.warn(`[secrets] could not make ${SECRETS_DIR} private: ${e?.message ?? e}`);
  }

  if (!JOURNAL_WS_URL || !_journalToken) {
    console.error('JOURNAL_WS_URL and a journal agent token (JOURNAL_TOKEN_FILE or JOURNAL_TOKEN) are required.');
    process.exit(1);
  }

  console.log(`Allowed users: ${ALLOWED_USER_IDS.length ? ALLOWED_USER_IDS.join(', ') : 'any'}`);
  console.log(`Default workdir: ${DEFAULT_WORKDIR}`);
  // Independent of the idle reaper: background markers must stay fresh either way.
  startBackgroundMarkerMaintenance();
  if (SESSION_IDLE_TIMEOUT_MS > 0) {
    console.log(`Session idle timeout: ${SESSION_IDLE_TIMEOUT_MS}ms (check every ${SESSION_IDLE_CHECK_MS}ms)`);
    startIdleReaper();
  } else {
    console.log('Session idle timeout: disabled');
  }
  // Independent of the idle reaper: armed carry-ons must fire either way.
  startAutoResumeSweep();
  // The pre-reap handoff rides the reaper tick, so it is off with the reaper.
  console.log(PRE_REAP_HANDOFF.enabled
    ? `Pre-reap handoff: at ${PRE_REAP_HANDOFF.idleMs}ms idle, compact at ${PRE_REAP_HANDOFF.compactPct > 0 ? `${PRE_REAP_HANDOFF.compactPct}% of the context window` : 'never (MATRON_PRE_REAP_COMPACT_PCT)'}`
    : `Pre-reap handoff: OFF (${PRE_REAP_HANDOFF.reason})`);
  // So is the macOS sleep assertion: a disabled reaper still has live sessions.
  startPowerHold();
  // File transfers keep the box awake and the inbox swept, reaper or not.
  startTransferUpkeep();
  // Re-arm persisted /timer schedules (overdue ones fire after a short
  // grace — see lib/timer-command.js OVERDUE_GRACE_MS).
  const rearmed = timerStore.init();
  if (rearmed > 0) console.log(`Re-armed ${rearmed} persisted timer(s) from ${TIMERS_FILE}`);
  // Re-arm open secure-input requests. Anything that came due while the bridge
  // was down expires here: its tracker question closes as cancelled and the
  // agent is told, so a 24 h request never silently outlives its link.
  const secretsRearmed = secretRequests.init();
  if (secretsRearmed > 0) console.log(`Re-armed ${secretsRearmed} pending secret request(s) from ${SECRET_REQUESTS_FILE}`);
  console.log(`Bridge Claude instructions: ${BRIDGE_CLAUDE_MD_PATH}`);
  console.log(`Debug mode: ${DEBUG ? 'ON' : 'OFF'}`);
  console.log(`Journal: connecting to ${JOURNAL_WS_URL}`);
  // Fixed-cadence host-CPU sampler. Owns the baseline so journalStatus's
  // many-per-tick reads never corrupt it; .unref()'d so it doesn't hold the
  // process open. cpu_pct appears once the first interval has a valid diff.
  // Gated on JOURNAL_ENABLED: the sampler exists only to feed status.vitals on
  // journal frames, so there's nothing to sample for when journal mode is off.
  if (JOURNAL_ENABLED) startCpuSampler(HOST_VITALS_SAMPLE_MS, publishBoxVitals);
  // box_status heartbeat, every box: the account meters (no session needed
  // to change them — the same login can be in use elsewhere) must not go
  // stale on an idle box. Codex lines refresh on their own throttle where
  // Codex runs; Claude lines per claudeLimitsHeartbeatDue (live fallback
  // or just before a weekly reset on a recently active box). Both
  // re-publish on their own when new lines land; the publish below carries
  // whatever is cached so the heartbeat itself stays cheap. publishBoxStatus is a no-op while
  // disconnected (sendRoomOp refuses), so this only reports while connected.
  _boxStatusRepublishHandle = setInterval(() => {
    if (codexSpawnable()) refreshCodexLimits();
    heartbeatClaudeLimits();
    publishBoxStatus('heartbeat');
  }, BOX_STATUS_REPUBLISH_MS);
  if (typeof _boxStatusRepublishHandle.unref === 'function') _boxStatusRepublishHandle.unref();
  // Retention: the relocated codex-viz sink tree lives outside Claude Code's
  // pruned project dirs, so its unredacted JSONL would accumulate forever.
  // Best-effort age-based sweep at boot (never throws).
  if (process.env.MATRON_CODEX_VIZ === '1') {
    const pruned = pruneStaleCodexSinks();
    if (pruned > 0) console.log(`Pruned ${pruned} stale codex-viz sink dir(s)`);
  }
  // Short links: drop codes that expired while the bridge was down (each
  // new link prunes too; this covers a store nobody writes to for a while).
  try { shortLinkWriter?.prune(); } catch (err) { console.warn(`[short-links] could not prune the store: ${err.message}`); }
  // And delete set-aside corrupt copies once no token in them can be live,
  // even with short links turned off since.
  {
    const deleted = createShortLinkWriter({ file: shortLinksFile() }).pruneCorrupt();
    if (deleted > 0) console.log(`[short-links] deleted ${deleted} expired corrupt store cop${deleted === 1 ? 'y' : 'ies'}`);
  }
  // Last: turn any marker left behind by the previous process into a "Carry on"
  // card. After timerStore.init() so a re-armed timer's own resume can't race
  // the reconciliation for the same convo, and safe with respect to the journal
  // socket — the publisher is constructed (and connect()ed) at module load and
  // queues frames FIFO until hello_ok, exactly as the eager control-convo
  // upsert above relies on, so nothing is dropped by publishing here.
  publishRestartCarryOnCards();
  // After the carry-on cards: a self-restart for new code must never land
  // before the previous process's interruptions have been surfaced.
  startCodeUpdateWatcher();
  startHeapGuard();
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});

// Async shutdown that SETTLES in-flight release frames before exit (loop #536,
// spec §4). Idempotent: a second signal short-circuits via `shuttingDown`. The
// outbound queue is drained (or the bounded flush timeout elapses — a dead
// socket can't hang shutdown), so a clean restart delivers pending releases
// inline; anything still unsettled is durable in the outbox and reconciled on
// next boot.
// `exitCode` is 0 for a stop and CODE_UPDATE_EXIT_CODE for a self-restart
// onto new code: launchd relaunches only after a non-zero exit.
let shuttingDown = false;
async function gracefulShutdown(signal, { exitCode = 0 } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (signal === 'SIGINT') console.log('\nShutting down...');
  if (_boxStatusRepublishHandle) { clearInterval(_boxStatusRepublishHandle); _boxStatusRepublishHandle = null; }
  // Everything is inside try/finally so a throw from ANY step (sampler, session
  // kill, or the flush) still reaches process.exit(exitCode). Previously stopCpuSampler
  // / killSession ran outside the try, so a throw there rejected the promise the
  // signal handlers ignore, and the process never exited (unhandled rejection).
  try {
    // Last box-status report before this process goes: with the host
    // idle-stopping the VM right after, these are the numbers every client
    // will see for this box until it wakes again — so they are re-read first
    // when stale (bounded wait). Sent before the sessions are killed so
    // `activity` still describes what was running.
    // Best effort: a background-work lease this process can no longer renew
    // is dropped now (silently) rather than left to run out; the flush below
    // sends it.
    for (const [, session] of sessions) {
      if (sessionStateLatch.latched(session)?.background) sessionStateLatch.setBackground(session, null);
    }
    await peopleChats.stop();
    await refreshLimitsBeforeShutdown(signal);
    publishBoxStatus('shutdown');
    stopCpuSampler();
    for (const [, session] of sessions) {
      killSession(session);
    }
    powerHold.stop();
    await journalPublisher.flush({ timeoutMs: FLUSH_TIMEOUT_MS });
  } catch (e) {
    try { console.warn(`[shutdown] failed: ${e?.message ?? String(e)}`); } catch { /* ignore */ }
  } finally {
    process.exit(exitCode);
  }
}

// A rejected promise nobody handled would otherwise end the process, and
// every session with it.
installUnhandledRejectionLogger(process);
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
// Windows: Ctrl+Break in a console run. SIGTERM can be listened for but is
// never delivered there; the supervised path is POST /shutdown instead.
if (process.platform === 'win32') process.on('SIGBREAK', () => { void gracefulShutdown('SIGBREAK'); });
