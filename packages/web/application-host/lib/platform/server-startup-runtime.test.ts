import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createServerStartupRuntime } from './server-startup-runtime.js';

it('binds the actual Host listener to a fallback and announces that address once', async () => {
  const incumbent = createServer();
  const server = createServer((_request, response) => response.end('Varin'));
  const host = '127.0.0.1';
  const send = vi.fn();
  incumbent.listen(0, host);
  await once(incumbent, 'listening');
  const busy = incumbent.address();
  if (!busy || typeof busy === 'string') throw new Error('Missing incumbent address');
  try {
    const runtime = createServerStartupRuntime({
      server,
      process: { send, connected: true, env: {} } as unknown as NodeJS.Process,
      crypto: { randomUUID: () => 'unused' },
      gracefulShutdown: async () => undefined,
      getSignalsAttached: () => false,
      setSignalsAttached: () => undefined,
      normalizeTunnelBootstrapTtlMs: () => null,
      readSettingsFromDisk: async () => ({}),
      startTunnelWithNormalizedRequest: async () => ({ mode: 'quick', publicUrl: '' }),
      tunnelAuthController: { issueBootstrapToken: () => ({ token: '' }), setActiveTunnel: () => undefined },
      TUNNEL_MODE_MANAGED_LOCAL: 'managed-local',
      TUNNEL_MODE_MANAGED_REMOTE: 'managed-remote',
      TUNNEL_MODE_QUICK: 'quick',
    });
    await expect(runtime.startListeningAndMaybeTunnel({ bindHost: host, port: busy.port }))
      .rejects.toMatchObject({ code: 'EADDRINUSE' });
    const { activePort } = await runtime.startListeningAndMaybeTunnel({
      bindHost: host, port: busy.port, portFallbacks: [busy.port, 0],
    });
    expect(activePort).not.toBe(busy.port);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toEqual({ type: 'varin:ready', port: activePort });
    expect(await (await fetch(`http://${host}:${activePort}/`)).text()).toBe('Varin');
  } finally {
    server.closeAllConnections();
    await Promise.all([server, incumbent].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
  }
});
