import React from 'react';

export type MobileHostLinkState = 'connected' | 'reconnecting' | 'offline' | 'needs-login' | 'relay-capacity' | 'relay-paused' | 'host-offline';

export const MobileHostConnectionContext = React.createContext<{
  state: MobileHostLinkState;
  latency?: number | undefined;
  name: string;
  relayName?: string | null | undefined;
  route: 'lan' | 'public' | 'relay' | 'direct' | 'peer' | 'official';
  retry(): void;
  login(): void;
  manage(): void;
  measure(): void;
} | null>(null);
