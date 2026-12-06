import { RELAY_DIRECTORY_REFRESH_MS } from '@varin/application-client/relay-directory';
import { expect, test, vi } from 'vitest';
import { readRelayDirectory } from './directory';
import { probeRelayRoutes } from './route-probes';

function deferDirectory() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

test('a paused community directory skips even saved nodes and recovers on refresh', async () => {
  const privateRelay = { relayUrl: 'wss://private.example/relay', entryId: 'private', entryOrder: 1,
    serverId: 'test-host', hostEncPubJwk: { kty: 'EC' } };
  const official = { ...privateRelay, entryId: 'official', entryOrder: 0, relayKind: 'official' as const,
    relayUrl: 'wss://official.example/relay', directoryUrl: 'https://official.example/directory' };
  let now = Date.now();
  const time = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const directory = { version: 1, nodes: [{ id: 'east-1', region: 'east', url: official.relayUrl }] };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...directory, paused: true, announcement: { en: 'Maintenance' } }))
    .mockRejectedValueOnce(new Error('Directory offline'))
    .mockResolvedValueOnce(Response.json(directory));
  vi.stubGlobal('fetch', fetch);
  const connect = vi.fn(async (node: typeof privateRelay) => node.relayUrl);
  const onPause = vi.fn();
  const probe = () => probeRelayRoutes([official, privateRelay], privateRelay.serverId, AbortSignal.timeout(3000),
    connect, () => {}, undefined, onPause);
  try {
    await readRelayDirectory(official.directoryUrl);
    expect(await probe()).toBe(privateRelay.relayUrl);
    expect(onPause).toHaveBeenCalledWith(official);
    now += RELAY_DIRECTORY_REFRESH_MS + 1;
    expect(await probe()).toBe(privateRelay.relayUrl);
    expect(connect.mock.calls.map(([node]) => node.relayUrl)).toEqual([privateRelay.relayUrl, privateRelay.relayUrl]);
    now += RELAY_DIRECTORY_REFRESH_MS + 1;
    expect(await probe()).toBe(privateRelay.relayUrl);
    await readRelayDirectory(official.directoryUrl);
    expect(await probe()).toBe(official.relayUrl);
  } finally {
    vi.unstubAllGlobals();
    time.mockRestore();
  }
});

test('saved routes can win while the first directory request is still pending', async () => {
  const official = { relayUrl: 'wss://cold.example/relay', directoryUrl: 'https://cold.example/directory',
    relayKind: 'official' as const, serverId: 'test-host', hostEncPubJwk: { kty: 'EC' } };
  const fetch = deferDirectory();
  vi.stubGlobal('fetch', () => fetch.promise);
  try {
    await expect(probeRelayRoutes([official], official.serverId, AbortSignal.timeout(1000), async node => node.relayUrl,
      () => {})).resolves.toBe(official.relayUrl);
  } finally {
    fetch.resolve(Response.json({ version: 1, nodes: [] }));
    await readRelayDirectory(official.directoryUrl);
    vi.unstubAllGlobals();
  }
});

test('a newly discovered pause cancels an in-flight attempt and lets private nodes continue', async () => {
  const official = { relayUrl: 'wss://maintenance.example/relay', directoryUrl: 'https://maintenance.example/directory',
    entryId: 'official', entryOrder: 0, relayKind: 'official' as const, serverId: 'test-host', hostEncPubJwk: { kty: 'EC' } };
  const privateRelay = { relayUrl: 'wss://home.example/relay', entryId: 'private', entryOrder: 1,
    serverId: official.serverId, hostEncPubJwk: official.hostEncPubJwk };
  const fetch = deferDirectory();
  let started: AbortSignal | undefined;
  vi.stubGlobal('fetch', () => fetch.promise);
  try {
    const attempt = probeRelayRoutes([official, privateRelay], official.serverId, AbortSignal.timeout(3000), (node, signal) => {
      if (node.entryId === 'private') return Promise.resolve(node.relayUrl);
      started = signal;
      return new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    }, () => {});
    await expect.poll(() => started?.aborted).toBe(false);
    fetch.resolve(Response.json({ version: 1, nodes: [], paused: true }));
    await expect(attempt).resolves.toBe(privateRelay.relayUrl);
    expect(started?.aborted).toBe(true);
  } finally {
    fetch.resolve(Response.json({ version: 1, nodes: [] }));
    vi.unstubAllGlobals();
  }
});
