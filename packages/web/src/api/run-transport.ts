import { RunServicesError, parseRunServicesFailureReason } from '@varin/application-client';
import { parseSseStream, runtimeFetch } from '@varin/application-client';
import {
  getRuntimeEndpointGeneration,
  subscribeRuntimeEndpointWillChange,
} from '@varin/application-client';
import type { Subscription } from '@varin/application-client';

const assertRunGeneration = (generation: number): void => {
  if (generation !== getRuntimeEndpointGeneration()) {
    throw new RunServicesError('Application host endpoint changed', { reason: 'stale-completion' });
  }
};

export const postRunJson = async (path: string, body: unknown): Promise<unknown> => {
  const generation = getRuntimeEndpointGeneration();
  const response = await runtimeFetch(path, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assertRunGeneration(generation);
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: response.statusText })) as {
      error?: string;
      reason?: unknown;
    };
    throw new RunServicesError(error.error || 'Run request failed', {
      reason: parseRunServicesFailureReason(error.reason),
      status: response.status,
    });
  }
  return response.json();
};

const readSseEvents = async <T>(
  response: Response,
  listener: (event: T) => void,
  signal: AbortSignal,
): Promise<void> => {
  if (!response.body) throw new RunServicesError('Run event stream is unavailable', { reason: 'failed' });
  await parseSseStream(response.body, ({ data }) => {
    if (!data) return;
    const event = JSON.parse(data) as T;
    if (event && typeof event === 'object' && 'content' in event) return;
    listener(event);
  }, { signal });
};

export const subscribeRunSse = <T>(
  path: string,
  workspaceId: string,
  listener: (event: T) => void,
  options?: { signal?: AbortSignal },
): Subscription => {
  const generation = getRuntimeEndpointGeneration();
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options?.signal?.aborted) abort();
  else options?.signal?.addEventListener('abort', abort, { once: true });
  const unsubscribe = subscribeRuntimeEndpointWillChange(abort);
  void (async () => {
    try {
      assertRunGeneration(generation);
      const response = await runtimeFetch(path, {
        headers: { Accept: 'text/event-stream' },
        query: { workspaceId },
        signal: controller.signal,
      });
      try {
        assertRunGeneration(generation);
        if (!response.ok) {
          throw new RunServicesError('Run event stream failed', {
            reason: 'failed',
            status: response.status,
          });
        }
        await readSseEvents(response, listener, controller.signal);
      } finally {
        await response.body?.cancel().catch(() => undefined);
      }
    } catch {
      if (controller.signal.aborted) return;
    } finally {
      controller.abort();
      unsubscribe();
      options?.signal?.removeEventListener('abort', abort);
    }
  })();
  return {
    close() {
      unsubscribe();
      controller.abort();
    },
  };
};
