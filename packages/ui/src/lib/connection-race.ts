export interface ConnectionProbe<T> {
  run(signal: AbortSignal): Promise<T | null>;
  release?(connection: T): void;
}

/** Direct probes get a head start. A completed fallback can take over as soon
 * as it is usable, without waiting for the remaining direct timeouts. */
export function raceConnectionProbes<T>(
  direct: ConnectionProbe<T>[],
  fallback: ConnectionProbe<T>[],
  signal?: AbortSignal,
): Promise<T | null> {
  return new Promise(resolve => {
    if (signal?.aborted || direct.length + fallback.length === 0) return resolve(null);
    const controller = new AbortController();
    let directPending = direct.length;
    let pending = directPending + fallback.length;
    let fallbackStarted = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: T | null) => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      resolve(result);
    };
    const cancel = () => finish(null);
    const start = (probe: ConnectionProbe<T>, isDirect: boolean) => {
      void Promise.resolve().then(() => settled ? null : probe.run(controller.signal)).catch(() => null).then(result => {
        if (settled) {
          if (result !== null) probe.release?.(result);
          return;
        }
        if (result !== null) return finish(result);
        pending -= 1;
        if (!pending) return finish(null);
        if (isDirect && --directPending === 0) startFallback();
      });
    };
    const startFallback = () => {
      if (fallbackStarted || settled) return;
      fallbackStarted = true;
      clearTimeout(timer);
      fallback.forEach(probe => start(probe, false));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    direct.forEach(probe => start(probe, true));
    if (direct.length) timer = setTimeout(startFallback, 1500);
    else startFallback();
  });
}
