import { getRuntimeApiBaseUrl, getRuntimeKey, type ThreadIdentity } from '@varin/application-client';
import type { DeepLinkIntent } from './deepLinks';

type ThreadIntent = Extract<DeepLinkIntent, { type: 'thread' | 'external' }>;
interface ThreadDeepLinkRuntime {
  currentHostKey(): string;
  currentRuntimeKey(): string;
  endpointGeneration(): number;
  isCurrent(): boolean;
  connectHost(hostKey: string): Promise<boolean>;
  loadCatalog(): Promise<unknown>;
  openThread(target: { threadId: string; branchId: string; directory: string | null }): Promise<ThreadIdentity>;
  openExternal?(id: string): Promise<void>;
  openInstances(): void;
}

export function threadDeepLinkHostKey(hostKey: string): string {
  if (!hostKey.startsWith('["owner",')) return hostKey;
  return JSON.stringify([getRuntimeApiBaseUrl(), getRuntimeKey(), hostKey]);
}

export function parseThreadDeepLinkHostKey(key: string): { runtimeKey: string; ownerKey?: string } | null {
  try {
    const value: unknown = JSON.parse(key);
    if (!Array.isArray(value) || ![2, 3].includes(value.length) || !value.every(part => typeof part === 'string')) return null;
    const [, runtimeKey, ownerKey] = value as string[];
    return runtimeKey ? { runtimeKey, ownerKey } : null;
  } catch {
    return null;
  }
}

/** A notification may switch transports, but never resolve its IDs against another Host. */
export async function followThreadDeepLink(intent: ThreadIntent, runtime: ThreadDeepLinkRuntime): Promise<void> {
  const host = parseThreadDeepLinkHostKey(intent.hostKey);
  if (!host) return;
  if (intent.hostKey !== runtime.currentHostKey() && !await runtime.connectHost(intent.hostKey)) {
    if (runtime.isCurrent()) runtime.openInstances();
    return;
  }
  if (!runtime.isCurrent()) return;
  const generation = runtime.endpointGeneration();
  if (host.runtimeKey !== runtime.currentRuntimeKey()) return;
  await runtime.loadCatalog();
  if (!runtime.isCurrent() || generation !== runtime.endpointGeneration() || host.runtimeKey !== runtime.currentRuntimeKey()) return;
  if (host.ownerKey && host.ownerKey !== runtime.currentHostKey()) return;
  if (intent.type === 'external') await runtime.openExternal?.(intent.id);
  else await runtime.openThread({ threadId: intent.threadId, branchId: intent.branchId, directory: intent.directory ?? null });
}
