import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { RelayNodeCloseCode, type OfficialRelayStatus } from '@varin/application-client/relay-directory';
import { expect, test, vi } from 'vitest';
import { parseDeploymentPolicy } from '../deployment/policy.js';
import { createServiceCredentialStore } from '../service-credentials/store.js';
import { attachRelayNode } from './node.js';
import { readEntryDirectory } from './endpoint.js';
import { createRelayService } from './service.js';

vi.mock('./endpoint.js', { spy: true });

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return address.port;
}

test('the official route retries busy registration, pauses and resumes independently of a private node', async () => {
  const servers = [createServer(), createServer()];
  const privateNode = attachRelayNode(servers[0]!, { accessCodes: ['private-code'], maxBufferedBytes: 1024 * 1024 });
  const officialNode = new WebSocketServer({ server: servers[1] });
  let officialRegistrations = 0;
  let busy = true;
  officialNode.on('connection', socket => {
    if (busy) {
      socket.close(RelayNodeCloseCode.Capacity);
      return;
    }
    socket.once('message', raw => {
      const registration = JSON.parse(raw.toString());
      expect(registration).toMatchObject({ type: 'register' });
      expect(registration.proof).toBeUndefined();
      officialRegistrations++;
      socket.once('close', () => { officialRegistrations--; });
      socket.send(JSON.stringify({ type: 'sync', connectionIds: [], admission: 'host-v1' }));
    });
    socket.send(JSON.stringify({ type: 'challenge', nonce: crypto.randomBytes(32).toString('base64url') }));
  });
  const urls = await Promise.all(servers.map(async server => 'ws://127.0.0.1:' + await listen(server) + '/relay'));
  vi.stubEnv('VARIN_RELAY_URL', urls[0]);
  vi.stubEnv('VARIN_RELAY_ACCESS_CODE', 'private-code');
  vi.stubEnv('VARIN_OFFICIAL_RELAY_DIRECTORY_URL', undefined);
  vi.stubEnv('VARIN_OFFICIAL_RELAY_URL', undefined);
  const directory = await mkdtemp(join(tmpdir(), 'varin-relay-test-'));
  let settings: Record<string, unknown> = {};
  let demand = false;
  let paused = false;
  const realEndpoint = await vi.importActual<typeof import('./endpoint.js')>('./endpoint.js');
  vi.mocked(readEntryDirectory).mockImplementation(async (entry, readDirectory) => {
    const directory = await realEndpoint.readEntryDirectory(entry, readDirectory);
    return entry.official && paused ? { ...directory, paused: true, announcement: { 'zh-CN': '维护中' } } : directory;
  });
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
    const status = await (await request('status')).json();
    expect(status).toMatchObject({
      official: true, enabled: false,
      entries: expect.arrayContaining([expect.objectContaining({
        id: 'official', address: 'https://relay.varin.dev/directory.json', directory: true, enabled: false,
      })]),
    });
    expect(readEntryDirectory).not.toHaveBeenCalled();
    vi.stubEnv('VARIN_OFFICIAL_RELAY_URL', urls[1]);
    await relay.reconcile();
    expect([privateNode.stats().registeredHosts, officialRegistrations]).toEqual([0, 0]);
    demand = true;
    const initial = await relay.ensureEnabledForPairing();
    expect(initial.map(route => route.relayUrl)).toEqual([urls[0]]);
    expect((await request('enable', { accepted: true }, false)).status).toBe(403);
    expect((await request('enable', {})).status).toBe(400);
    expect(officialRegistrations).toBe(0);
    expect((await request('enable', { accepted: true })).ok).toBe(true);
    await expect.poll(async () => {
      const status = await (await request('status')).json() as { officialRelayStatus?: OfficialRelayStatus };
      return status.officialRelayStatus?.busy;
    }, { interval: 20 }).toBe(true);
    busy = false;
    await expect.poll(() => officialRegistrations, { timeout: 3000 }).toBe(1);
    const withOfficial = await relay.ensureEnabledForPairing();
    expect(withOfficial.map(route => route.relayUrl)).toEqual(urls);
    paused = true;
    await relay.reconcile();
    expect(await relay.pairingAvailability()).toMatchObject({ relayAvailable: true,
      officialRelayEnabled: true, officialRelayStatus: { paused: true, announcement: { 'zh-CN': '维护中' } } });
    expect((await relay.ensureEnabledForPairing()).map(route => route.relayUrl)).toEqual([urls[0]]);
    await expect.poll(() => officialRegistrations).toBe(0);
    expect(privateNode.stats().registeredHosts).toBe(1);
    paused = false;
    expect((await relay.ensureEnabledForPairing()).map(route => route.relayUrl)).toEqual(urls);
    expect(await (await request('affected', { ids: ['official'] })).json()).toEqual({ devices: [] });
    expect((await request('disable', {})).ok).toBe(true);
    expect((await relay.getPairingCandidate()).map(route => route.relayUrl)).toEqual([urls[0]]);
    await expect.poll(() => officialRegistrations).toBe(0);
    expect(privateNode.stats().registeredHosts).toBe(1);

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
      expect(officialRegistrations).toBe(0);
    } finally { restricted.stop(); }
  } finally {
    vi.mocked(readEntryDirectory).mockRestore();
    vi.unstubAllEnvs();
    relay.stop();
    privateNode();
    for (const socket of officialNode.clients) socket.terminate();
    officialNode.close();
    for (const server of [...servers, host]) { server.closeAllConnections(); server.close(); }
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
