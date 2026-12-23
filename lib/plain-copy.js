// Plain-English copy mode. Off unless MATRON_PLAIN_COPY=1.
//
// One map from a key to a function that builds the plain version of a
// user-facing text. A call site reads `plain('key', args) ?? <existing text>`:
// with the switch off, or for an unknown key, `plain` returns undefined and
// the existing text is used unchanged. Keep this file the only place that
// holds the plain wording so call sites stay one-line and easy to rebase.
//
// Rules for the texts here: short sentences, "your assistant" instead of the
// agent's product name, no tool names, ids, paths, commands or raw errors in
// the headline or body. One exception: a Codex approval card shows the
// command it asks to run in its headline. A raw detail that matters goes after a blank line
// under "Details:", short and truncated. Tool permission cards include the
// full input preview there. No em-dashes.

const DETAILS_MAX = 200;

export function plainCopyEnabled(env = process.env) {
  return env.MATRON_PLAIN_COPY === '1';
}

const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const cut = (value, max = DETAILS_MAX) => {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const details = (...parts) => {
  const body = parts.map(part => cut(String(part ?? "").replace(/`/g, ""))).filter(Boolean).join('\n');
  return body ? `\n\nDetails:\n${body}` : '';
};
const base = value => oneLine(value).split(/[\\/]/).filter(Boolean).pop() || '';
const minutes = ms => {
  const m = Math.max(1, Math.round(Number(ms) / 60000));
  return m < 60 ? `${m} ${m === 1 ? 'minute' : 'minutes'}` : `${Math.round(m / 60)} ${Math.round(m / 60) === 1 ? 'hour' : 'hours'}`;
};
const plural = (n, one, many) => (Number(n) === 1 ? one : many);
const who = person => oneLine(person) || 'Someone';

function fileNames(fileChanges) {
  const raw = Array.isArray(fileChanges) ? fileChanges.map(c => (typeof c === 'string' ? c : c?.path))
    : fileChanges && typeof fileChanges === 'object' ? Object.keys(fileChanges) : [];
  return [...new Set(raw.map(base).filter(Boolean))];
}

function approvalCopy({ params = {} } = {}) {
  const lines = [];
  const extra = [];
  if (params.fileChanges && fileNames(params.fileChanges).length) {
    const names = fileNames(params.fileChanges);
    const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
    lines.push(`Your assistant wants to change ${shown}.`);
  } else if (params.command) {
    // The command stays in the headline: the user decides on what will run.
    lines.push(`Your assistant wants to run: ${cut(params.command, 300)}`);
  } else if (params.networkApprovalContext) {
    const host = oneLine(params.networkApprovalContext.host || params.networkApprovalContext.hostname);
    lines.push(host ? `Your assistant wants to use the internet to reach ${host}.` : 'Your assistant wants to use the internet.');
  } else if (params.permissions) {
    const wantsNet = params.permissions.network && params.permissions.network.enabled !== false;
    const wantsFiles = params.permissions.fileSystem || params.permissions.file_system;
    lines.push(wantsFiles && !wantsNet ? 'Your assistant wants more access to your files.'
      : wantsNet && !wantsFiles ? 'Your assistant wants to use the internet.'
        : 'Your assistant wants some extra access on your computer.');
    extra.push(JSON.stringify(params.permissions));
  } else {
    lines.push('Your assistant wants to do something on your computer.');
  }
  if (params.grantRoot) lines.push(`It may also change other files in the folder ${base(params.grantRoot)}.`);
  if (params.reason) lines.push(`Why: ${cut(params.reason, 300)}`);
  if (params.cwd) extra.push(`Folder: ${params.cwd}`);
  return `${lines.join('\n')}${details(...extra)}`;
}

// The approval buttons keep their usual labels; the aliases still answer a
// typed reply in the plain words.
export const APPROVAL_BUTTONS = [
  { label: 'Allow once', aliases: ['Allow this once'] },
  { label: 'Allow for session', aliases: ['Allow until I close this chat'] },
  { label: 'Deny', aliases: ['Don’t allow', "Don't allow"] },
];

function permissionAction(toolName = '') {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) {
    const server = mcp[1].replace(/^claude_ai_/, '').replaceAll('_', ' ');
    return `use ${server} (${mcp[2].replaceAll('_', ' ')})`;
  }
  switch (toolName) {
    case 'Bash': return 'run a command';
    case 'Read': return 'read a file';
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit': return 'change a file';
    case 'WebFetch': return 'open a web page';
    case 'WebSearch': return 'search the web';
    default: return `use ${toolName}`;
  }
}

const COPY = {
  permissionQuestion: ({ toolName, preview = '' }) =>
    `Your assistant wants to ${permissionAction(toolName)}.\n\nDetails:\n${toolName}\n${preview}`,
  permissionAllow: () => 'Allow once',
  permissionAlways: () => 'Allow for session',
  permissionDeny: () => 'Deny',
  permissionAnswered: ({ toolName, verdict }) => {
    const tool = permissionAction(toolName).replace(/^use /, '');
    if (verdict === 'always') return `Allowed for this session: ${tool}.`;
    if (verdict === 'deny') return `Denied: ${tool}.`;
    return `Allowed once: ${tool}.`;
  },

  // Codex approval and question cards (lib/codex-prompts.js).
  codexApproval: approvalCopy,
  codexSecret: () => 'Your assistant asked for a password or secret. I can’t take it here. Ask it to send you a private form instead.',
  codexUrlQuestion: ({ message, url }) => `${oneLine(message) || 'Your assistant needs you to open a page.'}\nOpen this page, finish there, then tap Done.\n${url}`,
  codexFieldQuestion: ({ message, field }) => {
    const title = oneLine(field?.title);
    const desc = oneLine(field?.description);
    return `${oneLine(message) || 'Your assistant needs an answer:'}${title ? `\n${title}` : ''}${desc ? `\n${desc}` : ''}`;
  },
  codexFormUnsupported: () => 'Your assistant asked a question I can’t show here, so I said no. You can ask it to put the question in a message instead.',
  codexFormRich: () => 'Your assistant asked for something I can’t take here, so I said no. For a password or secret, ask it to send you a private form.',
  codexExpired: () => 'Your assistant was waiting for your answer, but it took too long, so I said no. Ask it to try again.',
  codexQuestionPrefix: ({ index, total }) => `Question ${index} of ${total}: `,

  // Codex session and delivery notices (index.js, lib/codex-app-wiring.js).
  codexPickOption: () => 'Please tap one of the options above, or tap Stop to cancel.',
  codexDeliveryUncertain: () => 'I’m not sure your assistant got your message. I kept it. Check the chat before you send it again.',
  codexInterrupt: () => '⏹ Stopping your assistant now. One moment.',
  codexError: ({ span }) => `⚠️ Codex hit a problem and kept going.${details(span)}`,
  codexTurnFailed: ({ span }) => `⚠️ Codex hit a problem and stopped. Send a message to try again.${details(span)}`,
  slowTool: ({ elapsedMs }) => `⏳ Still working (${minutes(elapsedMs)} so far). Tap Stop if it seems stuck.`,
  slowToolSummary: ({ elapsedMs }) => `Still working (${minutes(elapsedMs)})`,
  compactStart: () => '🗜️ Compacting this chat so your assistant can keep working.',
  compactDone: () => '✅ Chat compacted.',
  loginInterrupted: () => 'Signing in didn’t finish. Tap Log in to try again.',
  reconnected: () => 'Your assistant reconnected. Some helper tasks were interrupted and may show up again.',
  helperLimit: () => 'Your assistant has more helper tasks running than I can show. They keep running.',
  helperRecordFailed: () => 'Your assistant started a helper task that I can’t show. It keeps running.',
  loginDone: () => '✅ You’re signed in. You can send messages now. If something failed, send it again.',
  loginFailed: ({ error }) => `Signing in didn’t work. Tap Log in to try again.${details(error)}`,

  // Steering, stopping, and process exits.
  steerSent: () => '↪ Your assistant will see this after its current step.',
  stopping: () => '⏹ Stopping…',
  stillStopping: () => 'Still stopping…',
  nothingToStop: () => 'Nothing to stop.',
  sessionCrashRestart: ({ exitCode, attempt }) => `This chat stopped unexpectedly and restarted by itself.${details(
    exitCode == null ? '' : `Exit code: ${exitCode}`,
    attempt == null ? '' : `Attempt: ${attempt}/3`,
  )}`,
  sessionEnded: ({ exitCode }) => `This chat ended.${details(exitCode == null ? '' : `Exit code: ${exitCode}`)}`,

  // Messages from other people when the assistant cannot take them.
  foreignNotDeliveredTracker: ({ person }) => `⚠️ ${who(person)} wrote to you, but your assistant can’t reply to other people yet. Their message is saved.`,
  foreignNotDeliveredPerson: ({ person }) => `⚠️ ${who(person)} wrote to you, but your assistant can’t reply to other people yet. Their message is saved.`,
  foreignRoomDeclined: ({ name }) => `⚠️ ${oneLine(name) || 'Someone'} asked to chat with your assistant, but it can’t do that yet, so I turned it down.`,
  foreignNotRun: () => '⚠️ That wasn’t done. Your assistant can’t act on requests from other people yet.',
  foreignGateBlocked: () => '⚠️ Someone wrote to you, but I couldn’t pass it on safely on this computer. Their message is saved.',
  foreignAnswerLost: () => '⚠️ Your answer didn’t reach your assistant. Nothing was done. Try again.',
  foreignCommentLost: ({ person }) => `⚠️ ${who(person)} left a comment, but your assistant couldn’t get it yet. It’s saved.`,

  // Restart and wake-up notices (index.js).
  restartNoteResumed: () => '🔄 Matron restarted. Picking this chat back up where it left off.',
  restartNoteCard: () => '⚠️ Matron restarted and couldn\'t pick this chat back up. Tap Continue to carry on.',
  restartContinue: () => '▶️ Continue',
  restartAutoResume: () => '🔄 Matron updated itself while this chat was working. Carrying on automatically.',
  restartAutoResumeOperator: () => '🔄 Matron restarted while this chat was working. Carrying on automatically.',
  restartCardTurn: () => '⚠️ Matron restarted while your assistant was working, so the work stopped. Tap Continue to pick it back up.',
  restartCardBackground: ({ note }) => `⚠️ Matron restarted and stopped the work running in the background. Tap Continue to pick it back up.${note ? `\n\nYour note: ${cut(note, 400)}` : ''}`,
  restartCardForeign: ({ person }) => `⚠️ Matron restarted while ${who(person)}’s request was being handled. Tap to carry on. Their request is still in it.`,
  restartPending: () => '⏳ This chat is about to restart. Waiting messages go in after it.',
  restartingChat: () => '🔄 Restarting this chat...',
  resumeIdle: () => '⏳ Waking this chat up. Your message will go through when it\'s ready.',
  resumeSecret: () => '⏳ Waking this chat up to pass on what you just entered.',
  resumeLimit: () => '⏳ Your limit is back. Carrying on where I stopped.',
  roomWake: () => '⏳ Waking this chat up to pass on a message from another chat.',
  inviteWake: () => '⏳ Waking this chat up to handle a request from another assistant.',
  accountLocked: () => 'Matron is locked. Chats are paused until you unlock it.',
  signedApprovalOnly: () => '🔒 This box only starts chats you approve with Face ID. Use the New Chat button.',

  // Delivery failures (index.js, lib/room-delivery.js).
  convoGone: () => '⚠️ I can’t open that chat any more.',
  carryOnFailed: ({ error }) => `⚠️ I couldn’t carry on. Try again.${details(error)}`,
  messageNotSent: ({ error }) => `⚠️ Your message didn’t go through. Try again.${details(error)}`,
  answerNotSent: ({ error }) => `⚠️ Your answer didn’t go through. Try again.${details(error)}`,
  queueUndelivered: ({ count }) => (count > 1
    ? `⚠️ Your ${count} waiting messages weren’t sent because the chat ended. Send them again.`
    : '⚠️ Your waiting message wasn’t sent because the chat ended. Send it again.'),
  roomQueued: () => '⏳ Waiting. Your assistant is busy. Your message goes in when it finishes.',
  roomMuted: () => '🔇 Not sent: this chat is switched off.',
  roomDeliveryFailed: ({ count }) => `⚠️ Couldn’t pass on ${count} waiting ${plural(count, 'message', 'messages')}. ${plural(count, 'It’s', 'They’re')} saved, and your assistant can read ${plural(count, 'it', 'them')} later.`,
  roomMutedDropped: ({ count }) => `🔇 Chat turned off. ${count} waiting ${plural(count, 'message was', 'messages were')} not delivered.`,
};

export function plain(key, args = {}, env = process.env) {
  if (!plainCopyEnabled(env)) return undefined;
  const build = COPY[key];
  if (typeof build !== 'function') return undefined;
  try { return build(args ?? {}); } catch { return undefined; }
}

export const PLAIN_COPY_KEYS = Object.freeze(Object.keys(COPY));
