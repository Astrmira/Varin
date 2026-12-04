import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { RelayNodeCloseCode } from '@varin/application-client/relay-directory';
import { ENCRYPTED_FRAME_HEADER_BYTES, MAX_PLAINTEXT_FRAME_BYTES } from './e2ee.js';
import { deriveServerId } from './signing-key.js';
import { createRelayAdmission, registrationMessage, type RelayAdmissionRules } from './admission.js';

const MAX_WIRE_MESSAGE = MAX_PLAINTEXT_FRAME_BYTES + ENCRYPTED_FRAME_HEADER_BYTES + 16;
const ADMISSION_BYTES = 8 * MAX_WIRE_MESSAGE;
const ADMISSION_MS = 30_000;
const PING_INTERVAL_MS = 30_000;

type Host = { control?: WebSocket; links: Map<string, Link>; draining: boolean };
type Direction = { source: WebSocket; target: WebSocket; queued: Frame[]; sending: boolean };
type Frame = { direction: Direction; data: RawData; binary: boolean; bytes: number };
type Link = {
  client: WebSocket; data?: WebSocket; pendingData?: WebSocket; peerOnly: boolean; accepted: boolean;
  remaining: number; admissionTimer?: NodeJS.Timeout; clientDirection?: Direction; dataDirection?: Direction;
  openingFrame?: { data: RawData; bytes: number };
};
type Refusal = 'not_here' | 'draining' | 'capacity' | 'policy' | 'access_code' | 'authentication' | 'admission_timeout' | 'admission_bytes';

function verifyHost(serverId: string, signature: unknown, publicKey: unknown, input: string): boolean {
  if (typeof publicKey !== 'string' || publicKey.length > 512 || typeof signature !== 'string' || signature.length !== 86) return false;
  try {
    const jwk = JSON.parse(Buffer.from(publicKey, 'base64url').toString('utf8')) as crypto.JsonWebKey;
    if (jwk.crv !== 'P-256' || jwk.kty !== 'EC' || jwk.d || deriveServerId({ crypto }, jwk) !== serverId) return false;
    return crypto.verify('sha256', Buffer.from(input), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }),
      dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  } catch { return false; }
}

