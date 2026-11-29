import React from 'react';
import type { ThreadIdentity } from '@varin/application-client';
import type { WorkspaceCombinedRecoveryOperation } from '@varin/extension-contract';
import { useSelectedThreadSnapshot } from '@/hooks/useSelectedThreadSnapshot';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { combinedRecoveryStatus } from '../recovery/combinedRecoveryResult';

export function ThreadRecoveryHistory({ operations, selectedId, children }: {
  operations: readonly WorkspaceCombinedRecoveryOperation[];
  selectedId?: string;
  children?: (operation: WorkspaceCombinedRecoveryOperation) => React.ReactNode;
}) {
  const { t } = useI18n();
  const reveal = React.useCallback((row: HTMLDivElement | null) => {
    row?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return <details open className="typography-meta">
    <summary>{t('chat.recovery.saved')}</summary>
    {operations.map(operation => {
      const selected = operation.id === selectedId;
      return <div key={operation.id} ref={selected ? reveal : undefined} aria-current={selected ? 'location' : undefined}
        className={cn('my-2 space-y-1 rounded border p-2', selected && 'border-primary')}>
        <p>{t(operation.undoOf ? 'chat.recovery.undo' : 'chat.recovery.title')} · {operation.updatedAt}</p>
        <p>{combinedRecoveryStatus(operation)}</p>
        {operation.state === 'planned' && <p>{t('chat.recovery.unapplied')}</p>}
        {children?.(operation)}
      </div>;
    })}
  </details>;
}

/** A shared link opens the publishing branch's history without mounting its mutation controls. */
export function LinkedThreadRecovery({ identity, operationId }: { identity: ThreadIdentity; operationId: string }) {
  const { t } = useI18n();
  const { snapshot, error } = useSelectedThreadSnapshot(true, identity, { contextInspection: false });
  const unavailable = error || snapshot?.recovery?.unavailable;
  if (unavailable) return <p role="alert">{unavailable}</p>;
  if (!snapshot) return <p role="status">{t('common.loading')}</p>;
  const operations = snapshot.recovery?.operations;
  if (!operations?.some(operation => operation.id === operationId)) return <p role="status">{snapshot.recovery?.combinedUnavailable || t('ui.native.recoveryUnavailable')}</p>;
  return <ThreadRecoveryHistory operations={operations} selectedId={operationId} />;
}
