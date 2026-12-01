import React from 'react';
import { peekDocumentRegistry } from './session';
import type { DocumentRegistry } from './registry';
import { toDocumentMeta, type DocumentIdentity, type DocumentMeta, type DocumentRecord } from './types';

const EMPTY_DIRTY_IDS: ReadonlySet<string> = new Set();

export const useDocumentRecord = (identity: DocumentIdentity | undefined, registry?: DocumentRegistry): DocumentRecord | undefined => {
  const owner = registry ?? peekDocumentRegistry();
  return React.useSyncExternalStore(
    (onStoreChange) => identity && owner ? owner.subscribe(identity, onStoreChange) : () => undefined,
    () => identity ? owner?.get(identity) : undefined,
    () => undefined,
  );
};

export const useDocumentMeta = (identity: DocumentIdentity | undefined, registry?: DocumentRegistry): DocumentMeta | undefined => {
  const record = useDocumentRecord(identity, registry);
  return record ? toDocumentMeta(record) : undefined;
};

export const useDirtyResourceIds = (workspaceId: string | undefined, registry?: DocumentRegistry): ReadonlySet<string> => {
  const owner = registry ?? peekDocumentRegistry();
  return React.useSyncExternalStore(
    (onStoreChange) => workspaceId && owner ? owner.subscribeDirty(workspaceId, onStoreChange) : () => undefined,
    () => (workspaceId ? owner?.dirtyResourceIds(workspaceId) : undefined) ?? EMPTY_DIRTY_IDS,
    () => EMPTY_DIRTY_IDS,
  );
};
