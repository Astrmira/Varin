import { PEER_CHANNEL_LABEL, PEER_NEGOTIATION_MS, PEER_PATH, receivePeerMessages, sendPeerMessage } from '@varin/application-client/peer-link';
import { createRelayTunnelClient, RelayWireClosedError, type RelayTunnelClient, type TunnelWireSocket } from './tunnel-client';
import type { RelayRuntimeDescriptor } from './runtime-tunnel';

function peerWire(peer: RTCPeerConnection, channel: RTCDataChannel): TunnelWireSocket {
  channel.binaryType = 'arraybuffer';
  const wire: TunnelWireSocket = {
    get readyState() { return channel.readyState === 'open' ? 1 : channel.readyState === 'connecting' ? 0 : 3; },
    get bufferedAmount() { return channel.bufferedAmount; },
    send(data) {
      if (typeof data === 'string') channel.send(data);
      else sendPeerMessage(data instanceof ArrayBuffer ? new Uint8Array(data) : data, piece => channel.send(piece), peer.sctp?.maxMessageSize);
    },
    close() { peer.close(); },
    onopen: null, onclose: null, onmessage: null, onerror: null,
  };
  const receive = receivePeerMessages(bytes => wire.onmessage?.({ data: bytes }));
  channel.onopen = () => wire.onopen?.();
  channel.onmessage = ({ data }) => {
    try { if (typeof data === 'string') wire.onmessage?.({ data }); else receive(new Uint8Array(data as ArrayBuffer)); }
    catch { peer.close(); wire.onclose?.({ code: 1002, reason: 'Invalid peer message' }); }
  };
  channel.onclose = () => wire.onclose?.({ code: 1001, reason: 'Peer channel closed' });
  channel.onerror = () => wire.onerror?.();
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'failed' || peer.connectionState === 'closed') wire.onclose?.({ code: 1001, reason: 'Peer connection lost' });
  };
  return wire;
}

async function peerRoute(peer: RTCPeerConnection): Promise<'peer' | 'direct'> {
  const stats = await peer.getStats().catch(() => null);
  if (!stats) return 'direct';
  let selected: RTCStats | undefined;
  let nominated: RTCStats | undefined;
  stats.forEach(entry => {
    if (entry.type === 'transport' && entry.selectedCandidatePairId) selected = stats.get(entry.selectedCandidatePairId);
    if (entry.type === 'candidate-pair' && entry.nominated && entry.state === 'succeeded') nominated = entry;
  });
  const pair = (selected ?? nominated) as (RTCStats & { localCandidateId: string; remoteCandidateId: string }) | undefined;
  if (!pair) return 'direct';
  const candidateTypes = [stats.get(pair.localCandidateId)?.candidateType, stats.get(pair.remoteCandidateId)?.candidateType];
  return candidateTypes.some(type => type === 'srflx' || type === 'prflx') ? 'peer' : 'direct';
}

type PeerAttempt = { kind: 'connected'; tunnel: RelayTunnelClient; route: 'peer' | 'direct' }
  | { kind: 'retry' } | { kind: 'unavailable' };

