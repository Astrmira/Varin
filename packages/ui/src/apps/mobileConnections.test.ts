import { describe, expect, test, vi } from 'vitest';
import * as runtime from '@varin/application-client';

import { createMobilePasswordOperationTracker, establishLiveTransport, loadMobileConnections, migrateLegacyInlineTokenRecords, normalizeConnectionUrl, probeConnectionCandidates, refreshActiveConnectionCandidates, upsertMobileConnection, type MobileRelayConfig } from './mobileConnections';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

const createLocalStorageStub = () => {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
};

const installTestWindow = () => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { protocol: 'https:' },
      localStorage: createLocalStorageStub(),
    },
  });
};

const restoreGlobals = () => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
};

const STORAGE_KEY = 'varin.mobile.connections.v1';

const testRelay: MobileRelayConfig = {
  relayUrl: 'wss://relay.example/tunnel',
  serverId: 'srv_test123',
  hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'eHhY', y: 'eVlZ' },
};

test('defaults IP literals to HTTP and public domains to HTTPS while honoring explicit protocols', () => {
  expect(normalizeConnectionUrl('203.0.113.10:8443')).toBe('http://203.0.113.10:8443');
  expect(normalizeConnectionUrl('[2001:db8::20]:8443')).toBe('http://[2001:db8::20]:8443');
  expect(normalizeConnectionUrl('2001:db8::20')).toBe('http://[2001:db8::20]');
  expect(normalizeConnectionUrl('varin.example.com:80/proxy')).toBe('https://varin.example.com:80/proxy');
  expect(normalizeConnectionUrl('workstation.local:2606')).toBe('http://workstation.local:2606');
  expect(normalizeConnectionUrl('https://203.0.113.10:8443')).toBe('https://203.0.113.10:8443');
  expect(normalizeConnectionUrl('http://varin.example.com:443')).toBe('http://varin.example.com:443');
});

describe('LAN pairing', () => {
  test('uses the reachable issuing Host while the first address is still waiting', async () => {
    const slow = 'http://172.24.0.1:57123';
    const wrong = 'http://192.168.1.10:57123';
    const wifi = 'http://192.168.1.20:57123';
    let finishSlow: (response: Response) => void = () => {};
    const pending = new Promise<Response>(resolve => { finishSlow = resolve; });
    try {
      installTestWindow();
      const http = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url === `${slow}/health`) return pending;
        return Response.json({ serverId: url === `${wifi}/health` ? 'desktop-host' : 'another-host' });
      });
      globalThis.fetch = http as typeof fetch;
      const result = await establishLiveTransport([slow, wrong, wifi].map(url => ({ kind: 'direct', url })), 'desktop-host');
      expect(result.transport).toEqual({ kind: 'direct', url: wifi, source: 'browser-fetch', serverId: 'desktop-host' });
      expect(http.mock.calls.map(([url]) => url)).toEqual([`${slow}/health`, `${wrong}/health`, `${wifi}/health`]);
      expect(http.mock.calls.every(([, init]) => !init?.headers && init?.redirect === 'error')).toBe(true);
    } finally {
      finishSlow(new Response(null, { status: 503 }));
      restoreGlobals();
    }
  });

  test('reports network errors separately from an HTTP response or a missing identity', async () => {
    const endpoints = ['http://192.168.1.10:57123', 'http://192.168.1.20:57123', 'http://192.168.1.30:57123'];
    try {
      installTestWindow();
      globalThis.fetch = vi.fn(async (url: string) => {
        if (url.startsWith(endpoints[0]!)) throw new Error('ECONNREFUSED');
        if (url.startsWith(endpoints[1]!)) return new Response(null, { status: 503 });
        return Response.json({ status: 'ok' });
      }) as typeof fetch;
      const result = await establishLiveTransport(endpoints.map(url => ({ kind: 'direct', url })), 'desktop-host');
      expect(result.transport).toBeNull();
      expect(result.failures).toEqual(expect.arrayContaining([
        { url: endpoints[0], kind: 'refused' },
        { url: endpoints[1], kind: 'http', status: 503 },
        { url: endpoints[2], kind: 'identity' },
      ]));
    } finally {
      restoreGlobals();
    }
  });

  test('times out when a peer sends headers and stalls before sending its identity', async () => {
    const url = 'http://192.168.1.20:57123';
    vi.useFakeTimers();
    try {
      installTestWindow();
      globalThis.fetch = vi.fn(async (_url, init) => new Response(new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        },
      }))) as typeof fetch;
      const probe = establishLiveTransport([{ kind: 'direct', url }], 'desktop-host');
      await vi.runAllTimersAsync();
      expect(await probe).toEqual({ transport: null, failures: [{ url, kind: 'timeout' }] });
    } finally {
      vi.useRealTimers();
      restoreGlobals();
    }
  });

  test('leaving server setup stops a pending probe before it can log in', async () => {
    const url = 'http://192.168.1.20:57123';
    let requestStarted!: () => void;
    const started = new Promise<void>(resolve => { requestStarted = resolve; });
    const cancellation = new AbortController();
    try {
      installTestWindow();
      const http = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        requestStarted();
      }));
      globalThis.fetch = http as typeof fetch;
      const probe = probeConnectionCandidates([{ kind: 'direct', url }], undefined, { signal: cancellation.signal });
      await started;
      cancellation.abort();
      expect(await probe).toEqual({ status: 'unreachable' });
      expect(http.mock.calls.map(([path]) => path)).toEqual([`${url}/health`]);
      expect(http.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      cancellation.abort();
      restoreGlobals();
    }
  });
});

