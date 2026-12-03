import { randomUUID } from 'node:crypto';
import {
  PEER_CHANNEL_LABEL, PEER_NEGOTIATION_MS, PEER_PATH, receivePeerMessages, sendPeerMessage, type PeerIceCandidate,
} from '@varin/application-client/peer-link';
import type { RTCPeerConnection, RTCDataChannel } from 'werift';
import { createRelayHostSession } from './host-session.js';
import type { RelayIdentity } from './identity.js';
import type { RelayRequest } from './tunnel-host.js';

export interface PeerDevice { id: string; expiresAt: string | null }

type PeerAttempt = { id: string; device: PeerDevice; peer: RTCPeerConnection; controller: AbortController;
  timer?: NodeJS.Timeout; confirmed: boolean; lastActivityAt: number; candidates: PeerIceCandidate[]; complete: boolean;
  wire?: ReturnType<typeof createRelayHostSession> };

const fail = (status: number, error: string) => Response.json({ error }, { status });

export function createPeerHost({ getIdentity, getLocalPort, getStun, authenticate }: {
  getIdentity: () => Promise<RelayIdentity>;
  getLocalPort: () => number;
  getStun: () => string | undefined;
  authenticate: (init: RequestInit) => Promise<PeerDevice | undefined>;
}) {
  const attempts = new Map<string, PeerAttempt>();
  const pending = new Map<string, AbortController>();
  let sweep: NodeJS.Timeout | undefined;

  function close(attempt: PeerAttempt) {
    if (!attempts.delete(attempt.id)) return;
    attempt.controller.abort();
    clearTimeout(attempt.timer);
    attempt.wire?.close();
    void attempt.peer.close().catch(() => {});
    if (!attempts.size) { clearInterval(sweep); sweep = undefined; }
  }

  function closeDevice(id: string, includeEstablished: boolean) {
    pending.get(id)?.abort();
    pending.delete(id);
    for (const attempt of attempts.values()) {
      if (attempt.device.id === id && (includeEstablished || !attempt.confirmed)) close(attempt);
    }
  }

  function attach(attempt: PeerAttempt, channel: RTCDataChannel, identity: RelayIdentity) {
    if (!attempts.has(attempt.id) || attempt.wire || channel.label !== PEER_CHANNEL_LABEL
      || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close();
      return;
    }
    const session = createRelayHostSession({
      connectionId: attempt.id, identity, getLocalPort, batch: true, batchWindowMs: 0,
      wire: {
        buffered: () => channel.bufferedAmount,
        send(data) {
          if (channel.readyState !== 'open') throw new Error('Peer channel closed');
          if (typeof data === 'string') channel.send(data);
          else sendPeerMessage(data, fragment => channel.send(Buffer.from(fragment)), attempt.peer.sctp?.maxMessageSize);
        },
        fail: () => close(attempt),
      },
      handleRequest: async ({ path, method, init }) => {
        if (attempt.confirmed) return path.startsWith(PEER_PATH) ? fail(404, 'Unknown peer request') : undefined;
        if (method !== 'POST' || path !== `${PEER_PATH}/${attempt.id}/confirm`) return fail(403, 'Confirm the peer connection first');
        const device = await authenticate(init);
        if (device?.id !== attempt.device.id || !attempts.has(attempt.id)) return fail(403, 'Device authorization required');
        attempt.confirmed = true;
        clearTimeout(attempt.timer);
        return Response.json({ serverId: identity.serverId, attempt: attempt.id });
      },
      canOpenSocket: () => attempt.confirmed,
    });
    attempt.wire = session;
    const receive = receivePeerMessages(bytes => session.receive(bytes));
    channel.onMessage.subscribe(data => {
      attempt.lastActivityAt = Date.now();
      try { if (typeof data === 'string') session.receive(data); else receive(data); }
      catch { close(attempt); }
    });
    channel.stateChanged.subscribe(state => { if (state === 'closed') close(attempt); });
    channel.error.subscribe(() => close(attempt));
  }

  const offer = async (request: RelayRequest, device: PeerDevice) => {
    const body = await new Response(request.init.body).json().catch(() => null) as { sdp?: unknown } | null;
    const sdp = body?.sdp;
    if (typeof sdp !== 'string' || sdp.match(/^m=/gm)?.length !== 1 || !/^m=application .* (?:UDP\/DTLS\/SCTP|DTLS\/SCTP) /m.test(sdp)) {
      return fail(400, 'Expected a WebRTC data channel offer');
    }
    closeDevice(device.id, false);
    const controller = new AbortController();
    pending.set(device.id, controller);
    const onAbort = () => controller.abort();
    request.init.signal?.addEventListener('abort', onAbort, { once: true });
    let attempt: PeerAttempt | undefined;
    try {
      const [identity, { RTCPeerConnection }] = await Promise.all([getIdentity(), import('werift')]);
      if (controller.signal.aborted || request.init.signal?.aborted) return fail(409, 'Peer offer superseded');
      const stun = getStun();
      const peer = new RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [], iceUseIpv6: true });
      const created: PeerAttempt = {
        id: randomUUID(), device, peer, controller, confirmed: false, lastActivityAt: Date.now(), candidates: [], complete: false,
      };
      attempt = created;
      attempts.set(created.id, created);
      created.timer = setTimeout(() => close(created), PEER_NEGOTIATION_MS);
      created.timer.unref();
      sweep ??= setInterval(() => {
        const now = Date.now();
        for (const entry of attempts.values()) {
          if (now - entry.lastActivityAt > 90_000 || entry.device.expiresAt && Date.parse(entry.device.expiresAt) <= now) close(entry);
        }
      }, 30_000).unref();
      peer.onIceCandidate.subscribe(candidate => {
        if (candidate) created.candidates.push(candidate.toJSON());
        else created.complete = true;
      });
      peer.onDataChannel.subscribe(channel => attach(created, channel, identity));
      peer.connectionStateChange.subscribe(state => { if (state === 'failed' || state === 'closed') close(created); });
      await peer.setRemoteDescription({ type: 'offer', sdp });
      const answer = await peer.createAnswer();
      if (controller.signal.aborted || !attempts.has(created.id)) { close(created); return fail(409, 'Peer offer superseded'); }
      void peer.setLocalDescription(answer).catch(() => close(created));
      return Response.json({ attempt: created.id, sdp: answer.sdp });
    } catch {
      if (attempt) close(attempt);
      return fail(400, 'Could not negotiate the peer connection');
    } finally {
      request.init.signal?.removeEventListener('abort', onAbort);
      if (pending.get(device.id) === controller) pending.delete(device.id);
    }
  };

  return {
    async signal(request: RelayRequest, device: PeerDevice): Promise<Response> {
      if (request.path === PEER_PATH) {
        if (request.method === 'GET') return Response.json({ stun: getStun() ?? null });
        if (request.method === 'POST') return offer(request, device);
      }
      const id = request.path.slice(PEER_PATH.length + 1);
      const attempt = attempts.get(id);
      if (!attempt || attempt.device.id !== device.id) return fail(404, 'Peer attempt expired');
      if (request.method === 'DELETE') { if (!attempt.confirmed) close(attempt); return new Response(null, { status: 204 }); }
      if (request.method !== 'POST') return fail(405, 'Method not allowed');
      const body = await new Response(request.init.body).json().catch(() => null) as { candidates?: unknown } | null;
      if (!Array.isArray(body?.candidates)) return fail(400, 'Expected ICE candidates');
      try {
        for (const candidate of body.candidates as Array<PeerIceCandidate | null>) {
          await attempt.peer.addIceCandidate(candidate && { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null,
            sdpMLineIndex: candidate.sdpMLineIndex ?? null, usernameFragment: candidate.usernameFragment ?? null });
        }
      } catch { close(attempt); return fail(400, 'Invalid ICE candidate'); }
      return Response.json({ candidates: attempt.candidates.splice(0), complete: attempt.complete });
    },
    revoke: (id: string) => closeDevice(id, true),
    stop() {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
      for (const entry of attempts.values()) close(entry);
    },
  };
}
