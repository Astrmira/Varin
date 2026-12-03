import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { RelayNodeCloseCode } from '@varin/application-client/relay-directory';
import { ENCRYPTED_FRAME_HEADER_BYTES, MAX_PLAINTEXT_FRAME_BYTES } from './e2ee.js';
import { deriveServerId } from './signing-key.js';

const MAX_WIRE_MESSAGE = MAX_PLAINTEXT_FRAME_BYTES + ENCRYPTED_FRAME_HEADER_BYTES + 16;
const ADMISSION_BYTES = 8 * MAX_WIRE_MESSAGE;
const ADMISSION_MS = 30_000;
const PING_INTERVAL_MS = 30_000;
const RATE_INTERVAL_MS = 60_000;

type Host = { control?: WebSocket; links: Map<string, Link>; draining: boolean; examined: number };
type Direction = { source: WebSocket; target: WebSocket; queued: Frame[]; sending: boolean };
type Frame = { direction: Direction; data: RawData; binary: boolean; bytes: number; signaling: boolean };
type Link = {
  client: WebSocket; data?: WebSocket; pendingData?: WebSocket; peerOnly: boolean; accepted: boolean; version: string;
  remaining: number; admissionTimer?: NodeJS.Timeout; clientDirection?: Direction; dataDirection?: Direction;
  openingFrame?: { data: RawData; bytes: number };
};
type Refusal = 'not_here' | 'draining' | 'capacity' | 'rate' | 'authentication' | 'admission_timeout' | 'admission_bytes';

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
  path = '/relay', requireAdmission = true, allowLegacyHost = false, maxBufferedBytes,
  pendingPerHost = 32, upgradesPerMinute = 1200, registrationsPerMinute = 240,
  drainMs = 120_000, bytesPerSecond, clientAddress = req => req.socket.remoteAddress ?? '',
}: {
  path?: string; requireAdmission?: boolean; allowLegacyHost?: boolean; maxBufferedBytes: number;
  pendingPerHost?: number; upgradesPerMinute?: number; registrationsPerMinute?: number; drainMs?: number;
  bytesPerSecond?: number; clientAddress?: (request: IncomingMessage) => string;
}) {
  for (const n of [maxBufferedBytes, pendingPerHost, upgradesPerMinute, registrationsPerMinute, drainMs, bytesPerSecond ?? 1]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid relay capacity configuration');
  }
  if (maxBufferedBytes < 2 * MAX_WIRE_MESSAGE) throw new Error('Invalid relay buffer budget');
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_MESSAGE, allowSynchronousEvents: false });
  const hosts = new Map<string, Host>();
  const live = new WeakSet<WebSocket>();
  const rate = new Map<string, { interval: number; clients: number; hosts: number }>();
  const refusals: Partial<Record<Refusal, number>> = {};
  const waiting = new Map<Host, Set<Direction>>();
  const signalingBudget = Math.min(Math.floor(maxBufferedBytes / 2), 4 * ADMISSION_BYTES);
  const maxLinks = Math.floor(maxBufferedBytes / (2 * MAX_WIRE_MESSAGE));
  const maxPeerLinks = Math.max(1, Math.floor(signalingBudget / (2 * MAX_WIRE_MESSAGE)));
  let links = 0;
  let peerLinks = 0;
  let businessBytes = 0;
  let signalingBytes = 0;
  let queuedBytes = 0;
  let forwardedBytes = 0;
  let scheduled: NodeJS.Timeout | undefined;
  let scheduledAt = 0;
  let nextBusinessSend = 0;
  let serviced = 0;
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

  function rejectClient(req: IncomingMessage, socket: Duplex, head: Buffer, version: string, reason: Refusal, code: number) {
    count(reason);
    if (version !== '2') return rejectUpgrade(socket, '503 Service Unavailable');
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      ws.close(code, reason);
    });
  }

  function schedule(wait = 0) {
    if (closed) return;
    const at = Date.now() + wait;
    if (scheduled) {
      if (scheduledAt <= at) return;
      clearTimeout(scheduled);
    }
    scheduledAt = at;
    scheduled = setTimeout(pump, wait).unref();
  }

  function pump() {
    scheduled = undefined;
    const now = Date.now();
    let nextDelay: number | undefined;
    while (waiting.size) {
      let candidate: { host: Host; frame: Frame } | undefined;
      for (const [host, directions] of waiting) {
        for (const direction of directions) {
          const frame = direction.queued[0];
          if (direction.sending || !frame) continue;
          if (frame.signaling ? signalingBytes + frame.bytes > signalingBudget
            : businessBytes + frame.bytes > maxBufferedBytes - signalingBudget) continue;
          if (!frame.signaling && bytesPerSecond && nextBusinessSend > now) {
            nextDelay = nextBusinessSend - now;
            continue;
          }
          if (!candidate || (frame.signaling && !candidate.frame.signaling)
            || frame.signaling === candidate.frame.signaling && host.examined < candidate.host.examined) candidate = { host, frame };
        }
      }
      if (!candidate) break;
      const { host, frame } = candidate;
      const { direction, bytes, signaling } = frame;
      direction.queued.shift();
      queuedBytes -= bytes;
      direction.sending = true;
      if (signaling) signalingBytes += bytes;
      else {
        businessBytes += bytes;
        serviced = Math.max(serviced, host.examined);
        host.examined = serviced + bytes;
        if (bytesPerSecond) nextBusinessSend = now + Math.ceil(bytes * 1000 / bytesPerSecond);
      }
      direction.target.send(frame.data, { binary: frame.binary }, error => {
        direction.sending = false;
        if (signaling) signalingBytes -= bytes;
        else businessBytes -= bytes;
        if (error) direction.source.terminate();
        else {
          forwardedBytes += bytes;
          if (!direction.queued.length && direction.source.readyState === WebSocket.OPEN) direction.source.resume();
        }
        if (!direction.queued.length) unqueue(host, direction);
        schedule();
      });
    }
    if (nextDelay !== undefined) schedule(nextDelay);
  }

  function unqueue(host: Host, direction: Direction) {
    const directions = waiting.get(host);
    directions?.delete(direction);
    if (!directions?.size) waiting.delete(host);
  }

  function forward(host: Host, link: Link, direction: Direction | undefined, data: RawData, binary: boolean) {
    if (!direction || direction.target.readyState !== WebSocket.OPEN) return;
    const bytes = Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength;
    const signaling = link.peerOnly || !link.accepted;
    if (signaling && (link.remaining -= bytes) < 0) {
      count('admission_bytes');
      link.client.close(4003, 'Pairing or device authorization required');
      return;
    }
    direction.source.pause();
    direction.queued.push({ direction, data, binary, bytes, signaling });
    queuedBytes += bytes;
    const directions = waiting.get(host) ?? new Set();
    directions.add(direction);
    waiting.set(host, directions);
    if (!direction.sending) schedule();
  }

  function attemptRate(req: IncomingMessage, control: boolean) {
    const address = clientAddress(req);
    const interval = Math.floor(Date.now() / RATE_INTERVAL_MS);
    let counter = rate.get(address);
    if (counter?.interval !== interval) rate.set(address, counter = { interval, clients: 0, hosts: 0 });
    return control ? ++counter.hosts <= registrationsPerMinute : ++counter.clients <= upgradesPerMinute;
  }

  function beginHostDrain(owner: Host) {
    owner.draining = true;
    tell(owner.control, { type: 'draining' });
    for (const link of owner.links.values()) {
      if (!link.accepted || link.peerOnly) link.client.close(RelayNodeCloseCode.Draining, 'draining');
      else if (link.version === '2') tell(link.client, { type: 'relay.draining' });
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
    if ((version !== '1' && version !== '2') || !/^[\w-]{43}$/.test(serverId) || (!control && !data && role !== 'client')) {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    const owner = hosts.get(serverId);
    const peerOnly = url.searchParams.get('purpose') === 'peer';
    if (role === 'client') {
      if (!attemptRate(req, false)) { count('rate'); return rejectUpgrade(socket, '429 Too Many Requests'); }
      if (draining || owner?.draining) return rejectClient(req, socket, head, version, 'draining', RelayNodeCloseCode.Draining);
      if (!owner || owner.control?.readyState !== WebSocket.OPEN) return rejectClient(req, socket, head, version, 'not_here', RelayNodeCloseCode.NotRegistered);
      const pending = [...owner.links.values()].filter(link => !link.accepted).length;
      const full = peerOnly ? peerLinks >= maxPeerLinks : links - peerLinks >= maxLinks
        || queuedBytes + businessBytes + signalingBytes >= maxBufferedBytes;
      if (full || pending >= pendingPerHost) {
        return rejectClient(req, socket, head, version, 'capacity', RelayNodeCloseCode.Capacity);
      }
    }
    if (control && (draining || !attemptRate(req, true))) {
      count(draining ? 'draining' : 'rate');
      return rejectUpgrade(socket, draining ? '503 Service Unavailable' : '429 Too Many Requests');
    }
    const link = data ? owner?.links.get(connectionId) : undefined;
    if (data && (!link || link.data || link.pendingData || owner?.draining)) return rejectUpgrade(socket, '404 Not Found');
    if (role !== 'client' && version === '1') {
      const ts = Number(url.searchParams.get('ts'));
      if (!allowLegacyHost || !Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > RATE_INTERVAL_MS
        || !verifyHost(serverId, url.searchParams.get('sig'), url.searchParams.get('pk'), `${ts}.${serverId}.${role}.${connectionId}`)) {
        count('authentication');
        return rejectUpgrade(socket, '401 Unauthorized');
      }
    }

    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      live.add(ws);
      ws.on('pong', () => live.add(ws));
      if (role === 'client' && owner) {
        const id = crypto.randomUUID();
        const next: Link = { client: ws, peerOnly, version, accepted: !requireAdmission && !peerOnly, remaining: ADMISSION_BYTES };
        owner.links.set(id, next);
        links++;
        if (peerOnly) peerLinks++;
        if (!next.accepted) {
          next.admissionTimer = setTimeout(() => {
            count('admission_timeout');
            ws.close(4003, 'Pairing or device authorization required');
          }, ADMISSION_MS).unref();
        }
        ws.on('message', (bytes, binary) => {
          if (next.clientDirection) { forward(owner, next, next.clientDirection, bytes, binary); return; }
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
            unqueue(owner, direction);
          }
          owner.links.delete(id);
          links--;
          if (peerOnly) peerLinks--;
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
          const active = hosts.get(serverId) ?? { links: new Map<string, Link>(), draining: false, examined: serviced };
          hosts.set(serverId, active);
          const previous = active.control;
          active.control = ws;
          active.draining = false;
          previous?.close(4001, 'Control replaced');
          tell(ws, { type: 'sync', connectionIds: [...active.links.keys()],
            peerConnectionIds: [...active.links].filter(([, stream]) => stream.peerOnly).map(([id]) => id),
            ...(requireAdmission ? { admission: 'host-v1' } : {}) });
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
        if (version === '2') tell(ws, { type: 'registered' });
        ws.on('message', (bytes, binary) => forward(owner, link, link.dataDirection, bytes, binary));
        ws.on('close', () => link.client.close(1001, 'Host disconnected'));
        if (link.openingFrame) {
          const { data: hello, bytes } = link.openingFrame;
          delete link.openingFrame;
          queuedBytes -= bytes;
          forward(owner, link, link.clientDirection, hello, false);
        }
      };

      if (version === '1') { register(); return; }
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
          const auth = binary ? null : JSON.parse(raw.toString()) as { type?: string; pk?: string; sig?: string };
          if (auth?.type === 'register' && verifyHost(serverId, auth.sig, auth.pk, `varin-relay-node-v2.${nonce}.${serverId}.${role}.${connectionId}`)) {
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
    const interval = Math.floor(Date.now() / RATE_INTERVAL_MS);
    for (const [address, entry] of rate) if (entry.interval !== interval) rate.delete(address);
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
    clearTimeout(scheduled);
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
      bufferedBytes: queuedBytes + businessBytes + signalingBytes, forwardedBytes,
      capacityRefusals: refusals.capacity ?? 0, refusals: { ...refusals }, draining };
  } });
}
