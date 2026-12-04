import React from 'react';
import type { MobileConnectionAttemptFailure } from './mobileConnections';

export type MobileHostLinkState = 'connected' | 'reconnecting' | 'offline' | 'needs-login' | 'relay-capacity' | 'relay-paused' | 'host-offline';

export const MobileHostConnectionContext = React.createContext<{
  state: MobileHostLinkState;
  latency?: number | undefined;
  offlineAttempt?: MobileConnectionAttemptFailure | undefined;
  name: string;
  relayName?: string | null | undefined;
  route: 'lan' | 'public' | 'relay' | 'direct' | 'peer' | 'official';
  retry(): void;
  login(): void;
  manage(): void;
  measure(): void;
} | null>(null);
