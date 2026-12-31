import { CONNECTORS_EXTRA, CONNECTOR_SERVER_PREFIX, connectorServerId } from './claudeai-connectors.js';
import { integrationCatalogue } from './integration-catalogue.js';
import { mcpExtrasCatalogue } from './mcp-config.js';
import { isUnsupportedSecretServer, serverSecretRefs } from './mcp-secrets.js';

const MAX_ROWS = 64;
const MAX_SERVICE_NAME = 80;
const MAX_TOOL_DESCRIPTION = 200;
const CHECKED_AT_INTERVAL_MS = 60 * 60 * 1000;
// Not tools somebody would set up: the connectors flag (its services are listed
// one by one) and sending files in chat, which is part of the bridge itself.
const UNLISTED_EXTRAS = [CONNECTORS_EXTRA, 'share'];
const CONNECTOR_DISPLAY_PREFIX = /^claude\.ai +/i;
const FAILED_STATUSES = new Set(['failed', 'needs-auth', 'disabled']);

export const serviceId = (name) => connectorServerId(name).slice(CONNECTOR_SERVER_PREFIX.length).toLowerCase();
const displayName = (name) => name.trimStart().replace(CONNECTOR_DISPLAY_PREFIX, '').trimEnd().slice(0, MAX_SERVICE_NAME);
const extraWhen = (isDefault) => isDefault ? 'every_chat' : 'per_chat';

function serviceAccess(id, allowed) {
  if (!allowed.length) return null;
  const catalogue = integrationCatalogue.get(id);
  if (allowed.some((tool) => catalogue?.write.has(tool))) return 'write';
  return allowed.every((tool) => catalogue?.read.has(tool)) ? 'read' : 'unknown';
}

function configuredServices(config, policy) {
  const services = new Map();
  for (const name of Object.keys(config?.connectors ?? {})) {
    const server = connectorServerId(name);
    if (name.startsWith('_') || !Object.hasOwn(policy?.servers ?? {}, server)) continue;
    const id = serviceId(name);
    const display = displayName(name);
    if (!id || !display) continue;
    const servers = services.get(id)?.servers ?? new Map();
    servers.set(server, policy.servers[server]);
    services.set(id, { name: display, servers });
  }
  return services;
}

// The gate matches a server's exact name, so once the real one is known, an entry
// spelled with other capitals allows nothing.
function allowedTools(definition, row) {
  if (!definition) return [];
  return row ? definition.servers.get(connectorServerId(row.name)) ?? [] : [...definition.servers.values()].flat();
}

function isObservation(row) {
  return typeof row?.id === 'string' && /^[a-z0-9_-]+$/.test(row.id)
    && typeof row.name === 'string' && row.name.length > 0 && row.name.length <= MAX_SERVICE_NAME
    && (row.connected === null ? row.checked_at === null
      : typeof row.connected === 'boolean' && Number.isSafeInteger(row.checked_at) && row.checked_at >= 0);
}

// File access belongs to the caller. Invalid or inaccessible state is empty.
export function readIntegrationsState(read) {
  try {
    const state = JSON.parse(read());
    if (typeof state?.login === 'string' && Array.isArray(state.services) && state.services.every(isObservation)) return state;
  } catch { /* no usable state */ }
  return { login: '', services: [] };
}

