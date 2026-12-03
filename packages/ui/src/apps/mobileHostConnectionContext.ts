import React from 'react';

export type MobileHostLinkState = 'connected' | 'reconnecting' | 'offline' | 'needs-login';

export const MobileHostConnectionContext = React.createContext<{
  state: MobileHostLinkState;
  latency?: number | undefined;
  name: string;
  route: 'lan' | 'public' | 'relay' | 'direct' | 'peer' | 'official';
  retry(): void;
  login(): void;
  manage(): void;
  measure(): void;
} | null>(null);
