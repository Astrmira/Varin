import React, { type JSX, type ReactNode } from 'react';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { getActiveHostSession, subscribeRuntimeEndpointChanged, type RuntimeAPIs } from '@varin/application-client';
import { bindDocumentRegistry } from '@/lib/documents/session';
import { bindLanguageServices } from '@/lib/language-services/session';
import { bindRunDebugServices } from '@/lib/run-debug/session';

export function RuntimeAPIProvider({ apis, children }: { apis: RuntimeAPIs; children: ReactNode }): JSX.Element {
  React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getActiveHostSession, getActiveHostSession);
  const documents = apis.documents;
  const bound = React.useMemo(() => ({ ...apis, documents }), [apis, documents]);
  bindDocumentRegistry(documents);
  bindLanguageServices(apis.language);
  bindRunDebugServices({ tasks: apis.tasks, debug: apis.debug, tests: apis.tests });
  return (
    <RuntimeAPIContext.Provider value={bound}>
      {children}
    </RuntimeAPIContext.Provider>
  );
}
