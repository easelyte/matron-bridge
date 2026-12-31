import { withCodexAppServer } from './codex-account.js';
import { serviceId } from './integrations-report.js';

// Which claude.ai-style services Codex can reach, for the integrations report.
// Read-only: nothing here changes Codex's settings.
export const CODEX_INTEGRATIONS_REFRESH_MS = 30 * 60 * 1000;
const APPS_SERVER = 'codex_apps';
// With nothing cached the app server answers only once the apps server has
// started, which Codex allows 30 s for.
const READ_TIMEOUT_MS = 45_000;
// Every tool comes with its schemas, so the list runs to megabytes.
const READ_MAX_BUFFER = 16 * 1024 * 1024;
const SERVICE_ID = /^[a-z0-9_.-]{1,64}$/;
const MAX_SERVICE_NAME = 80;

const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

export async function readCodexApps({ cwd, query = withCodexAppServer } = {}) {
  return query(async (request) => {
    // Codex's own verdict on each app. The refresh fails when it can't reach the
    // account, where the lists below would quietly come from its cache.
    const { apps } = await request('app/installed', { forceRefresh: true });
    const [settings, status] = await Promise.all([
      request('config/read', { cwd, includeLayers: false }),
      request('mcpServerStatus/list', { serverName: APPS_SERVER, detail: 'toolsAndAuthOnly' }),
    ]);
    const server = Array.isArray(status?.data) ? status.data.find((entry) => entry?.name === APPS_SERVER) : null;
    // No apps server at all means not signed in, or signed in with an API key.
    // A list that failed to load or is still loading says nothing either way.
    if (!Array.isArray(apps) || !settings?.config || !Array.isArray(status?.data) || (!server && status.nextCursor)
      || server?.toolsError || (server?.runtimeStatus ?? 'connected') !== 'connected'
      || (server && !server.tools)) {
      throw new Error('Codex apps are not readable');
    }
    return { apps, config: settings.config, tools: Object.values(server?.tools ?? {}) };
  }, { cwd, timeoutMs: READ_TIMEOUT_MS, maxBuffer: READ_MAX_BUFFER });
}

// Codex's own rule (codex-rs/connectors/src/app_tool_policy.rs): the tool list
// is not filtered by the user's settings.
export function codexToolAllowed(config, tool) {
  if (config?.features?.apps === false) return false;
  const apps = config?.apps;
  if (!apps) return true;
  const app = own(apps, tool._meta?.connector_id);
  const defaults = apps._default;
  if ((app?.enabled ?? defaults?.enabled ?? true) === false) return false;
  const setting = own(app?.tools, tool.name) ?? own(app?.tools, tool.title);
  const explicit = setting?.enabled ?? app?.default_tools_enabled;
  if (typeof explicit === 'boolean') return explicit;
  const hints = tool.annotations;
  return ((app?.destructive_enabled ?? defaults?.destructive_enabled ?? true) || hints?.destructiveHint === false)
    && ((app?.open_world_enabled ?? defaults?.open_world_enabled ?? true) || hints?.openWorldHint === false);
}

// Some tools are only for an app's own screens; Codex never offers those to the model.
function offeredToModel(tool) {
  const visibility = tool._meta?.ui?.visibility;
  return !Array.isArray(visibility) || visibility.includes('model');
}

function serviceAccess(allowed) {
  if (!allowed.length) return 'unknown';
  if (allowed.some((tool) => tool.annotations?.readOnlyHint === false)) return 'write';
  return allowed.every((tool) => tool.annotations?.readOnlyHint === true) ? 'read' : 'unknown';
}

export function codexServiceRows({ apps, config, tools }, checkedAt) {
  const installed = new Map(apps.map((app) => [app.id, app]));
  const services = new Map();
  for (const tool of tools) {
    const { connector_id: connector, connector_name: toolName, link_id: link } = tool?._meta ?? {};
    const app = installed.get(connector);
    // Codex's name for the app: a tool may carry it under another key.
    const connectorName = app?.runtimeName ?? toolName;
    if (!app || typeof connectorName !== 'string') continue;
    if (tool._meta._codex_apps?.synthetic_link === true) continue;
    // Codex's own built-ins are not services somebody connected.
    if (String(link).startsWith('implicit') || connector.startsWith('connector_openai_')) continue;
    const id = serviceId(connectorName);
    const name = connectorName.trim().slice(0, MAX_SERVICE_NAME).trimEnd();
    if (!SERVICE_ID.test(id) || !name) continue;
    const service = services.get(id) ?? { names: [], callable: false, allowed: [] };
    service.names.push(name);
    if (app.callable) {
      service.callable = true;
      if (offeredToModel(tool) && codexToolAllowed(config, tool)) service.allowed.push(tool);
    }
    services.set(id, service);
  }
  return [...services.keys()].sort().map((id) => {
    const { names, callable, allowed } = services.get(id);
    return {
      id,
      agent: 'codex',
      // The list comes in no fixed order.
      name: names.sort()[0],
      connected: true,
      checked_at: checkedAt,
      when: callable ? 'every_chat' : 'off',
      access: callable ? serviceAccess(allowed) : null,
      blocked: null,
    };
  });
}

// `snapshot()` is null until a read works and again after one fails: the next
// one may be for another account, so old rows are not kept.
export function createCodexIntegrationsRefresher({
  read, enabled, available, now = Date.now, onRead = () => {}, warn = () => {},
}) {
  let latest = null;
  let readAt = null;
  let inflight = null;
  let login = 0;
  let warned = false;
  function drop() {
    const had = latest;
    latest = null;
    readAt = null;
    if (had) onRead();
  }
  function refresh() {
    if (inflight) return inflight;
    try {
      if (!enabled()) return null;
      if (!available()) {
        drop();
        return null;
      }
    } catch { return null; }
    if (readAt !== null && now() - readAt < CODEX_INTEGRATIONS_REFRESH_MS) return null;
    const started = login;
    inflight = Promise.resolve()
      .then(read)
      .then((apps) => {
        if (started !== login) return;
        const at = now();
        latest = { checked_at: at, rows: codexServiceRows(apps, at) };
        readAt = at;
      })
      .catch(() => {
        latest = null;
        readAt = null;
        if (warned) return;
        warned = true;
        warn('[integrations-report] codex read failed');
      })
      .then(onRead)
      .catch(() => {})
      .finally(() => {
        inflight = null;
        if (started !== login) return refresh();
      });
    return inflight;
  }
  // Another account may be signed in now: drop its rows, and whatever is still being read.
  function loginChanged() {
    login++;
    drop();
    return refresh();
  }
  return { refresh, loginChanged, snapshot: () => latest };
}