describe('mobile connection storage', () => {
  test('cancellation invalidates an in-flight password completion', async () => {
    const tracker = createMobilePasswordOperationTracker();
    const operation = tracker.begin();
    let resolveLogin: () => void = () => {
      throw new Error('Login was not started');
    };
    let switchedRuntime = false;
    const completion = new Promise<void>((resolve) => { resolveLogin = resolve; }).then(() => {
      if (tracker.isCurrent(operation)) switchedRuntime = true;
    });

    tracker.cancel();
    resolveLogin();
    await completion;

    expect(switchedRuntime).toBe(false);
  });

  test('removes inline tokens only after each secure migration succeeds', async () => {
    const result = await migrateLegacyInlineTokenRecords([
      { id: 'ok', url: 'http://ok.example', clientToken: 'token-ok' },
      { id: 'failed', url: 'http://failed.example', clientToken: 'token-failed' },
    ], async (url) => url.includes('ok.example'));

    expect(result.migrated).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.records[0]).toEqual({ id: 'ok', url: 'http://ok.example', hasToken: true });
    expect(result.records[1]).toEqual({ id: 'failed', url: 'http://failed.example', clientToken: 'token-failed' });
  });

  test('entries persisted before candidates migrate to a single direct candidate', async () => {
    try {
      installTestWindow();
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
        { id: 'a', label: 'Home', url: 'http://192.168.1.10:2606', lastUsedAt: 10, clientToken: 'tok-a' },
        { id: 'b', label: 'Work', url: 'http://work.example', lastUsedAt: 5 },
      ]));

      const connections = await loadMobileConnections();
      expect(connections).toHaveLength(2);
      const home = connections.find((c) => c.id === 'a')!;
      expect(home.candidates).toEqual([{ kind: 'direct', url: 'http://192.168.1.10:2606', manual: true }]);
      expect(home.clientToken).toBe('tok-a');
    } finally {
      restoreGlobals();
    }
  });

  test('a relay device round-trips its candidate + token', async () => {
    try {
      installTestWindow();

      await upsertMobileConnection({
        label: 'My Desktop',
        candidates: [{ kind: 'relay', relay: testRelay }],
        clientToken: 'varin_client_secret',
      });

      const connections = await loadMobileConnections();
      expect(connections).toHaveLength(1);
      const saved = connections[0]!;
      expect(saved.candidates).toEqual([{ kind: 'relay', relay: testRelay }]);
      // Web surface: token stays inline like direct connections.
      expect(saved.clientToken).toBe('varin_client_secret');

      // Persisted metadata carries only the three transport fields — no grant/token.
      const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '[]') as Array<Record<string, unknown>>;
      const rawCandidate = (raw[0]?.candidates as Array<Record<string, unknown>>)[0];
      expect(rawCandidate.kind).toBe('relay');
      expect(Object.keys(rawCandidate.relay as object).sort()).toEqual(['hostEncPubJwk', 'relayUrl', 'serverId']);
    } finally {
      restoreGlobals();
    }
  });

  test('a multi-transport device persists all candidates in order (LAN then relay)', async () => {
    try {
      installTestWindow();
      await upsertMobileConnection({
        label: 'Both',
        candidates: [{ kind: 'direct', url: 'http://192.168.1.5:2606' }, { kind: 'relay', relay: testRelay }],
        clientToken: 'tok',
      });

      const connections = await loadMobileConnections();
      expect(connections[0]?.candidates.map((c) => c.kind)).toEqual(['direct', 'relay']);
    } finally {
      restoreGlobals();
    }
  });

  test('a legacy relay entry with malformed transport config is dropped, direct entries survive', async () => {
    try {
      installTestWindow();
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
        { id: 'bad', label: 'Broken', lastUsedAt: 20, mode: 'relay', relay: { relayUrl: 'wss://relay.example' } },
        { id: 'ok', label: 'Home', url: 'http://192.168.1.10:2606', lastUsedAt: 10 },
      ]));

      const connections = await loadMobileConnections();
      expect(connections).toHaveLength(1);
      expect(connections[0]?.id).toBe('ok');
      expect(connections[0]?.candidates[0]?.kind).toBe('direct');
    } finally {
      restoreGlobals();
    }
  });

  test('relay and direct devices dedupe independently by candidate identity', async () => {
    try {
      installTestWindow();
      await upsertMobileConnection({ label: 'Direct', candidates: [{ kind: 'direct', url: 'http://host.example' }] });
      await upsertMobileConnection({ label: 'Relay', candidates: [{ kind: 'relay', relay: testRelay }] });
      await upsertMobileConnection({ label: 'Relay renamed', candidates: [{ kind: 'relay', relay: testRelay }] });

      const connections = await loadMobileConnections();
      expect(connections).toHaveLength(2);
      const relayEntries = connections.filter((c) => c.candidates.some((x) => x.kind === 'relay'));
      expect(relayEntries).toHaveLength(1);
      expect(relayEntries[0]?.label).toBe('Relay renamed');
    } finally {
      restoreGlobals();
    }
  });
});

