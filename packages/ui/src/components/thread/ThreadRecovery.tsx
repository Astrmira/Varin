import React from 'react';
import { useI18n } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { RecoveryDialog } from '../recovery/RecoveryDialog';
import { isCombinedRecoverySettled } from '../recovery/combinedRecoveryResult';
import type { useThreadRecovery } from './useThreadRecovery';
import { ThreadRecoveryHistory } from './ThreadRecoveryHistory';

type Props = { recovery: ReturnType<typeof useThreadRecovery>; disabled: boolean };

function hasRecoveryFeedback(recovery: Props['recovery']) {
  return Boolean(recovery.busy || recovery.notice || recovery.error || recovery.canRetry || recovery.dialogOpen);
}

function RecoveryUndo({ recovery, disabled }: Props) {
  const { t } = useI18n();
  return <Button type="button" variant="outline" size="sm" disabled={disabled || recovery.busy}
    onClick={() => void recovery.undo()}>{t(recovery.undoIncludesFiles ? 'chat.recovery.undoCombined' : 'chat.recovery.undo')}</Button>;
}

export function ThreadRecoveryFeedback({ recovery, disabled }: Props) {
  const { t } = useI18n();
  if (!hasRecoveryFeedback(recovery) || recovery.dialogOpen) return null;
  return <div className="chat-input-column flex flex-wrap items-center gap-x-3 gap-y-1 typography-meta text-muted-foreground">
    {recovery.error ? <span role="alert" className="min-w-0 flex-1 break-words text-destructive">{recovery.error}</span>
      : <span role="status" className="min-w-0 flex-1 break-words">{recovery.busy ? t('chat.recoveryDialog.applying') : recovery.notice ?? t('chat.recovery.attention')}</span>}
    {recovery.canChooseAfterFileFailure && <Button type="button" variant="outline" size="sm" disabled={disabled || recovery.busy}
      onClick={() => void recovery.chooseConversationOnly()}>{t('chat.recovery.conversationOnly')}</Button>}
    {recovery.canRetry && <Button type="button" variant="outline" size="sm" disabled={disabled}
      onClick={() => void recovery.retry()}>{t(recovery.combined ? 'chat.recovery.check' : 'chat.recovery.retry')}</Button>}
    {recovery.combined && <Button type="button" variant="ghost" size="sm" disabled={disabled || recovery.busy}
      onClick={() => void recovery.cancelCombined()}>{t('chat.recovery.cancel')}</Button>}
    {recovery.canUndo && <RecoveryUndo recovery={recovery} disabled={disabled} />}
  </div>;
}

export function ThreadRecovery({ recovery, disabled }: Props) {
  const { t } = useI18n();
  const canUndo = recovery.canUndo && !hasRecoveryFeedback(recovery);
  if (!(recovery.unavailable || recovery.combinedUnavailable || canUndo || recovery.savedOperations.length))
    return <p className="typography-meta text-muted-foreground">{t('chat.recovery.empty')}</p>;
  return <section aria-label={t('chat.recovery.title')} className="space-y-3 typography-meta">
    {recovery.combinedUnavailable && <p role="status">{recovery.combinedUnavailable}</p>}
    {recovery.unavailable && <p role="alert" className="text-destructive">{recovery.unavailable} {t('chat.recovery.unavailable')}</p>}
    {canUndo && <RecoveryUndo recovery={recovery} disabled={disabled} />}
    {recovery.savedOperations.length > 0 && <ThreadRecoveryHistory operations={recovery.savedOperations}>
      {operation => <>
        {!isCombinedRecoverySettled(operation) && <>
          <Button variant="outline" size="sm" disabled={disabled || recovery.busy || recovery.canRetry} onClick={() => void recovery.checkSaved(operation)}>{t(operation.state === 'planned' ? 'chat.recovery.checkSaved' : 'chat.recovery.resumeSaved')}</Button>
          <Button variant="ghost" size="sm" disabled={disabled || recovery.busy || recovery.canRetry} onClick={() => void recovery.cancelSaved(operation)}>{t('chat.recovery.cancelSaved')}</Button>
        </>}
        {operation.state === 'complete' && !operation.undoOf && operation.targetLeafId === recovery.head && <Button variant="outline" size="sm" disabled={disabled || recovery.blocked} onClick={() => void recovery.undoSaved(operation)}>{t('chat.recovery.undoSaved')}</Button>}
      </>}
    </ThreadRecoveryHistory>}
  </section>;
}

export function ThreadRecoveryDialog({ recovery }: Pick<Props, 'recovery'>) {
  if (!recovery.dialogOpen || !recovery.combined) return null;
  return <RecoveryDialog key={recovery.combined.plan.id} open
    plan={recovery.combined.plan} initialAttempt={recovery.combined.attempt} onAttempt={recovery.onAttempt}
    allowConversationOnly={recovery.canChooseConversationOnly}
    onClose={recovery.closeDialog} onCombinedResult={recovery.acceptCombined} onConversationOnly={recovery.conversationOnly} />;
}
