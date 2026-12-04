import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { expect, test, vi } from 'vitest';
import { parseDeploymentPolicy } from '../deployment/policy.js';
import { createServiceCredentialStore } from '../service-credentials/store.js';
import { attachRelayNode } from './node.js';
import { createRelayService } from './service.js';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return address.port;
}

test('consent adds the official route after private entries and disabling it keeps the private registration', async () => {
  const servers = [createServer(), createServer()];
  const nodes = servers.map(server => attachRelayNode(server, { open: true, maxBufferedBytes: 1024 * 1024 }));
  const urls = await Promise.all(servers.map(async server => 'ws://127.0.0.1:' + await listen(server) + '/relay'));
  vi.stubEnv('VARIN_RELAY_URL', urls[0]);
  vi.stubEnv('VARIN_OFFICIAL_RELAY_URL', urls[1]);
  const directory = await mkdtemp(join(tmpdir(), 'varin-relay-test-'));
  let settings: Record<string, unknown> = {};
  let demand = false;
  const options: Parameters<typeof createRelayService>[0] = {
    crypto, readSettingsFromDisk: async () => settings, updateSettingsOnDisk: async update => settings = update(settings),
    getLocalPort: () => 0, credentials: createServiceCredentialStore(directory), hasRelayDemand: async () => demand,
    async canManage(req) { return req.headers.authorization === 'Bearer local-owner'; },
    async authenticateDevice() { return undefined; }, async affectedDevices() { return [{ id: 'device', label: 'Phone' }]; },
  };
  const relay = createRelayService(options);
  const app = express();
  relay.registerRoutes(app);
  const host = createServer(app);
  const port = await listen(host);
  const request = (route: string, body?: object, owner = true, method = body ? 'POST' : 'GET') => fetch(
    'http://127.0.0.1:' + port + '/api/varin/relay/' + route, {
      method, headers: { ...(owner && { authorization: 'Bearer local-owner' }), 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
  try {
    await relay.reconcile();
    expect(nodes.map(node => node.stats().registeredHosts)).toEqual([0, 0]);
    demand = true;
    const initial = await relay.ensureEnabledForPairing();
    expect(initial.map(route => route.relayUrl)).toEqual([urls[0]]);
    expect((await request('enable', { accepted: true }, false)).status).toBe(403);
    expect((await request('enable', {})).status).toBe(400);
    expect(nodes[1]?.stats().registeredHosts).toBe(0);
    expect((await request('enable', { accepted: true })).ok).toBe(true);
    const withOfficial = await relay.ensureEnabledForPairing();
    expect(withOfficial.map(route => route.relayUrl)).toEqual(urls);
    expect(await (await request('affected', { ids: ['official'] })).json()).toEqual({ devices: [] });
    expect((await request('disable', {})).ok).toBe(true);
    expect((await relay.getPairingCandidate()).map(route => route.relayUrl)).toEqual([urls[0]]);
    await expect.poll(() => nodes[1]?.stats().registeredHosts).toBe(0);
    expect(nodes[0]?.stats().registeredHosts).toBe(1);

    const imported = { version: 1, nodes: [{ address: 'wss://custom.example.org/relay', name: 'Home', accessCode: 'secret-value' }] };
    demand = false;
    const saved = await request('nodes', imported, true, 'PUT');
    expect(saved.ok).toBe(true);
    expect(await saved.text()).not.toContain('secret-value');
    expect(JSON.stringify(settings)).not.toContain('secret-value');
    expect(await (await request('export')).json()).toEqual(imported);
    expect((await request('export', undefined, false)).status).toBe(403);

    relay.stop();
    settings = { ...settings, officialRelayEnabled: true };
    demand = true;
    const restricted = createRelayService({ ...options, deployment: parseDeploymentPolicy({
      version: 1, relay: { official: false, locked: true },
    }).relay });
    try {
      expect(await restricted.pairingAvailability()).toEqual({ relayEditable: false, relayAvailable: true });
      expect((await restricted.ensureEnabledForPairing()).map(route => route.relayUrl)).toEqual([urls[0]]);
      expect(nodes[1]?.stats().registeredHosts).toBe(0);
    } finally { restricted.stop(); }
  } finally {
    vi.unstubAllEnvs();
    relay.stop();
    for (const node of nodes) node();
    for (const server of [...servers, host]) { server.closeAllConnections(); server.close(); }
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
