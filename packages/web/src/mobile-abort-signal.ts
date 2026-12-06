export function installMobileAbortSignalAny(): void {
  if (typeof AbortSignal.any === 'function') return;

  const controllers = new WeakMap<AbortSignal, AbortController>();
  const subscriptions = new FinalizationRegistry<() => void>(remove => remove());

  function subscribe(sources: AbortSignal[], target: WeakRef<AbortSignal>): () => void {
    function remove() {
      for (const source of sources) source.removeEventListener('abort', abort);
      subscriptions.unregister(target);
    }

    function abort(event: Event) {
      const source = event.currentTarget as AbortSignal;
      if (!source.aborted) return;
      const signal = target.deref();
      remove();
      if (signal) controllers.get(signal)?.abort(source.reason);
    }

    for (const source of sources) source.addEventListener('abort', abort);
    return remove;
  }

  Object.defineProperty(AbortSignal, 'any', {
    configurable: true,
    writable: true,
    value(signals: AbortSignal[]): AbortSignal {
      const sources = [...new Set(signals)];
      const controller = new AbortController();
      const alreadyAborted = sources.find(source => source.aborted);
      if (alreadyAborted) controller.abort(alreadyAborted.reason);
      else if (sources.length) {
        const signal = controller.signal;
        // A Host session can outlive thousands of requests. Let completed
        // requests release their abort listeners even when the session stays open.
        controllers.set(signal, controller);
        const target = new WeakRef(signal);
        subscriptions.register(signal, subscribe(sources, target), target);
      }
      return controller.signal;
    },
  });
}
