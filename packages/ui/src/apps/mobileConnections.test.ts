import { describe, expect, test, vi } from 'vitest';

import { createMobilePasswordOperationTracker, establishLiveTransport, loadMobileConnections, migrateLegacyInlineTokenRecords, upsertMobileConnection, probeConnectionCandidates, type MobileRelayConfig } from './mobileConnections';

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
      expect(home.candidates).toEqual([{ kind: 'direct', url: 'http://192.168.1.10:2606' }]);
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
      if (url.endsWith('/health')) return Response.json({ ok: true });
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
      expect(result.status).toBe('unreachable');
    } finally {
      restoreGlobals();
    }
  });

  test('rejects invalid or unauthenticated sessions', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/health')) return Response.json({ ok: true });
      return Response.json({ authenticated: false }, { status: 401 });
    });
    try {
      installTestWindow();
      globalThis.fetch = fetchMock as typeof fetch;

      const result = await probeConnectionCandidates([{ kind: 'direct', url: 'https://runtime.example' }], 'expired');
      expect(result.status).toBe('needs-login');
    } finally {
      restoreGlobals();
    }
  });
});
