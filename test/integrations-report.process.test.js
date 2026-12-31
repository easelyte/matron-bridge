import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startBridge } from './helpers/bridge-process.js';

// The real entry point with a stub Claude: the report has to survive the whole
// path from the session's init event to the socket.
const localMcpConfig = { connectors: { Gmail: { allow: ['get_message'] } } };
const claudeServers = [
  { name: 'claude.ai Gmail', status: 'connected' },
  { name: 'claude.ai Reference', status: 'needs-auth' },
];
const reports = (bridge) => bridge.frames.filter((frame) => frame.op === 'integrations_report');
const gmail = (report) => report?.services.find((row) => row.id === 'gmail');

async function boot({ connectors, journalFeatures = { integrations_v1: true }, ...options }) {
  const bridge = await startBridge({
    // The start also runs the version check, which is slow on a busy machine.
    postTimeoutMs: 5000,
    interactive: false, journalFeatures, localMcpConfig, claudeServers, ...options,
    env: { BRIDGE_CLAUDEAI_CONNECTORS: connectors ? '1' : '0' },
  });
  await bridge.startSession();
  await bridge.echo('hello');
  return bridge;
}

describe('integrations report from a running bridge', () => {
  it('reports what a connectors session lists at its start', async () => {
    const bridge = await boot({ connectors: true });
    try {
      expect(gmail(reports(bridge)[0])).toMatchObject({ connected: null, when: 'every_chat', access: 'read', blocked: null });
      await expect.poll(() => gmail(reports(bridge).at(-1))?.connected).toBe(true);
      expect(reports(bridge).at(-1).services.find((row) => row.id === 'reference')).toMatchObject({ connected: false, when: 'off' });
      const saved = JSON.parse(fs.readFileSync(path.join(bridge.home, '.matron-bridge-integrations.json'), 'utf8'));
      expect(saved.services.find((row) => row.id === 'gmail')?.connected).toBe(true);
    } finally {
      await bridge.close();
    }
  }, 30000);

  it('learns nothing from a session that runs without connectors', async () => {
    const bridge = await boot({ connectors: false });
    try {
      expect(reports(bridge).length).toBeGreaterThan(0);
      for (const report of reports(bridge)) expect(gmail(report)).toMatchObject({ connected: null, when: 'per_chat' });
      expect(fs.existsSync(path.join(bridge.home, '.matron-bridge-integrations.json'))).toBe(false);
    } finally {
      await bridge.close();
    }
  }, 30000);

  it('says why connectors are off when Claude Code is too old, and starts the session without them', async () => {
    const bridge = await boot({ connectors: true, claudeVersion: '2.1.294' });
    try {
      await expect.poll(() => gmail(reports(bridge).at(-1))?.blocked).toBe('agent_too_old');
      for (const report of reports(bridge)) expect(gmail(report)).toMatchObject({ connected: null });
      const launches = fs.readFileSync(path.join(bridge.home, 'stub-launches'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).args)
        .filter((args) => args.includes('--session-id'));
      expect(launches.length).toBeGreaterThan(0);
      for (const args of launches) expect(args).toContain('--strict-mcp-config');
    } finally {
      await bridge.close();
    }
  }, 30000);

  it('sends nothing to a journal that does not offer the feature', async () => {
    const bridge = await boot({ connectors: true, journalFeatures: {} });
    try {
      expect(reports(bridge)).toEqual([]);
    } finally {
      await bridge.close();
    }
  }, 30000);
});
