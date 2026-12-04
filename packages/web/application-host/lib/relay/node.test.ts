import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { expect, test } from 'vitest';
import { attachRelayNode } from './node.js';
import { createRelayIdentityRuntime } from './identity.js';
import { startRelayHost } from './host-client.js';
import { accessProof, registrationMessage } from './admission.js';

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
  const external = process.env.VARIN_RELAY_TEST_URL;
  let finish = () => {};
  const finishResponse = new Promise<void>(resolve => { finish = resolve; });
  const origin = createServer((req, res) => {
    if (req.url === '/api/stream') {
      res.write('before ');
      void finishResponse.then(() => res.end('after'));
    } else res.end('reachable');
  });
  const primary = external ? undefined : createServer();
  const secondary = createServer();
  const first = primary && attachRelayNode(primary, { maxBufferedBytes: 256 * 1024, open: true });
  const second = attachRelayNode(secondary, { maxBufferedBytes: 256 * 1024, open: true });
  const port = await listen(origin);
  const url = external ?? `ws://127.0.0.1:${await listen(primary!)}/relay`;
  const fallback = `ws://127.0.0.1:${await listen(secondary)}/relay`;
  let settings: Record<string, unknown> = {};
  const identity = await createRelayIdentityRuntime({
    crypto, readSettingsFromDisk: async () => settings, updateSettingsOnDisk: async update => settings = update(settings),
  }).getRelayIdentity();
  const open = (url: string, accessCode?: string) => startRelayHost({
    relayUrl: url, identity, localPort: port, getAccessCode: () => accessCode,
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
    const absent = connect(url);
    tunnels.push(absent);
    await expect(absent.fetch('/health', request)).rejects.toMatchObject({ code: 4100 });
    hosts.push(open(url, external ? process.env.VARIN_RELAY_TEST_ACCESS_CODE : undefined), open(fallback));
    await expect.poll(() => hosts.every(host => host.getStatus().state === 'connected'), { timeout: 5000 }).toBe(true);
    const older = connect(url);
    const replacement = connect(fallback);
    tunnels.push(older, replacement);
    expect((await older.fetch('/health', { signal: request.signal })).status).toBe(403);
    if (!external || process.env.VARIN_RELAY_TEST_CAPACITY === '1') {
      const capacity = connect(url);
      tunnels.push(capacity);
      await expect(capacity.fetch('/health', request)).rejects.toMatchObject({ code: 1013 });
    }
    const stream = await older.fetch('/api/stream', request);
    expect(stream.status).toBe(200);
    const drained = first?.drain();
    if (external) hosts[0]!.drain();
    await expect.poll(() => older.getStatus().draining).toBe(true);
    const rejected = connect(url);
    try {
      await expect(rejected.fetch('/health', request)).rejects.toMatchObject({ code: 4101 });
    } finally { rejected.close(); }
    expect(await (await replacement.fetch('/health', request)).text()).toBe('reachable');
    finish();
    expect(await stream.text()).toBe('before after');
    older.close();
    await drained;
    expect(second.stats().connections.admitted).toBe(1);
    hosts[1]!.revokeClient('paired-device');
    await expect.poll(() => second.stats().connections.admitted).toBe(0);
  } catch (error) {
    throw new Error(JSON.stringify({ transports: tunnels.map(tunnel => tunnel.getStatus()),
      nodes: [first?.stats(), second.stats()], hosts: hosts.map(host => host.getStatus()) }), { cause: error });
  } finally {
    finish();
    for (const tunnel of tunnels) tunnel.close();
    for (const host of hosts) host.stop();
    first?.();
    second();
    for (const server of [primary, secondary, origin]) { server?.closeAllConnections(); server?.close(); }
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
  const started = (getAccessCode: () => string | undefined) => {
    const host = startRelayHost({ relayUrl: url, identity, localPort, getAccessCode,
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
      let code = 'wrong-code';
      const wrong = started(() => code);
      await expect.poll(() => wrong.getStatus().refusal).toBe('access_code');
      code = 'first-code';
      wrong.retryRegistration();
      expect(wrong.getStatus()).toMatchObject({ state: 'connecting', refusal: undefined });
      await expect.poll(() => wrong.getStatus().state).toBe('connected');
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
    const host = started(() => external ? process.env.VARIN_RELAY_TEST_ACCESS_CODE : 'second-code');
    await expect.poll(() => host.getStatus().state, { timeout: 5000 }).toBe('connected');
    const tunnel = createRelayTunnelClient({ relayUrl: url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk });
    tunnels.push(tunnel);
    expect(await (await tunnel.fetch('/health', { signal: AbortSignal.timeout(5000) })).text()).toBe('reachable');
    host.retryRegistration();
    expect(host.getStatus().state).toBe('connected');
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
