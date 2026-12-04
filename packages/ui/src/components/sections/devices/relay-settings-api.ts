import { runtimeFetch } from '@varin/application-client';

export async function relaySettingsRequest<T>(path: string, body?: object, method = body ? 'POST' : 'GET', signal?: AbortSignal) {
  const response = await runtimeFetch('/api/varin/relay/' + path, { method, ...(signal && { signal }),
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || response.statusText);
  return result as T;
}
