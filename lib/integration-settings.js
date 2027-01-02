// What the owner set per claude.ai service on the apps' Integrations page
// (off, per chat, every chat; always read only), over this box's own
// `connectors` config, which keeps deciding for every service they have not
// saved.
//
// The journal sends the whole record on hello_ok and on every change. It is
// kept in one 0600 file together with the policy that follows from it: the
// record so a restart without the journal brings nothing back, the policy for
// hooks/connector-gate.mjs, which reads it on every connector call. That is how
// "off" reaches a chat that is already open. The hook allows only what both the
// policy baked in at the chat's start and this file allow, so the file can take
// tools away from a running chat and never add one.

import fs from 'node:fs';
import { atomicWriteFileSync } from './atomic-write.js';
import {
  CONNECTOR_SERVER_PREFIX, connectorGateDecision, connectorServerId, hasEnabledConnectors, isServiceId, serviceId, splitMcpToolName,
} from './claudeai-connectors.js';
import { integrationCatalogue, serviceAccess } from './integration-catalogue.js';

const FILE_VERSION = 1;
const WHEN = new Set(['off', 'per_chat', 'every_chat']);

// Anything wrong with an entry turns its service off. An entry that does not
// even name its service could be about any of them, so then every service the
// record does not otherwise name is off.
function parseServices(entries) {
  const services = new Map();
  let unnamed = false;
  for (const entry of entries) {
    if (typeof entry?.agent === 'string' && entry.agent !== 'claude') continue;
    const id = typeof entry?.id === 'string' ? serviceId(entry.id) : '';
    if (!id) { unnamed = true; continue; }
    const usable = entry.agent === 'claude' && entry.id === id && integrationCatalogue.has(id)
      && WHEN.has(entry.when) && !services.has(id);
    services.set(id, usable ? entry.when : 'off');
  }
  if (unnamed) for (const id of integrationCatalogue.keys()) if (!services.has(id)) services.set(id, 'off');
  return services;
}

// The journal's record as { rev, services: Map(id -> when) }, or null when it
// can't be read at all.
export function parseRecord(raw) {
  if (!Number.isSafeInteger(raw?.rev) || raw.rev < 0 || !Array.isArray(raw.services)) return null;
  return { rev: raw.rev, services: parseServices(raw.services) };
}

// Stands in for a saved record that can no longer be read. No journal record has
// rev null, so the next one always applies.
const allOff = () => ({ rev: null, services: new Map([...integrationCatalogue.keys()].map((id) => [id, 'off'])) });

// The one source for what a new chat gets, what the hook allows and what the
// report says: { every, perChat }, each { server id: [tool, ...] }.
//   servers:     parseConnectorPolicy(...).servers of the box's own config
//   onByDefault: whether the box turns connectors on for every chat
export function effectivePolicy({ servers = {}, onByDefault = false, record = null } = {}) {
  const saved = record?.services ?? new Map();
  const every = {};
  const perChat = {};
  for (const [server, tools] of Object.entries(servers)) {
    if (!saved.has(serviceId(server))) (onByDefault ? every : perChat)[server] = tools;
  }
  for (const [id, when] of saved) {
    const service = integrationCatalogue.get(id);
    if (!service || when === 'off') continue;
    (when === 'every_chat' ? every : perChat)[connectorServerId(service.name)] = [...service.read].sort();
  }
  return { every, perChat };
}

// What one chat may use. `chosen`: what was picked for that chat itself, true for
// every per-chat service or a list of service ids (chosenConnectors).
export function chatServers({ every, perChat }, chosen) {
  if (chosen === true) return { ...every, ...perChat };
  const picked = Array.isArray(chosen) ? chosen : [];
  return { ...every, ...Object.fromEntries(Object.entries(perChat).filter(([server]) => picked.includes(serviceId(server)))) };
}

const serviceName = (id, server = '') => integrationCatalogue.get(id)?.name
  ?? (server.slice(CONNECTOR_SERVER_PREFIX.length).replaceAll('_', ' ') || id);

// [{ id, name, tools }], one per service that has any tool and can be named in a start.
function listServices(servers) {
  const services = new Map();
  for (const [server, tools] of Object.entries(servers)) {
    const id = serviceId(server);
    if (tools.length && isServiceId(id)) services.set(id, { id, name: serviceName(id, server), tools: [...(services.get(id)?.tools ?? []), ...tools] });
  }
  return [...services.values()];
}

const isServers = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.values(value).every((tools) => Array.isArray(tools) && tools.every((tool) => typeof tool === 'string'));

// Throws on anything but a complete file.
export function parseSettingsFile(text) {
  const { v, record, policy } = JSON.parse(text);
  if (v !== FILE_VERSION || !isServers(policy?.every) || !isServers(policy?.perChat)) throw new Error('unusable policy');
  if (record === null) return { record: null, policy };
  const parsed = record?.rev === null && Array.isArray(record.services)
    ? { rev: null, services: parseServices(record.services) } : parseRecord(record);
  if (!parsed) throw new Error('unusable record');
  return { record: parsed, policy };
}

function takesAway(before, after) {
  return [false, true].some((chosen) => {
    const now = new Map(Object.entries(chatServers(after, chosen)));
    return Object.entries(chatServers(before, chosen)).some(([server, tools]) => tools.some((tool) => !now.get(server)?.includes(tool)));
  });
}

const sameServices = (a, b) => a.size === b.size && [...a].every(([id, when]) => b.get(id) === when);

