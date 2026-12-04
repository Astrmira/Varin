import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { expect, test } from 'vitest';
import { attachRelayNode } from './node.js';
import { createRelayIdentityRuntime } from './identity.js';
import { startRelayHost } from './host-client.js';
import { accessProof, registrationMessage } from './admission.js';
import { listenRelayStun, probeRelayStun } from './stun.js';

type TestTunnel = {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  getStatus(): { state: string; draining?: boolean };
  close(): void;
};
const { createRelayTunnelClient } = await import(new URL('../../../../ui/src/lib/relay/tunnel-client.ts', import.meta.url).href) as {
  createRelayTunnelClient(options: { relayUrl: string; serverId: string; hostEncPubJwk: unknown }): TestTunnel;
};

async function listen(server: Server) {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  return address.port;
}

test('the second node accepts the same device while the first drains an in-flight response', async () => {
  let finish = () => {};
  const finishResponse = new Promise<void>(resolve => { finish = resolve; });
  const origin = createServer((req, res) => {
    if (req.url === '/api/stream') {
      res.write('before ');
      void finishResponse.then(() => res.end('after'));
    } else res.end('reachable');
  });
  const nodes = [createServer(), createServer()];
  const relays = nodes.map(server => attachRelayNode(server, { maxBufferedBytes: 256 * 1024, open: true }));
  const port = await listen(origin);
  const urls = await Promise.all(nodes.map(async server => `ws://127.0.0.1:${await listen(server)}/relay`));
  let settings: Record<string, unknown> = {};
  const identity = await createRelayIdentityRuntime({
    crypto, readSettingsFromDisk: async () => settings, updateSettingsOnDisk: async update => settings = update(settings),
  }).getRelayIdentity();
  const open = (url: string) => startRelayHost({
    relayUrl: url, identity, localPort: port,
    async onRequest(req, access) {
      if (new Headers(req.init.headers).get('authorization') !== 'Bearer paired-device') return new Response(null, { status: 403 });
      access.admit('paired-device');
      return undefined;
    },
  });
  const connect = (relayUrl: string) => createRelayTunnelClient({
    relayUrl, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk,
  });
  const hosts: ReturnType<typeof open>[] = [];
  const tunnels: TestTunnel[] = [];
  const request = { headers: { authorization: 'Bearer paired-device' }, signal: AbortSignal.timeout(5000) };
  try {
    const absent = connect(urls[0]!);
    tunnels.push(absent);
    await expect(absent.fetch('/health', request)).rejects.toMatchObject({ code: 4100 });
    hosts.push(...urls.map(open));
    await expect.poll(() => relays.every(relay => relay.stats().registeredHosts === 1)).toBe(true);
    const older = connect(urls[0]!);
    const replacement = connect(urls[1]!);
    tunnels.push(older, replacement);
    expect((await older.fetch('/health', { signal: request.signal })).status).toBe(403);
    const capacity = connect(urls[0]!);
    tunnels.push(capacity);
    await expect(capacity.fetch('/health', request)).rejects.toMatchObject({ code: 1013 });
    const stream = await older.fetch('/api/stream', request);
    expect(stream.status).toBe(200);
    const drained = relays[0]!.drain();
    await expect.poll(() => older.getStatus().draining).toBe(true);
    const rejected = connect(urls[0]!);
    try {
      await expect(rejected.fetch('/health', request)).rejects.toMatchObject({ code: 4101 });
    } finally { rejected.close(); }
    expect(await (await replacement.fetch('/health', request)).text()).toBe('reachable');
    finish();
    expect(await stream.text()).toBe('before after');
    older.close();
    await drained;
    expect(relays[1]!.stats().connections.admitted).toBe(1);
    hosts[1]!.revokeClient('paired-device');
    await expect.poll(() => relays[1]!.stats().connections.admitted).toBe(0);
  } catch (error) {
    throw new Error(JSON.stringify({ transports: tunnels.map(tunnel => tunnel.getStatus()),
      nodes: relays.map(relay => relay.stats()), hosts: hosts.map(host => host.getStatus()) }), { cause: error });
  } finally {
    finish();
    for (const tunnel of tunnels) tunnel.close();
    for (const host of hosts) host.stop();
    for (const relay of relays) relay();
    for (const server of [...nodes, origin]) { server.closeAllConnections(); server.close(); }
  }
}, 12_000);