export function createIntegrationsReportStore({ config, policy, defaultExtras = [], state = { login: '', services: [] } } = {}) {
  const configured = configuredServices(config, policy);
  let login = state.login;
  const observed = new Map(state.services.map(({ id, name, connected, checked_at }) => [id, { id, name, connected, checked_at }]));
  const defaults = new Set(defaultExtras);
  const catalogue = new Map(mcpExtrasCatalogue(config).map(({ name, description }) => [name, description]));
  for (const name of UNLISTED_EXTRAS) catalogue.delete(name);
  const extras = [...catalogue.keys()].sort().slice(0, MAX_ROWS)
    .map((name) => ({
      id: name,
      name: name.charAt(0).toUpperCase() + name.slice(1),
      description: catalogue.get(name)?.slice(0, MAX_TOOL_DESCRIPTION) ?? null,
      when: extraWhen(defaults.has(name)),
      refs: Object.entries(config.mcpExtras[name] ?? {})
        .filter(([key, server]) => key !== '_meta' && !isUnsupportedSecretServer(server))
        .flatMap(([, server]) => serverSecretRefs(server)),
    }));
  const requiredSecrets = [...new Set(extras.flatMap(({ refs }) => refs))];
  let blocked = null;

  // What was seen belongs to one Claude login. `current` is any string that
  // changes with it.
  function useLogin(current) {
    if (login === current) return;
    login = current;
    observed.clear();
  }

  return {
    requiredSecrets,
    noteInit(event, { connectorsOn, at, login: current = '' } = {}) {
      if (connectorsOn !== true || event?.type !== 'system' || event.subtype !== 'init'
        || !Array.isArray(event.mcp_servers) || !Number.isSafeInteger(at) || at < 0) return false;
      useLogin(current);
      const seen = new Set();
      let changed = false;
      for (const entry of event.mcp_servers) {
        if (typeof entry?.name !== 'string' || !CONNECTOR_DISPLAY_PREFIX.test(entry.name)) continue;
        const id = serviceId(entry.name);
        const name = displayName(entry.name);
        if (!id || !name) continue;
        seen.add(id);
        const previous = observed.get(id);
        let connected = previous?.connected ?? null;
        let checked_at = previous?.checked_at ?? null;
        if (entry.status === 'connected' || FAILED_STATUSES.has(entry.status)) {
          connected = entry.status === 'connected';
          checked_at = at;
        }
        if (previous?.name === name && previous.connected === connected && previous.checked_at === checked_at) continue;
        observed.set(id, { id, name, connected, checked_at });
        changed = true;
      }
      // No claude.ai entry at all usually means the list did not load, so it says
      // nothing about any one service.
      if (seen.size === 0) return false;
      for (const [id, row] of observed) {
        if (seen.has(id) || (row.connected === false && row.checked_at === at)) continue;
        if (configured.has(id)) observed.set(id, { ...row, connected: false, checked_at: at });
        else observed.delete(id);
        changed = true;
      }
      return changed;
    },
    noteBlocked(code) {
      if (blocked === code) return false;
      blocked = code;
      return true;
    },
    snapshot() {
      return { login, services: [...observed.values()].map((row) => ({ ...row })) };
    },
    // `codex` is the last read of Codex's services (lib/codex-integrations.js);
    // `unlisted` says whether a service it left out is known to be disconnected.
    build({ storedSecrets = new Set(), login: current = '', codex = null } = {}) {
      useLogin(current);
      // Configured services first, then what Codex has connected, so others
      // can't push one off a full list.
      const own = [...configured.keys()].sort().slice(0, MAX_ROWS);
      const connected = (codex?.rows ?? []).slice(0, MAX_ROWS - own.length);
      const others = [...observed.keys()].filter((id) => !configured.has(id)).sort()
        .slice(0, MAX_ROWS - own.length - connected.length);
      const ids = [...own, ...others].sort();
      const services = ids.map((id) => {
        const row = observed.get(id);
        const definition = configured.get(id);
        const allowed = allowedTools(definition, row);
        return {
          id,
          agent: 'claude',
          name: row?.name ?? definition.name,
          connected: row?.connected ?? null,
          checked_at: row?.checked_at ?? null,
          when: allowed.length ? extraWhen(defaults.has(CONNECTORS_EXTRA)) : 'off',
          access: serviceAccess(id, allowed),
          blocked,
        };
      });
      if (codex) {
        const listed = new Set(codex.rows.map((row) => row.id));
        const off = services.filter(({ id }) => !listed.has(id) && id.length <= 64)
          .map(({ id, name }) => ({
            id, agent: 'codex', name, connected: codex.unlisted, checked_at: codex.checked_at, when: 'off', access: null, blocked: null,
          }));
        services.push(...connected, ...off.slice(0, MAX_ROWS - services.length - connected.length));
      }
      const tools = extras.map(({ refs, ...row }) => ({
        ...row,
        needs_key: refs.some((name) => !storedSecrets.has(name)),
      }));
      return { op: 'integrations_report', v: 1, services, tools };
    },
  };
}

export function createIntegrationsReporter({ publisher, build, now = Date.now, warn = () => {} }) {
  let lastSent = null;
  const warned = new Set();
  function warnOnce(stage) {
    if (warned.has(stage)) return;
    warned.add(stage);
    try { warn(`[integrations-report] ${stage} failed`); } catch { /* diagnostics are best-effort */ }
  }

  return function publish({ reconnect = false } = {}) {
    if (reconnect) lastSent = null;
    let stage = 'build';
    try {
      if (publisher.integrationsSupported() !== true) return false;
      const report = build();
      const full = JSON.stringify(report);
      const content = JSON.stringify(report, (key, value) => key === 'checked_at' ? undefined : value);
      const at = now();
      if (lastSent?.full === full) return false;
      if (lastSent?.content === content && at - lastSent.at < CHECKED_AT_INTERVAL_MS) return false;
      stage = 'send';
      const attempt = { full, content, at };
      const failed = () => {
        if (lastSent === attempt) lastSent = null;
        warnOnce('send');
      };
      lastSent = attempt;
      if (publisher.sendRoomOp(report, { onError: failed }) && lastSent === attempt) return true;
      failed();
    } catch {
      if (stage === 'send') lastSent = null;
      warnOnce(stage);
    }
    return false;
  };
}
