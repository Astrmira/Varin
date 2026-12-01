/** Typed private codec channel. Original callbacks, including cancelled ones, own their drain. */
import type { ModelProtocolCall, ModelProtocolResult } from '@varin/extension-contract';
import { ReverseCallChannel, reverseCallRecord as object, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';
export interface ModelProtocolOwner {
  protocol(bindingId: string, call: ModelProtocolCall, signal: AbortSignal): Promise<ModelProtocolResult>;
  release(bindingId: string): void;
  disconnected?(): Promise<void>;
}
type ModelProtocolReply = { ok: true; value: ModelProtocolResult } | { ok: false; code: string };
export type PrivateModelProtocolResponse = ReverseCallResponse<'model-protocol', ModelProtocolReply>;
function validCall(value: unknown): value is ModelProtocolCall {
  if (!object(value)) return false;
  if (value.kind === 'serialize') return object(value.configuration) && object(value.request) && text(value.request.request_id)
    && text(value.request.run_id) && object(value.request.binding) && Array.isArray(value.request.history)
    && Object.keys(value).every(key => ['kind', 'configuration', 'request'].includes(key));
  return value.kind === 'parse' && text(value.request_id) && text(value.run_id) && text(value.connection_identity)
    && (value.frame === null || typeof value.frame === 'string') && Object.hasOwn(value, 'state')
    && Object.keys(value).every(key => ['kind', 'request_id', 'run_id', 'connection_identity', 'frame', 'state'].includes(key));
}
type ModelProtocolQuery = { bindingId: string; call: ModelProtocolCall };
const validQuery = (value: unknown): value is ModelProtocolQuery =>
  object(value) && text(value.bindingId) && validCall(value.call);

export class ModelProtocolBridge {
  #owner?: ModelProtocolOwner;
  #disconnect: Promise<void> = Promise.resolve();
  readonly #channel: ReverseCallChannel<'model-protocol', ModelProtocolQuery, ModelProtocolReply>;
  constructor(epoch: () => string | null, send: (frame: PrivateModelProtocolResponse) => Promise<void>, failed: () => void) {
    this.#channel = new ReverseCallChannel('model-protocol', epoch, send, failed, validQuery, ['release']);
  }
  setOwner(owner: ModelProtocolOwner): void {
    if (this.#owner && this.#owner !== owner) throw new Error('Model protocol owner already connected');
    this.#owner = owner;
  }
  close(): void {
    void this.#channel.close();
    this.#disconnect = this.#disconnect.then(async () => { await this.drain(); await this.#owner?.disconnected?.(); }).catch(() => {});
  }
  get frameKinds(): readonly string[] { return this.#channel.frameKinds; }
  disconnected(): Promise<void> { return this.#disconnect; }
  drain(): Promise<void> { return this.#channel.drain(); }
  consume(value: unknown): boolean {
    if (this.#channel.consumeNotice(value, 'release', frame => {
      if (text(frame.bindingId)) this.#owner?.release(frame.bindingId);
    })) return true;
    return this.#channel.consume(value, async ({ query, signal, reply }) => {
      const owner = this.#owner;
      if (!owner || !query) {
        await reply({ ok: false, code: 'model_protocol_unavailable' });
        return;
      }
      let result: ModelProtocolReply;
      try { result = { ok: true, value: await owner.protocol(query.bindingId, query.call, signal) }; }
      catch { result = { ok: false, code: signal.aborted ? 'model_protocol_cancelled' : 'model_protocol_failed' }; }
      await reply(result);
    });
  }
}
