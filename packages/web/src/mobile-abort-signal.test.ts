import { expect, test, vi } from 'vitest';
import { installMobileAbortSignalAny } from './mobile-abort-signal';

test('mobile requests can combine cancellation signals on WebViews without AbortSignal.any', () => {
  const native = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
  try {
    installMobileAbortSignalAny();
    const session = new AbortController();
    const request = new AbortController();
    const removeSessionListener = vi.spyOn(session.signal, 'removeEventListener');
    const signal = AbortSignal.any([session.signal, request.signal]);
    const onAbort = vi.fn();
    signal.addEventListener('abort', onAbort);
    const reason = new DOMException('Request deadline', 'TimeoutError');
    request.abort(reason);

    expect(signal.reason).toBe(reason);
    expect(removeSessionListener).toHaveBeenCalledWith('abort', expect.any(Function));
    session.abort(new Error('Host switched'));
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(AbortSignal.any([request.signal, session.signal]).reason).toBe(reason);
  } finally {
    if (native) Object.defineProperty(AbortSignal, 'any', native);
    else Reflect.deleteProperty(AbortSignal, 'any');
  }
});
