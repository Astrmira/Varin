/** Read newline-delimited JSON with backpressure from the consumer. */
export async function* readJsonLines<T>(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<T> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  let pending = '';
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      pending += decoder.decode(value, { stream: !done });
      let begin = 0;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n', begin)) {
        const line = pending.slice(begin, end);
        if (line) yield JSON.parse(line) as T;
        begin = end + 1;
      }
      pending = pending.slice(begin);
      if (done) {
        if (pending) throw new Error('JSON stream ended with an incomplete result');
        return;
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