describe('probeConnectionCandidates', () => {
  test('accepts a reachable authenticated runtime', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/health')) return Response.json({ status: 'ok' });
      if (url.endsWith('/auth/session')) return Response.json({ authenticated: true, scope: 'client' });
      return new Response(null, { status: 404 });
    });
    try {
      installTestWindow();
      globalThis.fetch = fetchMock as typeof fetch;

      const result = await probeConnectionCandidates([{ kind: 'direct', url: 'https://runtime.example' }], 'token');
      expect(result.status).toBe('ok');
    } finally {
      restoreGlobals();
    }
  });

  test('rejects unreachable runtimes', async () => {
    try {
      installTestWindow();
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 503 })) as typeof fetch;

      const result = await probeConnectionCandidates([{ kind: 'direct', url: 'https://runtime.example' }], 'token');
      expect(result).toEqual({
        status: 'unreachable',
        failures: [{ url: 'https://runtime.example', kind: 'http', status: 503 }],
      });
    } finally {
      restoreGlobals();
    }
  });

  test('rejects invalid or unauthenticated sessions', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/health')) return Response.json({ status: 'ok', serverId: 'test-host' });
      return Response.json({ authenticated: false }, { status: 401 });
    });
    try {
      installTestWindow();
      globalThis.fetch = fetchMock as typeof fetch;

      const result = await probeConnectionCandidates([{ kind: 'direct', url: 'https://runtime.example' }], 'expired');
      expect(result).toMatchObject({ status: 'needs-login', passwordTransport: { serverId: 'test-host' } });
    } finally {
      restoreGlobals();
    }
  });

  test('reports an unrelated address and an entrance that rejects app requests', async () => {
    const url = 'http://203.0.113.10:8443';
    try {
      installTestWindow();
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/health')
        ? new Response('<html>Proxy landing page</html>')
        : new Response(null, { status: 403 })) as typeof fetch;
      const candidates = [{ kind: 'direct' as const, url, manual: true as const }];
      expect(await probeConnectionCandidates(candidates, undefined)).toEqual({ status: 'unreachable', failures: [{ url, kind: 'endpoint' }] });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/health')
        ? Response.json({ status: 'ok', serverId: 'test-host' })
        : new Response(null, { status: 403 })) as typeof fetch;
      expect(await probeConnectionCandidates(candidates, undefined)).toEqual({
        status: 'unreachable', failures: [{ url, kind: 'http', status: 403 }],
      });
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/health')
        ? Response.json({ status: 'ok', serverId: 'test-host' })
        : Response.json({ authenticated: false, passwordLogin: false }, { status: 401 })) as typeof fetch;
      expect(await probeConnectionCandidates(candidates, undefined)).toMatchObject({ status: 'needs-login', pairingRequired: true });
    } finally {
      restoreGlobals();
    }
  });
});

