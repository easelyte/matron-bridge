// Secrets for local MCP extras.
//
// An extra's config can name a secret instead of holding a literal:
//
//   "env": { "CIRCLECI_TOKEN": { "secret": "circleci-token" } }   (stdio server)
//
// The value comes from the user through the request_secret secure form (with
// `store_as`), lands in one 0600 file per name in a 0700 directory outside the
// repo, and is read only when a server starts, by bin/mcp-secret-exec.js, into
// that server's own environment. It is kept out of chat, config files, argv,
// logs and the agent's environment. It is NOT protected from the agent's file
// tools: agents run as the same user as the bridge, so one can still read the
// secret file or the server's /proc environment. Real isolation (a separate
// system user, or a proxy that holds the token) is a follow-up.
//
// Only stdio servers are supported. An HTTP server's bearer token would have to
// sit in the agent process's environment, which the agent's tools can read, so
// a secret ref on a server without a `command` (including `bearerToken`) is
// unsupported and that server is dropped.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Lower-case words joined by single dashes. No underscore, so a name maps to
// an environment variable name without two names colliding.
const SECRET_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SECRET_NAME_MAX_LENGTH = 64;

export function isValidSecretName(name) {
  return typeof name === 'string' && name.length <= SECRET_NAME_MAX_LENGTH && SECRET_NAME.test(name);
}

// `{ secret: "<name>" }` — the only shape that names a secret.
export function isSecretRef(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && typeof value.secret === 'string';
}

// A server that names a secret but cannot be started through the wrapper.
export function isUnsupportedSecretServer(server) {
  return serverSecretRefs(server).length > 0 && typeof server?.command !== 'string';
}

// Names of the secrets one server definition refers to (env values and
// bearerToken), in source order.
export function serverSecretRefs(server) {
  if (!server || typeof server !== 'object') return [];
  const names = [];
  for (const v of Object.values(server.env && typeof server.env === 'object' ? server.env : {})) {
    if (isSecretRef(v)) names.push(v.secret);
  }
  if (isSecretRef(server.bearerToken)) names.push(server.bearerToken.secret);
  return names;
}

// The 0600-file store. `dir` is created 0700 on first write.
export function createMcpSecretStore({ dir, fsImpl = fs } = {}) {
  if (!dir) throw new Error('createMcpSecretStore: dir is required');
  const fileFor = (name) => (isValidSecretName(name) ? path.join(dir, name) : null);
  return {
    dir,
    fileFor,
    // A stored secret exists when its file is a readable file with something
    // other than whitespace in it.
    has(name) {
      const p = fileFor(name);
      if (!p) return false;
      // One read, no stat first: a directory or a missing file just throws.
      try { return fsImpl.readFileSync(p, 'utf-8').trim() !== ''; } catch { return false; }
    },
    // The stored value, for callers that must have it. Trailing line ends are
    // not part of a token.
    read(name) {
      const p = fileFor(name);
      if (!p) return null;
      try { return fsImpl.readFileSync(p, 'utf-8').replace(/[\r\n]+$/, ''); } catch { return null; }
    },
    write(name, value) {
      const p = fileFor(name);
      if (!p) throw new Error('invalid secret name');
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // mkdir leaves an existing directory's mode alone.
      try { fsImpl.chmodSync(dir, 0o700); } catch { /* not supported on every platform */ }
      // A temp file nobody planted: `wx` fails on an existing path (or a
      // symlink there) instead of writing through it.
      const tmp = `${p}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        fsImpl.writeFileSync(tmp, value, { flag: 'wx', mode: 0o600 });
        fsImpl.renameSync(tmp, p);
      } catch (e) {
        try { fsImpl.unlinkSync(tmp); } catch { /* nothing to clean up */ }
        throw e;
      }
      return p;
    },
  };
}

// Problems with the secret refs and catalogue metadata in a merged config,
// for a boot-time warning. Never throws.
export function validateMcpExtras(config) {
  const problems = [];
  for (const [name, server] of Object.entries(config?.mcpServers || {})) {
    if (serverSecretRefs(server).length) problems.push(`mcpServers["${name}"] uses a secret ref; refs are only supported inside mcpExtras, so this server is dropped`);
  }
  for (const [ex, group] of Object.entries(config?.mcpExtras || {})) {
    if (!group || typeof group !== 'object') { problems.push(`mcpExtras["${ex}"] is not an object`); continue; }
    const { _meta: meta, ...servers } = group;
    if (meta !== undefined) {
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) problems.push(`mcpExtras["${ex}"]._meta must be an object`);
      else {
        if (meta.description !== undefined && typeof meta.description !== 'string') problems.push(`mcpExtras["${ex}"]._meta.description must be a string`);
        if (meta.ram !== undefined && !(Number.isFinite(meta.ram) && meta.ram >= 0)) problems.push(`mcpExtras["${ex}"]._meta.ram must be a number of MB`);
        if (meta.needsSecret !== undefined && typeof meta.needsSecret !== 'boolean') problems.push(`mcpExtras["${ex}"]._meta.needsSecret must be a boolean`);
      }
    }
    for (const [sn, server] of Object.entries(servers)) {
      if (isUnsupportedSecretServer(server)) problems.push(`mcpExtras["${ex}"]["${sn}"] uses a secret ref on a server without a command (HTTP bearer tokens are not supported yet), so this server is dropped`);
      for (const n of serverSecretRefs(server)) {
        if (!isValidSecretName(n)) problems.push(`mcpExtras["${ex}"]["${sn}"] names an invalid secret "${n}" (lower-case words joined by dashes)`);
      }
      for (const [k, v] of Object.entries(server?.env && typeof server.env === 'object' ? server.env : {})) {
        if (v !== null && typeof v === 'object' && !isSecretRef(v)) problems.push(`mcpExtras["${ex}"]["${sn}"].env.${k} must be a string or a { "secret": "<name>" } ref`);
      }
    }
  }
  return problems;
}

// Every secret name any extra refers to: the names a `store_as` may take.
export function referencedSecretNames(config) {
  const names = new Set();
  for (const group of Object.values(config?.mcpExtras || {})) {
    if (!group || typeof group !== 'object') continue;
    for (const [k, server] of Object.entries(group)) {
      if (k === '_meta' || isUnsupportedSecretServer(server)) continue;
      for (const n of serverSecretRefs(server)) if (isValidSecretName(n)) names.add(n);
    }
  }
  return [...names];
}

// The chat line for an extra left out of a session.
export function skippedExtraNotice({ extra, missing = [], invalid = [] }) {
  if (invalid.length) {
    return `The "${extra}" extra names an invalid secret (${invalid.map(n => `"${n}"`).join(', ')}) and was left out of this session. Fix the config: secret names are lower-case words joined by dashes.`;
  }
  return `The "${extra}" extra needs a secret and was left out of this session. Ask the agent to request ${missing.map(n => `"${n}"`).join(', ')} securely (request_secret with store_as), then restart the session.`;
}
