export type ConnectionScope = 'auto' | 'lan' | 'local' | 'public' | 'relay';

export interface ConnectionAccess {
  scope: ConnectionScope;
  relayUrl?: string;
  peer?: boolean;
}

export function readConnectionAccess(value: unknown): ConnectionAccess | undefined {
  if (!value || typeof value !== 'object' || !('scope' in value)) return;
  const { scope, relayUrl, peer } = value as Partial<ConnectionAccess>;
  if (scope !== 'auto' && scope !== 'lan' && scope !== 'local' && scope !== 'public' && scope !== 'relay') return;
  return { scope, ...(typeof relayUrl === 'string' && relayUrl ? { relayUrl } : {}), ...(peer === true && scope === 'auto' ? { peer: true } : {}) };
}