test('node v2 proves access on each socket, supports two codes and advertises STUN', async () => {
  const external = process.env.VARIN_RELAY_TEST_URL;
  const advertisedStun = 'stun:127.0.0.1:3478';
  const server = createServer();
  expect(() => attachRelayNode(server, { maxBufferedBytes: 1024 * 1024 })).toThrow('VARIN_RELAY_ACCESS_CODES');
  const running = external ? undefined : attachRelayNode(server, {
    accessCodes: ['first-code', 'second-code'], stun: advertisedStun, maxBufferedBytes: 1024 * 1024,
  });
  const url = external ?? ('ws://127.0.0.1:' + await listen(server) + '/relay');
  const origin = createServer((_request, response) => response.end('reachable'));
  const localPort = await listen(origin);
  let settings: Record<string, unknown> = {};
  const identity = await createRelayIdentityRuntime({
    crypto, readSettingsFromDisk: async () => settings, updateSettingsOnDisk: async update => settings = update(settings),
  }).getRelayIdentity();
  const hosts: ReturnType<typeof startRelayHost>[] = [];
  const tunnels: TestTunnel[] = [];
  const sockets: WebSocket[] = [];
  const started = (code?: string) => {
    const host = startRelayHost({ relayUrl: url, identity, localPort, getAccessCode: () => code,
      async onRequest(_request, access) { access.admit('test-device'); return undefined; },
    });
    hosts.push(host);
    return host;
  };
  const register = async () => {
    const route = new URL(url);
    route.searchParams.set('v', '2');
    route.searchParams.set('role', 'host-control');
    route.searchParams.set('serverId', identity.serverId);
    const socket = new WebSocket(route);
    sockets.push(socket);
    const [raw] = await once(socket, 'message');
    const challenge = JSON.parse(raw.toString());
    expect(challenge.type).toBe('challenge');
    return { socket, nonce: challenge.nonce as string };
  };
  try {
    if (!external) {
      const wrong = started('wrong-code');
      await expect.poll(() => wrong.getStatus().refusal).toBe('access_code');
      wrong.stop();
      const first = await register();
      const proof = { type: 'register', ...identity.signRelayAuth('host-control', undefined, first.nonce),
        proof: accessProof('first-code', registrationMessage(first.nonce, identity.serverId, 'host-control')) };
      const sync = once(first.socket, 'message');
      first.socket.send(JSON.stringify(proof));
      expect(JSON.parse((await sync)[0].toString())).toMatchObject({ type: 'sync', stun: advertisedStun });
      const replay = await register();
      const refused = once(replay.socket, 'close');
      replay.socket.send(JSON.stringify(proof));
      expect((await refused)[0]).toBe(4003);
    }
    const host = started(external ? process.env.VARIN_RELAY_TEST_ACCESS_CODE : 'second-code');
    await expect.poll(() => host.getStatus().state, { timeout: 5000 }).toBe('connected');
    const tunnel = createRelayTunnelClient({ relayUrl: url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk });
    tunnels.push(tunnel);
    expect(await (await tunnel.fetch('/health', { signal: AbortSignal.timeout(5000) })).text()).toBe('reachable');
  } finally {
    for (const tunnel of tunnels) tunnel.close();
    for (const host of hosts) host.stop();
    for (const socket of sockets) socket.terminate();
    running?.();
    server.close();
    origin.closeAllConnections();
    origin.close();
  }
}, 15_000);

test('UDP STUN returns the mapped address on IPv4 and IPv6', async () => {
  const socket = listenRelayStun(0);
  try {
    await once(socket, 'listening');
    const port = socket.address().port;
    expect(await probeRelayStun('stun:127.0.0.1:' + port, AbortSignal.timeout(1000))).toBe(true);
    expect(await probeRelayStun('stun:[::1]:' + port, AbortSignal.timeout(1000))).toBe(true);
  } finally { socket.close(); }
});
