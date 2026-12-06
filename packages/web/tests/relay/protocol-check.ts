import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { on, once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { RelayNodeCloseCode } from '@varin/application-client/relay-directory';
import { accessProof, registrationMessage } from '../../application-host/lib/relay/admission.js';
import { createRelayIdentityRuntime, type RelayIdentity } from '../../application-host/lib/relay/identity.js';
import { startRelayHost } from '../../application-host/lib/relay/host-client.js';

const IO_TIMEOUT_MS = 10_000;
const PRE_ADMISSION_MS = 30_000;
const FRAME_BYTES = 64 * 1024 + 13 + 16;
const ADMISSION_BYTES = 8 * FRAME_BYTES;

type DeviceTunnel = {
  getStatus(): { draining?: boolean };
  fetch(path: string, init?: RequestInit): Promise<Response>;
  close(): void;
};

export interface RelayCheckOptions {
  url: string;
  createDeviceTunnel(options: { relayUrl: string; serverId: string; hostEncPubJwk: RelayIdentity['hostEncPubJwk'] }): DeviceTunnel;
  accessCode?: string;
  full?: boolean;
  capacity?: boolean;
  onCheck?: (name: string) => void;
}

export async function checkRelayProtocol({ url, createDeviceTunnel, accessCode, full, capacity, onCheck }: RelayCheckOptions) {
  const sockets = new Set<WebSocket>();
  const tunnels = new Set<DeviceTunnel>();
  let settings: Record<string, unknown> = {};
  const identity = await createRelayIdentityRuntime({ crypto, readSettingsFromDisk: async () => settings,
    updateSettingsOnDisk: async update => settings = update(settings),
  }).getRelayIdentity();
  let finishResponse!: () => void;
  const inFlight = new Promise<void>(resolve => { finishResponse = resolve; });
  const origin = createServer((request, response) => {
    if (request.url === '/api/stream') {
      response.write('before ');
      void inFlight.then(() => response.end('after'));
    } else response.end('relay-ok');
  });
  const originReady = once(origin, 'listening');
  origin.listen(0, '127.0.0.1');
  await originReady;
  const address = origin.address();
  assert(address && typeof address !== 'string');

  function rawSocket(role: string, connectionId = '') {
    const address = new URL(url);
    address.searchParams.set('v', '2');
    address.searchParams.set('role', role);
    address.searchParams.set('serverId', identity.serverId);
    if (connectionId) address.searchParams.set('connectionId', connectionId);
    const socket = new WebSocket(address);
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    return socket;
  }

  async function message(socket: WebSocket) {
    const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
    return JSON.parse(raw.toString()) as { type: string; nonce?: string; connectionId?: string; admission?: string };
  }

  async function challenge(role: 'host-control' | 'host-data', connectionId = '', code = accessCode) {
    const socket = rawSocket(role, connectionId);
    const { type, nonce } = await message(socket);
    assert.equal(type, 'challenge');
    assert.match(nonce ?? '', /^[\w-]{43}$/);
    const auth = identity.signRelayAuth(role, connectionId, nonce!);
    const proof = code && accessProof(code, registrationMessage(nonce!, identity.serverId, role, connectionId));
    return { socket, register: { type: 'register', ...auth, ...(proof && { proof }) } };
  }

  async function closeCode(socket: WebSocket, timeout = IO_TIMEOUT_MS) {
    const [code, reason] = await once(socket, 'close', { signal: AbortSignal.timeout(timeout) });
    return { code: Number(code), reason: reason.toString() as string };
  }

  function tunnel() {
    const client = createDeviceTunnel({ relayUrl: url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk });
    tunnels.add(client);
    return client;
  }

  async function registeredWire(role: 'host-control' | 'host-data', connectionId = '') {
    const { socket, register } = await challenge(role, connectionId);
    const received = message(socket);
    socket.send(JSON.stringify(register));
    const reply = await received;
    assert.equal(reply.type, role === 'host-control' ? 'sync' : 'registered');
    if (role === 'host-control') assert.equal(reply.admission, 'host-v1');
    return socket;
  }

  async function device(control: WebSocket) {
    const messages = on(control, 'message', { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
    const client = rawSocket('client');
    for await (const [raw] of messages) {
      const reply = JSON.parse(raw.toString()) as { type: string; connectionId?: string };
      if (reply.type !== 'connected') continue;
      assert(reply.connectionId);
      return { client, id: reply.connectionId };
    }
    throw new Error('No device connection notification');
  }

  async function eventually(predicate: () => boolean) {
    const until = Date.now() + IO_TIMEOUT_MS;
    while (!predicate()) {
      assert(Date.now() < until, 'Timed out waiting for relay state');
      await delay(20);
    }
  }

  let host: ReturnType<typeof startRelayHost> | undefined;
  try {
    const init = () => ({ headers: { Authorization: 'Bearer relay-probe' }, signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
    const absent = tunnel();
    await assert.rejects(absent.fetch('/health', init()), { code: RelayNodeCloseCode.NotRegistered });
    absent.close();
    onCheck?.('host not registered');

    const first = await challenge('host-control');
    const signed = message(first.socket);
    first.socket.send(JSON.stringify(first.register));
    assert.equal((await signed).type, 'sync');
    const stale = await challenge('host-control');
    const rejected = closeCode(stale.socket);
    stale.socket.send(JSON.stringify(first.register));
    assert.deepEqual(await rejected, { code: 4003, reason: 'authentication' });
    first.socket.close();
    if (accessCode) {
      const wrong = await challenge('host-control', '', crypto.randomUUID());
      const denied = closeCode(wrong.socket);
      wrong.socket.send(JSON.stringify(wrong.register));
      assert.deepEqual(await denied, { code: 4003, reason: 'access_code' });
    }
    onCheck?.('challenge authentication and access code');

    host = startRelayHost({ relayUrl: url, identity, localPort: address.port, getAccessCode: () => accessCode,
      async onRequest(request, access) {
        if (new Headers(request.init.headers).get('authorization') !== 'Bearer relay-probe') return new Response(null, { status: 403 });
        access.admit('probe-device');
      },
    });
    await eventually(() => host?.getStatus().state === 'connected');
    const live = tunnel();
    assert.equal(await (await live.fetch('/health', init())).text(), 'relay-ok');
    onCheck?.('encrypted device request');

    if (capacity) {
      const extra = tunnel();
      await assert.rejects(extra.fetch('/health', init()), { code: RelayNodeCloseCode.Capacity });
      extra.close();
      onCheck?.('capacity signal');
    }

    const stream = await live.fetch('/api/stream', init());
    assert.equal(stream.status, 200);
    host.drain();
    await eventually(() => live.getStatus().draining === true);
    const draining = tunnel();
    await assert.rejects(draining.fetch('/health', init()), { code: RelayNodeCloseCode.Draining });
    draining.close();
    finishResponse();
    assert.equal(await stream.text(), 'before after');
    live.close();
    await eventually(() => host?.getStatus().state === 'disabled');
    onCheck?.('drain signal and in-flight response');
    if (!full) return;

    const control = await registeredWire('host-control');
    const started = Date.now();
    const pending = await device(control);
    const expired = await closeCode(pending.client, PRE_ADMISSION_MS + IO_TIMEOUT_MS);
    assert.equal(expired.code, 4003);
    assert(Date.now() - started >= PRE_ADMISSION_MS - 1000, 'Admission closed before its deadline');
    onCheck?.('admission deadline');

    const limited = await device(control);
    const source = await registeredWire('host-data', limited.id);
    const frames = on(limited.client, 'message', { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
    const payload = Buffer.alloc(FRAME_BYTES);
    try {
      for (let sent = 0; sent < ADMISSION_BYTES; sent += payload.length) {
        source.send(payload);
        const next = await frames.next();
        assert.equal(next.value?.[0].byteLength, payload.length);
      }
    } finally { await frames.return?.(); }
    const capped = closeCode(limited.client);
    source.send(Buffer.from([0]));
    assert.equal((await capped).code, 4003);
    onCheck?.('admission byte boundary');

    const admitted = await device(control);
    const data = await registeredWire('host-data', admitted.id);
    control.send(JSON.stringify({ type: 'admit', connectionId: admitted.id }));
    admitted.client.pause();
    const ordered = on(admitted.client, 'message', { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
    const chunks = 96;
    const resume = setTimeout(() => admitted.client.resume(), 50);
    try {
      await Promise.all([
        (async () => {
          for (let index = 0; index < chunks; index++) {
            const frame = Buffer.alloc(FRAME_BYTES);
            frame.writeUInt32BE(index);
            await new Promise<void>((resolve, reject) => data.send(frame, error => error ? reject(error) : resolve()));
          }
        })(),
        (async () => {
          for (let index = 0; index < chunks; index++) {
            const received = await ordered.next();
            const frame = received.value?.[0] as Buffer | undefined;
            assert.equal(frame?.length, FRAME_BYTES);
            assert.equal(frame?.readUInt32BE(), index);
          }
        })(),
      ]);
    } finally {
      clearTimeout(resume);
      admitted.client.resume();
      await ordered.return?.();
    }
    onCheck?.('ordered forwarding through a paused receiver');
  } finally {
    finishResponse();
    host?.stop();
    for (const client of tunnels) client.close();
    for (const socket of sockets) socket.terminate();
    origin.closeAllConnections();
    origin.close();
  }
}
