// Claude's PermissionRequest hook for interactive sessions in auto mode
// (hooks/permission-request.mjs). Claude runs it whenever it would show a
// permission dialog, with the exact tool name and input. The hook sends the
// request through the same bridge route as print mode's permission_request
// MCP tool (POST /permission-request, then GET /permission-request/:id), so
// the user gets the same Matron card, and Claude takes its answer instead of
// waiting on its own dialog. Fails closed: anything that goes wrong denies.
import { classifyPermissionPostResponse, permissionInputRefusal, DEFAULT_PERMISSION_TIMEOUT_MS } from './permission-prompt.js';

// Tools whose "permission" dialog is really a question for the user: they
// keep Claude's own screen, which the prompt detector already handles.
export const PERMISSION_REQUEST_PASSTHROUGH_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

export const PERMISSION_REQUEST_POLL_MS = 500;
export const PERMISSION_REQUEST_FETCH_TIMEOUT_MS = 10000;
// The bridge answers the POST only once the card has reached the chat, and
// Claude is waiting on the hook anyway: a slow journal send must not deny.
export const PERMISSION_REQUEST_POST_TIMEOUT_MS = 60000;

export function permissionRequestHookOutput(decision) {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

function deny(message) {
  return permissionRequestHookOutput({ behavior: 'deny', message });
}

// The hook's command-line arguments, baked in by the bridge at spawn (never
// read from the environment, which a settings `env` block can reach).
export function parsePermissionRequestArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === '--port') out.port = argv[i + 1];
    if (argv[i] === '--room') out.room = argv[i + 1];
    if (argv[i] === '--auth') out.auth = argv[i + 1];
    if (argv[i] === '--timeout-ms') out.timeoutMs = argv[i + 1];
  }
  return out;
}

// The hook output for one PermissionRequest, or null to leave Claude's own
// dialog in place (the pass-through tools). `headers` are the session's
// loopback API auth headers.
export async function answerPermissionRequest({
  hookInput,
  port,
  room,
  headers = {},
  timeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  pollMs = PERMISSION_REQUEST_POLL_MS,
  fetchTimeoutMs = PERMISSION_REQUEST_FETCH_TIMEOUT_MS,
  postTimeoutMs = PERMISSION_REQUEST_POST_TIMEOUT_MS,
}) {
  const toolName = hookInput?.tool_name;
  if (typeof toolName !== 'string' || toolName === '') {
    return deny('Matron could not tell which tool this permission request is for, so it was denied.');
  }
  if (PERMISSION_REQUEST_PASSTHROUGH_TOOLS.has(toolName)) return null;
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || !room) {
    return deny('The Matron permission hook is misconfigured, so the request was denied.');
  }
  const input = hookInput.tool_input ?? {};
  // The card shows the whole input and "Allow once" releases exactly that
  // input, so a call the card could only show in part is refused before any
  // card is minted (the same rule as the MCP tool).
  const refusal = permissionInputRefusal(toolName, input);
  if (refusal) return deny(refusal);
  const base = `http://127.0.0.1:${portNum}`;
  const allow = () => permissionRequestHookOutput({ behavior: 'allow', updatedInput: input });
  try {
    const postRes = await fetchImpl(`${base}/permission-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ roomId: room, toolName, input }),
      signal: AbortSignal.timeout(postTimeoutMs),
    });
    if (!postRes.ok) return deny(`Matron bridge rejected the permission request (HTTP ${postRes.status}).`);
    const mapped = classifyPermissionPostResponse(await postRes.json());
    if (mapped.action === 'allow') return allow();
    if (mapped.action === 'deny') return deny(mapped.message);
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(pollMs);
      // Transient poll failures (a bridge restart, a timeout) retry until the
      // deadline; only the deadline itself resolves the request (deny).
      let status;
      try {
        const pollRes = await fetchImpl(`${base}/permission-request/${encodeURIComponent(mapped.requestId)}`, {
          headers: { ...headers },
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
        if (!pollRes.ok) continue;
        status = await pollRes.json();
      } catch {
        continue;
      }
      if (status?.answered) {
        return status.behavior === 'allow'
          ? allow()
          : deny(status.message || 'The user denied this tool use from Matron.');
      }
    }
    return deny(`The user did not answer the permission prompt within ${Math.round(timeoutMs / 60000)} minutes. You may continue other work that does not need this permission.`);
  } catch (err) {
    return deny(`Permission relay error: ${err?.message || err}`);
  }
}
