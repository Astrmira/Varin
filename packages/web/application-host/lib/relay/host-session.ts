import { RelayCloseCode, createHostHandshake, type RelayFrameChannel } from './e2ee.js';
import type { RelayIdentity } from './identity.js';
import { createOutboundFrameBatcher, decodeFrameBatch } from './tunnel-codec.js';
import { createTunnelHost, type RelayRequest } from './tunnel-host.js';

export function createRelayHostSession({ connectionId, identity, getLocalPort, batch, batchWindowMs, wire, handleRequest, canOpenSocket }: {
  connectionId: string;
  identity: RelayIdentity;
  getLocalPort: () => number;
  batch: boolean;
  batchWindowMs: number;
  wire: { send: (data: string | Uint8Array) => void | Promise<void>; buffered: () => number; fail: (code: number, reason: string) => void };
  handleRequest?: ((request: RelayRequest) => Promise<Response | undefined>) | undefined;
  canOpenSocket?: (() => boolean) | undefined;
}) {
  const handshake = createHostHandshake(identity.hostEncPrivateKey, { batch });
  let channel: RelayFrameChannel | null = null;
  let batcher: ReturnType<typeof createOutboundFrameBatcher> | null = null;
  let tunnel: ReturnType<typeof createTunnelHost> | null = null;
  let closed = false;
  let processing = Promise.resolve();
  let sending = Promise.resolve();

  const sendFrame = (data: Uint8Array) => {
    sending = sending.then(async () => {
      if (closed || !channel) return;
      const encrypted = await channel.encryptor.encrypt(data);
      if (!closed) await wire.send(encrypted);
    }).catch(() => wire.fail(RelayCloseCode.ChannelFailure, 'Encrypted send failed'));
  };
  const receive = (data: string | Uint8Array) => {
    processing = processing.then(async () => {
      if (closed) return;
      if (typeof data === 'string') {
        const action = await handshake.handleText(data);
        if (closed) return;
        if (action.type === 'fail') wire.fail(action.closeCode, action.reason ?? 'Handshake failed');
        if (action.type === 'send-text') await wire.send(action.text);
        if (action.type === 'established') {
          channel = action.channel;
          batcher = action.batch ? createOutboundFrameBatcher({ windowMs: batchWindowMs, sendBatch: sendFrame }) : null;
          tunnel = createTunnelHost({
            connectionId, getLocalPort, handleRequest, canOpenSocket, getBufferedAmount: wire.buffered,
            sendFrame(frame) {
              if (closed) return;
              if (batcher) batcher.enqueue(frame);
              else sendFrame(frame);
              return sending;
            },
          });
          if (action.replyText) await wire.send(action.replyText);
        }
        return;
      }
      if (!channel || !tunnel) throw new Error('Frame before handshake');
      const plaintext = await channel.decryptor.decrypt(data);
      if (closed) return;
      for (const frame of batcher ? decodeFrameBatch(plaintext) : [plaintext]) await tunnel.handleFrame(frame);
    }).catch(() => wire.fail(RelayCloseCode.ChannelFailure, 'Invalid encrypted tunnel message'));
  };
  return { receive, close() { closed = true; batcher?.dispose(); tunnel?.close(); } };
}
