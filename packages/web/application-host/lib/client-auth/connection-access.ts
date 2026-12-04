export type ConnectionScope = 'auto' | 'lan' | 'local' | 'public' | 'relay';

export interface ConnectionAccess { scope: ConnectionScope }

export function readConnectionAccess(value: unknown, legacyRelay = false): ConnectionAccess | undefined {
  if (!value || typeof value !== 'object' || !('scope' in value)) return legacyRelay ? { scope: 'relay' } : undefined;
  const { scope } = value;
  if (scope === 'auto' || scope === 'lan' || scope === 'local' || scope === 'public' || scope === 'relay') return { scope };
}

export function allowsRelay(access: ConnectionAccess | undefined) {
  return access?.scope === 'auto' || access?.scope === 'relay';
}
