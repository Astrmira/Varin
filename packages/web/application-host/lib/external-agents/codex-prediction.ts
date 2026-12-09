import type { NativeNextStep } from './adapter.js';
import { HarnessProtocolError, record, text, type HarnessTransport } from './transport.js';

// The experimental request acknowledges separately from the prediction notification.
const PREDICTION_WINDOW_MS = 10_000;

export async function requestCodexPrediction(peer: HarnessTransport, threadId: string, sourceTurnId: string,
  cancelled: AbortSignal): Promise<NativeNextStep> {
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(PREDICTION_WINDOW_MS)]);
  signal.throwIfAborted();
  let resolve!: (value: NativeNextStep) => void;
  const notification = new Promise<NativeNextStep>(done => { resolve = done; });
  const empty = () => resolve({ kind: 'native' });
  const offMessage = peer.onMessage(frame => {
    if (frame.method !== 'thread/prediction/updated') return;
    const params = record(frame.params);
    if (params.threadId !== threadId || params.sourceTurnId !== sourceTurnId) return;
    const result = record(params.result);
    const value = result.type === 'completed' ? text(result.text).trim() : '';
    resolve(value ? { kind: 'native', text: value } : { kind: 'native' });
  });
  const offExit = peer.onExit(empty);
  signal.addEventListener('abort', empty, { once: true });
  try {
    await peer.request('thread/prediction/request', { threadId, sourceTurnId }, { signal });
    return await notification;
  } catch (error) {
    return error instanceof HarnessProtocolError && error.code === -32601 ? { kind: 'unsupported' } : { kind: 'native' };
  } finally {
    offMessage();
    offExit();
    signal.removeEventListener('abort', empty);
  }
}
