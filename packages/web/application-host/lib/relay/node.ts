import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { ENCRYPTED_FRAME_HEADER_BYTES, MAX_PLAINTEXT_FRAME_BYTES, RELAY_PROTOCOL_VERSION } from './e2ee.js';
import { deriveServerId } from './signing-key.js';

const MAX_WIRE_MESSAGE = MAX_PLAINTEXT_FRAME_BYTES + ENCRYPTED_FRAME_HEADER_BYTES + 16;
// Enough for the handshake, health/auth probes and one complete pairing request.
const ADMISSION_BYTES = 8 * MAX_WIRE_MESSAGE;
const ADMISSION_MS = 30_000;
const SIGNATURE_CLOCK_WINDOW_MS = 60_000;
const PING_INTERVAL_MS = 30_000;

type Host = { control?: WebSocket; links: Map<string, Link> };
type Link = { client: WebSocket; data?: WebSocket; peerOnly: boolean; accepted: boolean; remaining: number; admissionTimer?: NodeJS.Timeout };

function verifyHost(url: URL, serverId: string, role: string, connectionId: string): boolean {
  const ts = Number(url.searchParams.get('ts'));
  const pk = url.searchParams.get('pk') ?? '';
  const sig = url.searchParams.get('sig') ?? '';
  if (!Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > SIGNATURE_CLOCK_WINDOW_MS || pk.length > 512 || sig.length !== 86) return false;
  try {
    const jwk = JSON.parse(Buffer.from(pk, 'base64url').toString('utf8')) as crypto.JsonWebKey;
    if (jwk.crv !== 'P-256' || jwk.kty !== 'EC' || jwk.d || deriveServerId({ crypto }, jwk) !== serverId) return false;
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return crypto.verify('sha256', Buffer.from(`${ts}.${serverId}.${role}.${connectionId}`),
      { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

/** Relay only between the authenticated Host and sockets assigned to its route. */
export function attachRelayNode(server: Server, { path = '/relay', requireAdmission = true, maxBufferedBytes }: {
  path?: string; requireAdmission?: boolean; maxBufferedBytes: number;
}) {
  if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes < 2 * MAX_WIRE_MESSAGE) throw new Error('Invalid relay buffer budget');
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_MESSAGE });
  const hosts = new Map<string, Host>();
  const live = new WeakSet<WebSocket>();
  let businessBytes = 0;
  let signalingBytes = 0;
  let forwardedBytes = 0;
  let capacityRefusals = 0;
  const signalingBudget = Math.min(Math.floor(maxBufferedBytes / 2), 4 * ADMISSION_BYTES);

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

  function forward(source: WebSocket, target: WebSocket | undefined, link: Link, data: RawData, binary: boolean) {
    // Existing clients retry their handshake hello until the second leg opens.
    if (target?.readyState !== WebSocket.OPEN) return;
    const bytes = Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength;
    if ((link.peerOnly || !link.accepted) && (link.remaining -= bytes) < 0) {
      link.client.close(4003, 'Pairing or device authorization required');
      return;
    }
    const signaling = link.peerOnly || !link.accepted;
    if (signaling ? signalingBytes + bytes > signalingBudget : businessBytes + bytes > maxBufferedBytes - signalingBudget) {
      capacityRefusals += 1;
      link.client.close(1013, 'Relay capacity reached');
      return;
    }
    source.pause();
    if (signaling) signalingBytes += bytes;
    else businessBytes += bytes;
    target.send(data, { binary }, error => {
      if (signaling) signalingBytes -= bytes;
      else businessBytes -= bytes;
      if (error) link.client.terminate();
      else {
        forwardedBytes += bytes;
        if (source.readyState === WebSocket.OPEN) source.resume();
      }
    });
  }

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try { url = new URL(req.url ?? '', 'http://relay'); }
    catch { return rejectUpgrade(socket, '400 Bad Request'); }
    const serverId = url.searchParams.get('serverId') ?? '';
    const role = url.searchParams.get('role') ?? '';
    const connectionId = url.searchParams.get('connectionId') ?? '';
    if (url.pathname !== path) return rejectUpgrade(socket, '404 Not Found');
    if (url.searchParams.get('v') !== String(RELAY_PROTOCOL_VERSION) || !/^[\w-]{43}$/.test(serverId)) {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    if (role !== 'client' && !((role === 'host-control' && !connectionId || role === 'host-data' && connectionId)
      && verifyHost(url, serverId, role, connectionId))) return rejectUpgrade(socket, '401 Unauthorized');
    let host = hosts.get(serverId);
    if (role !== 'host-control' && host?.control?.readyState !== WebSocket.OPEN) return rejectUpgrade(socket, '503 Service Unavailable');
    if (!host) { host = { links: new Map() }; hosts.set(serverId, host); }
    const owner = host;
    const link = owner.links.get(connectionId);
    if (role === 'host-data' && (!link || link.data)) return rejectUpgrade(socket, '404 Not Found');
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      live.add(ws);
      ws.on('pong', () => live.add(ws));
      if (role === 'host-control') {
        const previous = owner.control;
        owner.control = ws;
        previous?.close(4001, 'Control replaced');
        tell(ws, { type: 'sync', connectionIds: [...owner.links.keys()],
          peerConnectionIds: [...owner.links].filter(([, link]) => link.peerOnly).map(([id]) => id),
          ...(requireAdmission ? { admission: 'host-v1' } : {}) });
        ws.on('message', (raw, binary) => {
          if (binary || owner.control !== ws) return;
          try {
            const { type, connectionId: id } = JSON.parse(raw.toString()) as { type?: string; connectionId?: string };
            const pending = id && owner.links.get(id);
            if (type === 'admit' && pending) {
              pending.accepted = true;
              if (!pending.peerOnly) clearAdmission(pending);
            }
          } catch { /* Invalid control frame. */ }
        });
        ws.on('close', () => {
          if (owner.control !== ws) return;
          delete owner.control;
          if (!owner.links.size) hosts.delete(serverId);
        });
      } else if (role === 'host-data' && link) {
        link.data = ws;
        ws.on('message', (data, binary) => forward(ws, link.client, link, data, binary));
        ws.on('close', () => link.client.close(1001, 'Host disconnected'));
      } else {
        const id = crypto.randomUUID();
        const next: Link = { client: ws, peerOnly: url.searchParams.get('purpose') === 'peer', accepted: !requireAdmission, remaining: ADMISSION_BYTES };
        owner.links.set(id, next);
        if (requireAdmission || next.peerOnly) {
          next.admissionTimer = setTimeout(() => ws.close(4003, 'Pairing or device authorization required'), ADMISSION_MS);
          next.admissionTimer.unref();
        }
        ws.on('message', (data, binary) => forward(ws, next.data, next, data, binary));
        ws.on('close', () => {
          clearAdmission(next);
          owner.links.delete(id);
          next.data?.close(1001, 'Client disconnected');
          tell(owner.control, { type: 'disconnected', connectionId: id });
          if (!owner.control && !owner.links.size) hosts.delete(serverId);
        });
        tell(owner.control, { type: 'connected', connectionId: id, ...(next.peerOnly ? { purpose: 'peer' } : {}) });
      }
    });
  };
  server.on('upgrade', upgrade);
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!live.delete(ws)) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, PING_INTERVAL_MS);
  heartbeat.unref();
  const close = () => {
    clearInterval(heartbeat);
    server.off('upgrade', upgrade);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  };
  return Object.assign(close, { stats: () => ({ registeredHosts: hosts.size, sockets: wss.clients.size,
    bufferedBytes: businessBytes + signalingBytes, forwardedBytes, capacityRefusals }) });
}
