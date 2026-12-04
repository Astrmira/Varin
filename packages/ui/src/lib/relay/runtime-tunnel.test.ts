import { expect, test, vi } from 'vitest';
import { activateRelayTunnel, clearRuntimeAuthCredentialProvider, deactivateRelayTunnel, setRuntimeBearerToken } from '@varin/application-client';
import { adoptRelayTunnel, getActiveRelayDescriptor, getActiveRelayTunnel, getRuntimeTunnelRoute } from './runtime-tunnel';
import { registerRelayTransport } from './register-transport';
import type { RelayTunnelClient } from './tunnel-client';
import { tryPeerTunnel } from './peer-client';

vi.mock('./peer-client', () => ({ tryPeerTunnel: vi.fn() }));

test('the registered UI relay lifecycle exposes a detached public descriptor, never its one-time grant', () => {
  const descriptor = {
    relayUrl: 'wss://relay.example.com', serverId: 'server-registered',
    hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'public-x', y: 'public-y' }, grant: 'one-time-secret',
  };
  registerRelayTransport();
  try {
    activateRelayTunnel(descriptor);
    const publicDescriptor = {
      relayUrl: descriptor.relayUrl, serverId: descriptor.serverId, hostEncPubJwk: descriptor.hostEncPubJwk,
    };
    expect(getActiveRelayDescriptor()).toEqual(publicDescriptor);
    const exposed = getActiveRelayDescriptor()!;
    exposed.hostEncPubJwk.x = 'changed-by-consumer';
    expect(getActiveRelayDescriptor()).toEqual(publicDescriptor);
  } finally {
    deactivateRelayTunnel();
  }
  expect(getActiveRelayDescriptor()).toBeNull();
});

test('new requests use the replacement node while a request on the old node finishes', async () => {
  let finishTransfer!: () => void;
  const transfer = new Promise<void>(resolve => { finishTransfer = resolve; });
  const create = (fetch: RelayTunnelClient['fetch']): RelayTunnelClient => ({
    fetch,
    openWebSocket: () => { throw new Error('Unexpected socket'); },
    getStatus: () => ({ state: 'connected' }),
    subscribeStatus: () => () => {},
    close: vi.fn(),
  });
  const previous = create(async () => {
    await transfer;
    return new Response('original response');
  });
  previous.retire = vi.fn(async () => { await transfer; previous.close(); });
  const replacement = create(async () => new Response('replacement response'));
  const descriptor = {
    relayUrl: 'wss://old.example/relay', serverId: 'same-host',
    hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
  };
  registerRelayTransport();
  try {
    adoptRelayTunnel(descriptor, previous);
    const inFlight = getActiveRelayTunnel()!.fetch('/api/old');
    adoptRelayTunnel({ ...descriptor, relayUrl: 'wss://new.example/relay' }, replacement, true);
    expect(await (await getActiveRelayTunnel()!.fetch('/api/new')).text()).toBe('replacement response');
    expect(previous.retire).toHaveBeenCalledOnce();
    expect(previous.close).not.toHaveBeenCalled();
    finishTransfer();
    expect(await (await inFlight).text()).toBe('original response');
    expect(previous.close).toHaveBeenCalledOnce();
  } finally {
    finishTransfer();
    deactivateRelayTunnel();
  }
});

test('a transient peer failure waits for foreground before retrying and a successful upgrade retires the relay', async () => {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('RTCPeerConnection', class {});
  setRuntimeBearerToken('fixture-device');
  const connection = () => ({
    fetch: vi.fn(), openWebSocket: vi.fn(), getStatus: () => ({ state: 'connected' as const }),
    subscribeStatus: () => () => {}, close: vi.fn(), retire: vi.fn(async () => {}),
  });
  const relay = connection(), peer = connection();
  const attempt = vi.mocked(tryPeerTunnel);
  attempt.mockResolvedValueOnce({ kind: 'retry' }).mockResolvedValueOnce({ kind: 'connected', tunnel: peer, route: 'peer' });
  try {
    adoptRelayTunnel({ relayUrl: 'wss://fixture.test/relay', serverId: 'fixture',
      hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } }, relay);
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(getActiveRelayTunnel()).toBe(relay);
    page.visibilityState = 'hidden';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await vi.dynamicImportSettled();
    expect(getActiveRelayTunnel()).toBe(peer);
    expect(getRuntimeTunnelRoute()).toBe('peer');
    expect(relay.retire).toHaveBeenCalledOnce();
  } finally {
    deactivateRelayTunnel();
    clearRuntimeAuthCredentialProvider();
    attempt.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