test('keeps a manually entered public HTTP address across refresh and tries the learned LAN routes as backups', async () => {
  const publicUrl = 'http://203.0.113.10:8443';
  const lanUrl = 'http://192.168.1.8:57123';
  const serverId = 'test-host';
  const runtimeKey = 'mobile:test-http';
  const key = vi.spyOn(runtime, 'getRuntimeKey').mockReturnValue(runtimeKey);
  const discovery = vi.spyOn(runtime, 'runtimeFetch').mockImplementation(async () =>
    Response.json({ serverId, candidates: [{ type: 'lan', url: lanUrl }] }));
  try {
    installTestWindow();
    // A saved connection from before manual addresses were marked.
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{
      id: 'fixture', label: 'Direct Host', runtimeKey, serverId, clientToken: 'device-token',
      candidates: [{ kind: 'direct', url: publicUrl }],
    }]));
    expect(await refreshActiveConnectionCandidates()).toBe('updated');
    const [saved] = await loadMobileConnections();
    expect(saved).toMatchObject({
      id: 'fixture', runtimeKey, serverId, clientToken: 'device-token',
      candidates: [{ kind: 'direct', url: publicUrl, manual: true }, { kind: 'direct', url: lanUrl, scope: 'lan' }],
    });
    expect(await refreshActiveConnectionCandidates()).toBe('unchanged');

    const online = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/health')
      ? Response.json({ status: 'ok', serverId }) : Response.json({ authenticated: true }));
    globalThis.fetch = online as typeof fetch;
    const connect = () => probeConnectionCandidates(saved!.candidates, saved!.clientToken, { serverId });
    expect(await connect()).toMatchObject({ status: 'ok', transport: { url: publicUrl } });
    expect(online.mock.calls.map(([input]) => input)).toEqual([`${publicUrl}/health`, `${publicUrl}/auth/session`]);

    online.mockImplementation(async input => {
      const url = String(input);
      if (url.startsWith(publicUrl)) throw new Error('ECONNREFUSED');
      return url.endsWith('/health') ? Response.json({ status: 'ok', serverId }) : Response.json({ authenticated: true });
    });
    expect(await connect()).toMatchObject({ status: 'ok', transport: { url: lanUrl } });
    expect((await loadMobileConnections())[0]?.candidates[0]).toMatchObject({ url: publicUrl, manual: true });
  } finally {
    key.mockRestore();
    discovery.mockRestore();
    restoreGlobals();
  }
});