export function attachRelayNode(server: Server, {
  path = '/relay', maxBufferedBytes, accessCodes, open, stun, drainMs = 120_000, rules,
}: {
  path?: string; maxBufferedBytes: number; drainMs?: number;
  accessCodes?: string[]; open?: boolean; stun?: string | (() => string | undefined); rules?: RelayAdmissionRules;
}) {
  if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes < 2 * MAX_WIRE_MESSAGE
    || !Number.isSafeInteger(drainMs) || drainMs <= 0) throw new Error('Invalid relay capacity configuration');
  const admitHost = createRelayAdmission({ ...(accessCodes && { accessCodes }), ...(open !== undefined && { open }) });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_MESSAGE, allowSynchronousEvents: false });
  const hosts = new Map<string, Host>();
  const live = new WeakSet<WebSocket>();
  const refusals: Partial<Record<Refusal, number>> = {};
  const waiting = new Set<Direction>();
  // Each direction holds at most one read frame before pausing its socket.
  const maxLinks = Math.floor(maxBufferedBytes / (2 * MAX_WIRE_MESSAGE));
  let links = 0;
  let queuedBytes = 0;
  let sendingBytes = 0;
  let forwardedBytes = 0;
  let scheduled: NodeJS.Immediate | undefined;
  let draining = false;
  let drainTimer: NodeJS.Timeout | undefined;
  let completeDrain: (() => void) | undefined;

  const count = (reason: Refusal) => { refusals[reason] = (refusals[reason] ?? 0) + 1; };
  const tell = (ws: WebSocket | undefined, message: object) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message), () => {});
  };
  const clearAdmission = (link: Link) => {
    clearTimeout(link.admissionTimer);
    delete link.admissionTimer;
  };
  const rejectUpgrade = (socket: Duplex, status: string) => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  function rejectClient(req: IncomingMessage, socket: Duplex, head: Buffer, reason: Refusal, code: number) {
    count(reason);
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      ws.close(code, reason);
    });
  }

  function schedule() {
    if (!closed && waiting.size && !scheduled) scheduled = setImmediate(pump).unref();
  }

  function pump() {
    scheduled = undefined;
    for (const direction of waiting) {
      const frame = direction.queued[0];
      if (!frame || direction.sending) { waiting.delete(direction); continue; }
      if (sendingBytes + frame.bytes > maxBufferedBytes) return;
      waiting.delete(direction);
      direction.queued.shift();
      queuedBytes -= frame.bytes;
      send(frame);
    }
  }

  function send({ direction, data, binary, bytes }: Frame) {
    direction.sending = true;
    sendingBytes += bytes;
    direction.target.send(data, { binary }, error => {
      direction.sending = false;
      sendingBytes -= bytes;
      if (error) direction.source.terminate();
      else {
        forwardedBytes += bytes;
        if (!direction.queued.length && direction.source.readyState === WebSocket.OPEN) direction.source.resume();
      }
      if (direction.queued.length) waiting.add(direction);
      schedule();
    });
  }

  function forward(serverId: string, connectionId: string, link: Link, direction: Direction | undefined, data: RawData, binary: boolean) {
    if (!direction || direction.target.readyState !== WebSocket.OPEN) return;
    const bytes = Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength;
    if ((link.peerOnly || !link.accepted) && (link.remaining -= bytes) < 0) {
      count('admission_bytes');
      link.client.close(4003, 'Pairing or device authorization required');
      return;
    }
    if (rules?.frame?.({ serverId, connectionId, bytes, admitted: link.accepted, fromHost: direction === link.dataDirection }) === false) {
      count('policy');
      link.client.close(4003, 'Relay access refused');
      return;
    }
    direction.source.pause();
    const frame = { direction, data, binary, bytes };
    if (!waiting.size && !direction.sending && sendingBytes + bytes <= maxBufferedBytes) {
      send(frame);
      return;
    }
    direction.queued.push(frame);
    queuedBytes += bytes;
    if (!direction.sending) waiting.add(direction);
    schedule();
  }

  function beginHostDrain(owner: Host) {
    owner.draining = true;
    tell(owner.control, { type: 'draining' });
    for (const link of owner.links.values()) {
      if (!link.accepted || link.peerOnly) link.client.close(RelayNodeCloseCode.Draining, 'draining');
      else tell(link.client, { type: 'relay.draining' });
    }
  }

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try { url = new URL(req.url ?? '', 'http://relay'); }
    catch { return rejectUpgrade(socket, '400 Bad Request'); }
    const serverId = url.searchParams.get('serverId') ?? '';
    const role = url.searchParams.get('role') ?? '';
    const connectionId = url.searchParams.get('connectionId') ?? '';
    const version = url.searchParams.get('v') ?? '';
    if (url.pathname !== path) return rejectUpgrade(socket, '404 Not Found');
    const control = role === 'host-control' && !connectionId;
    const data = role === 'host-data' && !!connectionId;
    if (version !== '2') return rejectUpgrade(socket, '426 Upgrade Required');
    if (!/^[\w-]{43}$/.test(serverId) || (!control && !data && role !== 'client')) {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    const owner = hosts.get(serverId);
    const peerOnly = url.searchParams.get('purpose') === 'peer';
    if (role === 'client') {
      if (draining || owner?.draining) return rejectClient(req, socket, head, 'draining', RelayNodeCloseCode.Draining);
      if (!owner || owner.control?.readyState !== WebSocket.OPEN) return rejectClient(req, socket, head, 'not_here', RelayNodeCloseCode.NotRegistered);
      if (rules?.device?.({ serverId, request: req, signaling: peerOnly }) === false) return rejectClient(req, socket, head, 'policy', 4003);
      if (links >= maxLinks || queuedBytes + sendingBytes >= maxBufferedBytes) {
        return rejectClient(req, socket, head, 'capacity', RelayNodeCloseCode.Capacity);
      }
    }
    if (control && draining) return rejectUpgrade(socket, '503 Service Unavailable');
    const link = data ? owner?.links.get(connectionId) : undefined;
    if (data && (!link || link.data || link.pendingData || owner?.draining)) return rejectUpgrade(socket, '404 Not Found');

    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      live.add(ws);
      ws.on('pong', () => live.add(ws));
      if (role === 'client' && owner) {
        const id = crypto.randomUUID();
        const next: Link = { client: ws, peerOnly, accepted: false, remaining: ADMISSION_BYTES };
        owner.links.set(id, next);
        links++;
        if (!next.accepted) {
          next.admissionTimer = setTimeout(() => {
            count('admission_timeout');
            ws.close(4003, 'Pairing or device authorization required');
          }, ADMISSION_MS).unref();
        }
        ws.on('message', (bytes, binary) => {
          if (next.clientDirection) { forward(serverId, id, next, next.clientDirection, bytes, binary); return; }
          // Keep the first ClientHello while the Host is opening its data leg.
          // Its later retries do not add to the pre-admission queue.
          if (binary || next.openingFrame) return;
          const size = (bytes as Buffer).length;
          next.openingFrame = { data: bytes, bytes: size };
          queuedBytes += size;
        });
        ws.on('close', () => {
          clearAdmission(next);
          queuedBytes -= next.openingFrame?.bytes ?? 0;
          for (const direction of [next.clientDirection, next.dataDirection]) {
            if (!direction) continue;
            for (const frame of direction.queued.splice(0)) queuedBytes -= frame.bytes;
            waiting.delete(direction);
          }
          owner.links.delete(id);
          links--;
          next.data?.close(1001, 'Client disconnected');
          next.pendingData?.terminate();
          tell(owner.control, { type: 'disconnected', connectionId: id });
          if (!owner.control && !owner.links.size) hosts.delete(serverId);
          if (draining && !links) completeDrain?.();
        });
        tell(owner.control, { type: 'connected', connectionId: id, ...(next.peerOnly ? { purpose: 'peer' } : {}) });
        return;
      }

      const register = () => {
        if (control) {
          if (draining) return ws.close(RelayNodeCloseCode.Draining, 'draining');
          const active = hosts.get(serverId) ?? { links: new Map<string, Link>(), draining: false };
          hosts.set(serverId, active);
          const previous = active.control;
          active.control = ws;
          active.draining = false;
          previous?.close(4001, 'Control replaced');
          const stunAddress = typeof stun === 'function' ? stun() : stun;
          tell(ws, { type: 'sync', connectionIds: [...active.links.keys()],
            peerConnectionIds: [...active.links].filter(([, stream]) => stream.peerOnly).map(([id]) => id),
            admission: 'host-v1', ...(stunAddress && { stun: stunAddress }) });
          ws.on('message', (raw, binary) => {
            if (binary || active.control !== ws) return;
            try {
              const { type, connectionId: id } = JSON.parse(raw.toString()) as { type?: string; connectionId?: string };
              if (type === 'drain') beginHostDrain(active);
              const pending = id ? active.links.get(id) : undefined;
              if (type === 'admit' && pending) {
                pending.accepted = true;
                if (!pending.peerOnly) clearAdmission(pending);
              } else if (type === 'refuse' && pending && !pending.accepted) {
                count('capacity');
                pending.client.close(RelayNodeCloseCode.Capacity, 'capacity');
              }
            } catch { /* Invalid control frame. */ }
          });
          ws.on('close', () => {
            if (active.control !== ws) return;
            delete active.control;
            if (!active.links.size) hosts.delete(serverId);
          });
          return;
        }
        if (!owner || !link || owner.links.get(connectionId) !== link || link.data || owner.draining) return ws.close(RelayNodeCloseCode.Draining, 'draining');
        link.data = ws;
        link.clientDirection = { source: link.client, target: ws, queued: [], sending: false };
        link.dataDirection = { source: ws, target: link.client, queued: [], sending: false };
        tell(ws, { type: 'registered' });
        ws.on('message', (bytes, binary) => forward(serverId, connectionId, link, link.dataDirection, bytes, binary));
        ws.on('close', () => link.client.close(1001, 'Host disconnected'));
        if (link.openingFrame) {
          const { data: hello, bytes } = link.openingFrame;
          delete link.openingFrame;
          queuedBytes -= bytes;
          forward(serverId, connectionId, link, link.clientDirection, hello, false);
        }
      };

      if (link) link.pendingData = ws;
      const nonce = crypto.randomBytes(32).toString('base64url');
      const timer = setTimeout(() => ws.terminate(), ADMISSION_MS).unref();
      ws.once('close', () => {
        clearTimeout(timer);
        if (link?.pendingData === ws) delete link.pendingData;
      });
      ws.once('message', (raw, binary) => {
        clearTimeout(timer);
        if (link?.pendingData === ws) delete link.pendingData;
        try {
          const auth = binary ? null : JSON.parse(raw.toString()) as { type?: string; pk?: string; sig?: string; proof?: string };
          const message = registrationMessage(nonce, serverId, role, connectionId);
          if (auth?.type === 'register' && verifyHost(serverId, auth.sig, auth.pk, message)) {
            if (!admitHost(auth.proof, message)) { count('access_code'); ws.close(4003, 'access_code'); return; }
            if (rules?.host?.({ serverId, request: req, role: control ? 'host-control' : 'host-data', connectionId }) === false) {
              count('policy'); ws.close(4003, 'policy'); return;
            }
            register();
            return;
          }
        } catch { /* Invalid registration proof. */ }
        count('authentication');
        ws.close(4003, 'authentication');
      });
      tell(ws, { type: 'challenge', nonce });
    });
  };
  server.on('upgrade', upgrade);
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isPaused) continue;
      if (!live.delete(ws)) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, PING_INTERVAL_MS).unref();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearImmediate(scheduled);
    clearTimeout(drainTimer);
    server.off('upgrade', upgrade);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    completeDrain?.();
  };
  let drainingTask: Promise<void> | undefined;
  function drain() {
    drainingTask ??= new Promise<void>(resolve => {
      completeDrain = () => { completeDrain = undefined; close(); resolve(); };
      draining = true;
      for (const owner of hosts.values()) beginHostDrain(owner);
      if (!links) completeDrain();
      else drainTimer = setTimeout(() => completeDrain?.(), drainMs).unref();
    });
    return drainingTask;
  }
  return Object.assign(close, { drain, stats: () => {
    let admitted = 0;
    let pending = 0;
    let signaling = 0;
    let online = 0;
    for (const host of hosts.values()) {
      if (host.control?.readyState === WebSocket.OPEN) online++;
      for (const link of host.links.values()) {
        if (link.peerOnly) signaling++;
        else if (link.accepted) admitted++;
        else pending++;
      }
    }
    return { registeredHosts: online, sockets: wss.clients.size, connections: { admitted, pending, signaling },
      bufferedBytes: queuedBytes + sendingBytes, forwardedBytes,
      capacityRefusals: refusals.capacity ?? 0, refusals: { ...refusals }, draining };
  } });
}