export async function tryPeerTunnel(relay: RelayTunnelClient, descriptor: RelayRuntimeDescriptor, token: string, signal: AbortSignal): Promise<PeerAttempt> {
  if (typeof RTCPeerConnection === 'undefined' || !token) return { kind: 'unavailable' };
  const end = new AbortController();
  const timeout = setTimeout(() => end.abort(), PEER_NEGOTIATION_MS);
  const attemptSignal = AbortSignal.any([signal, end.signal]);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  let signaling = relay;
  const exchange = async (path: string, body?: object) => {
    const response = await signaling.fetch(path, { headers, signal: attemptSignal,
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    if (path === PEER_PATH && !body && [401, 403, 404].includes(response.status)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) throw new Error(`Peer negotiation unavailable (${response.status})`);
    return response.json();
  };
  let peer: RTCPeerConnection | undefined;
  let tunnel: RelayTunnelClient | undefined;
  let path: string | undefined;
  let connected = false;
  try {
    let capability: { stun?: string } | null;
    try { capability = await exchange(PEER_PATH); }
    catch (error) {
      if (attemptSignal.aborted || !(error instanceof RelayWireClosedError && error.code === 1013)) throw error;
      const url = new URL(descriptor.relayUrl);
      url.searchParams.set('purpose', 'peer');
      signaling = createRelayTunnelClient({ ...descriptor, relayUrl: url.toString() });
      capability = await exchange(PEER_PATH);
    }
    if (!capability?.stun) return { kind: 'unavailable' };
    peer = new RTCPeerConnection({ iceServers: [{ urls: capability.stun }] });
    const dc = peer.createDataChannel(PEER_CHANNEL_LABEL, { ordered: true });
    const wire = peerWire(peer, dc);
    const local: Array<RTCIceCandidateInit | null> = [];
    let localComplete = false;
    let notifyLocal: (() => void) | undefined;
    peer.onicecandidate = ({ candidate }) => {
      local.push(candidate?.toJSON() ?? null);
      if (!candidate) localComplete = true;
      notifyLocal?.();
    };
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const answer = await exchange(PEER_PATH, { sdp: offer.sdp }) as { sdp: string; attempt: string };
    if (!/^[\w-]+$/.test(answer.attempt)) throw new Error('Invalid peer attempt');
    path = `${PEER_PATH}/${answer.attempt}`;
    await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });

    // The relay keeps carrying requests while the two sides gather and exchange ICE candidates.
    const gather = async (connection: RTCPeerConnection) => {
      let remoteComplete = false;
      while (!attemptSignal.aborted) {
        if (remoteComplete && !local.length) await new Promise<void>(resolve => {
          const finish = () => {
            attemptSignal.removeEventListener('abort', finish);
            notifyLocal = undefined;
            resolve();
          };
          if (attemptSignal.aborted) resolve();
          else {
            notifyLocal = finish;
            attemptSignal.addEventListener('abort', finish, { once: true });
          }
        });
        if (attemptSignal.aborted) return;
        const result = await exchange(path!, { candidates: local.splice(0), wait: !remoteComplete }) as { candidates: RTCIceCandidateInit[]; complete: boolean };
        for (const candidate of result.candidates) await connection.addIceCandidate(candidate);
        if (result.complete && !remoteComplete) { await connection.addIceCandidate(); remoteComplete = true; }
        if (remoteComplete && localComplete && local.length === 0) return;
      }
    };
    const gathering = gather(peer);
    void gathering.catch(() => end.abort());
    let claimed = false;
    const provingTunnel = createRelayTunnelClient({ ...descriptor, createWireSocket: () => {
      if (claimed) throw new Error('Peer channel cannot be dialed again');
      claimed = true;
      return wire;
    } });
    tunnel = provingTunnel;
    const confirmation = await tunnel.fetch(`${path}/confirm`, { method: 'POST', headers, signal: attemptSignal });
    if (!confirmation.ok) return { kind: 'retry' };
    const proof = await confirmation.json() as { serverId?: string; attempt?: string };
    if (proof.serverId !== descriptor.serverId || proof.attempt !== answer.attempt || attemptSignal.aborted) return { kind: 'retry' };
    connected = true;
    return { kind: 'connected', tunnel, route: await peerRoute(peer) };
  } catch { return { kind: 'retry' }; }
  finally {
    clearTimeout(timeout);
    end.abort();
    if (!connected) {
      tunnel?.close();
      peer?.close();
      if (path && !signal.aborted && signaling === relay) void relay.fetch(path, { method: 'DELETE', headers, signal: AbortSignal.timeout(3000) }).then(response => response.body?.cancel(), () => {});
    }
    if (signaling !== relay) signaling.close();
  }
}
