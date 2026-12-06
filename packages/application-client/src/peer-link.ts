export const PEER_PATH = '/api/client-auth/connection/peer';
export const PEER_CHANNEL_LABEL = 'varin-tunnel-v1';
export const PEER_NEGOTIATION_MS = 20_000;
const MAX_CIPHERTEXT = 64 * 1024 + 29;
const FRAGMENT_BYTES = 16 * 1024;

export function sendPeerMessage(data: Uint8Array, send: (fragment: Uint8Array<ArrayBuffer>) => void, maxMessageSize = FRAGMENT_BYTES): void {
  const payloadSize = Math.min(FRAGMENT_BYTES, maxMessageSize || FRAGMENT_BYTES) - 1;
  if (payloadSize < 1 || data.length === 0 || data.length > MAX_CIPHERTEXT) throw new Error('Invalid peer message size');
  for (let offset = 0; offset < data.length; offset += payloadSize) {
    const end = Math.min(offset + payloadSize, data.length);
    const fragment = new Uint8Array(end - offset + 1);
    fragment[0] = Number(end === data.length);
    fragment.set(data.subarray(offset, end), 1);
    send(fragment);
  }
}

export function receivePeerMessages(onMessage: (message: Uint8Array<ArrayBuffer>) => void) {
  let pending: Uint8Array<ArrayBufferLike>[] = [];
  let size = 0;
  return (fragment: Uint8Array) => {
    if (fragment.length < 2 || fragment.length > FRAGMENT_BYTES || fragment[0]! > 1
      || size + fragment.length - 1 > MAX_CIPHERTEXT) throw new Error('Invalid peer fragment');
    const payload = fragment.subarray(1);
    pending.push(payload);
    size += payload.length;
    if (fragment[0] === 0) return;
    const message = new Uint8Array(size);
    let offset = 0;
    for (const part of pending) { message.set(part, offset); offset += part.length; }
    pending = [];
    size = 0;
    onMessage(message);
  };
}

export interface PeerIceCandidate { candidate: string; sdpMid?: string | null | undefined; sdpMLineIndex?: number | null | undefined; usernameFragment?: string | null | undefined }