export function createIntegrationSettings({ file, servers = {}, onByDefault = false, identity = () => null, warn = () => {} } = {}) {
  const warned = new Set();
  function warnOnce(message) {
    if (warned.has(message)) return;
    warned.add(message);
    try { warn(`[integration-settings] ${message}`); } catch { /* diagnostics are best-effort */ }
  }

  let record = null;
  // The policy open chats are held to: what the file says now, null when it is
  // missing or unreadable (the hook then refuses every connector call).
  let onDisk = null;
  let pending = true;
  try {
    ({ record, policy: onDisk } = parseSettingsFile(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      record = allOff();
      warnOnce('the saved settings could not be read; the services they can switch stay off until the journal sends them again');
    }
  }
  const compute = () => effectivePolicy({ servers, onByDefault, record });
  let policy = compute();

  function save() {
    const services = record && [...record.services].map(([id, when]) => ({ id, agent: 'claude', when }));
    try {
      atomicWriteFileSync(file, JSON.stringify({ v: FILE_VERSION, record: record && { rev: record.rev, services }, policy }));
      onDisk = policy;
      pending = false;
    } catch {
      pending = true;
      warnOnce('the settings could not be saved; trying again');
      // The old file would let open chats keep what was just taken away. An
      // empty one refuses every connector call, and reads as "all off" after a
      // restart. It needs no free space and no write access to the directory.
      if (onDisk && takesAway(onDisk, policy)) {
        try {
          fs.truncateSync(file, 0);
          onDisk = null;
        } catch { /* the next try may work */ }
      }
    }
    return !pending;
  }

  const retry = () => pending && save();

  // A hello_ok's `integrations_settings` or a live frame of that kind, which
  // goes to every socket of the user, so frames for other boxes are dropped.
  // True when there is something new to report.
  function apply(frame, { fromHello = false } = {}) {
    const self = identity()?.deviceId;
    if (!fromHello && (!Number.isInteger(self) || frame?.device_id !== self)) return false;
    const next = parseRecord(frame);
    if (!next) {
      warnOnce('ignoring settings from the journal that could not be read');
      return false;
    }
    // Any other rev applies, also a lower one: a journal restored from a backup
    // goes back. The same rev with other services applies too: the journal
    // decides, not what this box's file held.
    if (record?.rev === next.rev && sameServices(record.services, next.services)) return retry();
    record = next;
    policy = compute();
    save();
    return true;
  }

  return {
    apply,
    save,
    retry,
    policy: () => policy,
    forChat: (chosen) => chatServers(policy, chosen),
    // The services a new chat can pick, and those of `ids` it would get.
    choices: () => listServices(policy.perChat),
    usable: (ids) => {
      const given = new Set(listServices(chatServers(policy, ids)).map(({ id }) => id));
      return ids.filter((id) => given.has(id));
    },
    offered: () => hasEnabledConnectors({ servers: chatServers(policy, true) }),
    hasRecord: () => record !== null,
    // Null until the record in force is on disk.
    rev: () => (pending ? null : record?.rev ?? null),
  };
}

// The services the owner can pick for one chat in New Chat, for lib/journal-rpc.js.
// Null on a box with approval keys: the signed start does not cover the picks.
export function createConnectorPicks({ gate, settings, say }) {
  if (gate.enabled) return null;
  return {
    options: () => settings.choices().map(({ id, name, tools }) => ({ value: id, label: name, access: serviceAccess(id, tools) === 'read' ? 'read' : 'write' })),
    usable: settings.usable,
    noteOff: (session, ids) => say(session,
      `Not on in this chat: ${ids.map((id) => serviceName(id)).join(', ')}. The setting on the Integrations page changed before the chat started.`),
  };
}

function refusalReason({ server, tool }, record, bakedVerdict) {
  const id = serviceId(server);
  const name = integrationCatalogue.get(id)?.name ?? server;
  if (record?.services.get(id) === 'off') {
    return record.rev === null
      ? `The bridge could not read the owner's saved integration settings, so ${name} is off until it gets them again.`
      : `The owner turned ${name} off on the Integrations page, so its tools are not allowed in this chat.`;
  }
  return bakedVerdict?.reason ?? `The integration settings of this box do not allow ${name}'s ${tool} in this chat any more.`;
}

// The gate hook's verdict on one call: null (no opinion) or { decision, reason }.
//   baked:    the policy from the hook's command line, fixed at the chat's start
//   chosen:   what was picked for this chat itself (see chatServers)
//   readFile: () => the settings file's text; called for connector calls only.
//             Null in a chat from a bridge that had no such file.
export function connectorCallDecision(toolName, baked, { chosen = false, readFile }) {
  // The bridge's own servers, and no MCP call at all: nothing to look up.
  if (!connectorGateDecision(toolName, { own: baked.own })) return null;
  const verdict = connectorGateDecision(toolName, baked);
  const parts = splitMcpToolName(toolName);
  if (!readFile || !parts.server.startsWith(CONNECTOR_SERVER_PREFIX)) return verdict;
  let current;
  try {
    current = parseSettingsFile(readFile());
  } catch {
    return verdict ?? { decision: 'deny', reason: 'The bridge could not read its integration settings, so this connector call was not allowed.' };
  }
  const now = connectorGateDecision(toolName, { own: baked.own, servers: chatServers(current.policy, chosen) });
  if (!verdict && !now) return null;
  return { decision: 'deny', reason: refusalReason(parts, current.record, verdict) };
}
