export interface SseEvent {
  data: string;
  type: string;
  lastEventId: string;
}

interface SseStreamOptions {
  signal?: AbortSignal | undefined;
  lastEventId?: string | undefined;
  onLastEventId?(id: string): void;
  onRetry?(milliseconds: number): void;
  requireCompleteEvent?: boolean;
}

/** Read one SSE response. Callbacks interpret events and decide whether to reconnect. */
export async function parseSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  { signal, lastEventId = '', onLastEventId, onRetry, requireCompleteEvent }: SseStreamOptions = {},
): Promise<void> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  const lineBreak = /[\r\n]/g;
  let line = '';
  let skipLineFeed = false;
  let data: string[] = [];
  let type = '';
  let eventId = lastEventId;

  const acceptLine = (line: string) => {
    if (line === '') {
      if (eventId !== lastEventId) {
        lastEventId = eventId;
        onLastEventId?.(lastEventId);
      }
      if (data.length) onEvent({ data: data.join('\n'), type: type || 'message', lastEventId });
      data = [];
      type = '';
      return;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const valueStart = line[colon + 1] === ' ' ? colon + 2 : colon + 1;
    const value = colon < 0 ? '' : line.slice(valueStart);
    switch (field) {
      case 'data': data.push(value); break;
      case 'event': type = value; break;
      case 'id':
        if (!value.includes('\0')) eventId = value;
        break;
      case 'retry': {
        if (!/^\d+$/u.test(value)) break;
        const delay = Number(value);
        if (Number.isSafeInteger(delay)) onRetry?.(delay);
        break;
      }
    }
  };

  const acceptChunk = (chunk: string) => {
    if (!chunk.length) return;
    let start = skipLineFeed && chunk[0] === '\n' ? 1 : 0;
    skipLineFeed = false;
    lineBreak.lastIndex = start;
    for (let end = lineBreak.exec(chunk); end && !signal?.aborted; end = lineBreak.exec(chunk)) {
      acceptLine(line + chunk.slice(start, end.index));
      line = '';
      start = end.index + 1;
      if (end[0] === '\r') {
        if (chunk[start] === '\n') start++;
        else if (start === chunk.length) skipLineFeed = true;
      }
      lineBreak.lastIndex = start;
    }
    line += chunk.slice(start);
  };

  try {
    while (!signal?.aborted) {
      const chunk = await reader.read();
      if (signal?.aborted) return;
      acceptChunk(decoder.decode(chunk.value, { stream: !chunk.done }));
      if (chunk.done) {
        if (requireCompleteEvent && (line || data.length)) throw new Error('Event stream ended with an incomplete event');
        return;
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
