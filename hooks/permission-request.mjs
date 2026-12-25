#!/usr/bin/env node
// PermissionRequest hook the bridge adds (inline --settings) to interactive
// Claude sessions that run in auto mode. Claude runs it when it would show a
// permission dialog; the hook asks the user on a Matron card with the exact
// tool input and prints Claude's allow or deny (lib/permission-request-hook.js).
// Fail CLOSED: an unreadable input or any error prints a deny, never an allow.
import {
  answerPermissionRequest,
  parsePermissionRequestArgs,
  permissionRequestHookOutput,
} from '../lib/permission-request-hook.js';
import { resolvePermissionTimeoutMs } from '../lib/permission-prompt.js';
import { readApiHeaderFile } from '../lib/api-header-file.js';
import { readStdinText } from './hook-util.mjs';

async function main() {
  let hookInput;
  try {
    hookInput = JSON.parse(await readStdinText());
  } catch {
    return permissionRequestHookOutput({ behavior: 'deny', message: 'Matron could not read this permission request, so it was denied.' });
  }
  const { port, room, auth, timeoutMs } = parsePermissionRequestArgs(process.argv.slice(2));
  return answerPermissionRequest({
    hookInput,
    port,
    room,
    headers: readApiHeaderFile(auth),
    timeoutMs: resolvePermissionTimeoutMs(timeoutMs),
  });
}

let output;
try {
  output = await main();
} catch (err) {
  output = permissionRequestHookOutput({ behavior: 'deny', message: `Permission relay error: ${err?.message || err}` });
}
if (output) process.stdout.write(JSON.stringify(output));
process.exit(0);
