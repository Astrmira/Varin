import { readRelayService, relayNodeUrl, sameRelayService, type RelayServiceBinding } from '@varin/application-client/relay-directory';

export type ConnectionScope = 'auto' | 'lan' | 'local' | 'public' | 'relay';

export interface RelayAccessRoute {
  service: RelayServiceBinding;
  url: string;
}

export interface ConnectionAccess {
  scope: ConnectionScope;
  relayService?: RelayServiceBinding;
  relayUrl?: string;
  peer?: boolean;
}

export function readConnectionAccess(value: unknown): ConnectionAccess | undefined {
  if (!value || typeof value !== 'object' || !('scope' in value)) return;
  const { scope, relayUrl, relayService, peer } = value as Partial<ConnectionAccess>;
  if (scope !== 'auto' && scope !== 'lan' && scope !== 'local' && scope !== 'public' && scope !== 'relay') return;
  if (scope !== 'auto' && scope !== 'relay') return { scope };
  const service = readRelayService(relayService);
  return { scope, ...(service ? { relayService: service } : typeof relayUrl === 'string' && relayUrl ? { relayUrl } : {}),
    ...(peer === true && scope === 'auto' && (service || relayUrl) ? { peer: true } : {}) };
}

export const relayAccessAllows = (access: ConnectionAccess | undefined, route: RelayAccessRoute): boolean =>
  access?.relayService ? sameRelayService(access.relayService, route.service)
    : !!relayNodeUrl(route.url) && relayNodeUrl(access?.relayUrl) === relayNodeUrl(route.url);
