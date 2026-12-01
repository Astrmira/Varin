import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { attachLegacyTunnel } from './tunnel-wiring-runtime.js';
import { createTunnelAuth } from './tunnel-auth.js';
import { createTunnelProviderRegistry } from '../tunnels/registry.js';
import {
  TUNNEL_INTENT_PERSISTENT_PUBLIC, TUNNEL_MODE_MANAGED_REMOTE, TUNNEL_PROVIDER_CLOUDFLARE,
  type TunnelController, type TunnelStartRequest,
} from '../tunnels/types.js';

it('uses the saved launch inputs for both diagnosis and start, then closes the original connection once', async () => {
  const app = express();
  app.use(express.json());
  const provider = TUNNEL_PROVIDER_CLOUDFLARE;
  const mode = TUNNEL_MODE_MANAGED_REMOTE;
  const publicUrl = 'https://demo.example.test';
  const tunnels = [{ hostname: 'demo.example.test', id: 'demo', name: 'Demo', token: 'fixture-token', updatedAt: 1 }];
  const snapshot = { version: 1, tunnels };
  const readConfig = vi.fn(async () => snapshot);
  const resolveToken = vi.fn(async () => tunnels[0]!.token);
  const release = vi.fn();
  const stop = vi.fn(async () => {});
  const start = vi.fn(async (_input: TunnelStartRequest): Promise<TunnelController> => ({ mode, getPublicUrl: () => publicUrl }));
  const diagnose = vi.fn(async (_input: Record<string, unknown>) => ({ modes: [] }));
  const tunnelAuthController = createTunnelAuth();
  const owner = attachLegacyTunnel(app, 3903, {
    tunnelAuthController,
    tunnelProviderRegistry: createTunnelProviderRegistry([{
      id: provider, capabilities: { provider, modes: [{ key: mode, intent: TUNNEL_INTENT_PERSISTENT_PUBLIC }] },
      start, stop, diagnose, checkAvailability: async () => ({ available: true }),
      resolvePublicUrl: controller => controller?.getPublicUrl?.() ?? null,
    }]),
    normalizeManagedRemoteTunnelHostname: value => typeof value === 'string' ? value.trim().toLowerCase() || undefined : undefined,
    normalizeTunnelBootstrapTtlMs: () => 60_000,
    normalizeTunnelSessionTtlMs: () => 60_000,
    readSettingsFromDisk: async () => ({ tunnelProvider: provider, tunnelMode: mode }),
    readManagedRemoteTunnelConfigFromDisk: readConfig,
    resolveManagedRemoteTunnelToken: resolveToken,
    upsertManagedRemoteTunnelToken: vi.fn(async () => {}),
  }, () => release);

  try {
    const fields = { managedRemoteTunnelPresetId: 'demo', tunnelHostname: ' Demo.Example.Test ' };
    await request(app).get('/api/varin/tunnel/doctor').query(fields).expect(200);
    expect(readConfig).toHaveBeenCalledTimes(1);
    const endpoint = { hostname: 'demo.example.test', token: 'fixture-token' };
    expect(resolveToken).toHaveBeenCalledWith({ presetId: 'demo', hostname: endpoint.hostname }, snapshot);
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining(endpoint));
    await request(app).post('/api/varin/tunnel/start').send(fields).expect(200);
    expect(start).toHaveBeenCalledWith(expect.objectContaining(endpoint), expect.anything());
    expect(tunnelAuthController.getActiveTunnelId()).toBeTruthy();
  } finally {
    const closed = owner.close();
    expect(owner.close()).toBe(closed);
    await closed;
  }
  expect(stop).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
  expect(tunnelAuthController.getActiveTunnelId()).toBeNull();
});
