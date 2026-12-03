import { expect, test, vi } from 'vitest';
import { activateRelayTunnel, deactivateRelayTunnel } from '@varin/application-client';
import { adoptRelayTunnel, getActiveRelayDescriptor, getActiveRelayTunnel } from './runtime-tunnel';
import { registerRelayTransport } from './register-transport';
import type { RelayTunnelClient } from './tunnel-client';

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
