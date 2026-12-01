import React from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';

import { RiAlertLine, RiLoader4Line, RiChat1Line, RiAddLine } from '@remixicon/react';
import { useUIStore } from '@/stores/useUIStore';
import { useThreadStore } from '@/stores/useThreadStore';
import { toast } from '@/components/ui';
import { projectGitLocation, type GitAPI, type MergeConflictDetails } from '@varin/application-client';
import { actionInstruction } from '@/lib/actionInstructions';
import {
  createThreadWithDraft,
  joinDraftInstructions,
  stageThreadDraft,
} from '@/lib/agent-runtime/threadDraftActions';
import { useI18n } from '@/lib/i18n';

interface ConflictDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  git: Pick<GitAPI, 'getConflictDetails'>;
  signal: AbortSignal;
  conflictFiles?: string[];
  directory: string;
  operation: 'merge' | 'rebase';
  onAbort: () => void;
  onClearState?: () => void;
}

export const ConflictDialog: React.FC<ConflictDialogProps> = ({
  open,
  onOpenChange,
  git,
  signal,
  conflictFiles = [],
  directory,
  operation,
  onAbort,
  onClearState,
}) => {
  const { t } = useI18n();
  const currentSessionId = useThreadStore(state => state.selectedIdentity);
  const setActiveMainTab = useUIStore((state) => state.setActiveMainTab);
  const location = React.useMemo(() => projectGitLocation(directory), [directory]);
  const displayPath = location?.path ?? directory;

  const [isLoading, setIsLoading] = React.useState(false);
  const [conflictDetails, setConflictDetails] = React.useState<MergeConflictDetails | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  // Fetch conflict details when dialog opens
  React.useEffect(() => {
    if (!open || !directory || signal.aborted) return;
    let current = true;
    const acceptsResult = () => current && !signal.aborted;

    setIsLoading(true);
    setLoadError(null);
    setConflictDetails(null);

    git.getConflictDetails(directory)
      .then((details) => {
        if (acceptsResult()) setConflictDetails(details);
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : t('gitView.conflict.loadFailed');
        if (acceptsResult()) setLoadError(message);
      })
      .finally(() => {
        if (acceptsResult()) setIsLoading(false);
      });
    return () => { current = false; };
  }, [directory, git, open, signal, t]);

  const buildConflictContext = React.useCallback(async (): Promise<{
    visibleText: string;
    instructionsText: string;
    payloadText: string;
  } | null> => {
    if (!conflictDetails || signal.aborted) return null;

    const operationLabel = operation === 'merge' ? 'merge' : 'rebase';
    const headRef = conflictDetails.headInfo || (operation === 'merge' ? 'MERGE_HEAD' : 'REBASE_HEAD');
    const continueCmd = operation === 'merge' ? 'git commit --no-edit' : 'git rebase --continue';

    const visibleText = await actionInstruction('git.conflict.resolve.visible', {
      operation_label: operationLabel,
      head_ref: headRef,
    });
    if (signal.aborted) return null;

    const instructionsText = await actionInstruction('git.conflict.resolve.instructions', {
      operation_label: operationLabel,
      directory: displayPath,
      operation,
      head_info: conflictDetails.headInfo || 'N/A',
      continue_cmd: continueCmd,
    });

    const payloadText = `${operationLabel} conflict context (JSON)\n${JSON.stringify(
      {
        directory: displayPath,
        operation: conflictDetails.operation,
        headInfo: conflictDetails.headInfo,
        statusPorcelain: conflictDetails.statusPorcelain,
        unmergedFiles: conflictDetails.unmergedFiles,
        diff: conflictDetails.diff,
      },
      null,
      2
    )}`;

    return { visibleText, instructionsText, payloadText };
  }, [conflictDetails, displayPath, operation, signal]);

  const handleAbort = () => {
    onAbort();
    onOpenChange(false);
  };

  const handleContinueLater = () => {
    onClearState?.();
    onOpenChange(false);
  };

  const handleResolveInCurrentSession = async () => {
    const context = await buildConflictContext();
    if (signal.aborted) return;
    if (!context) {
      toast.error(t('gitView.conflict.noDetailsAvailable'));
      return;
    }

    if (!currentSessionId) {
      toast.error(t('gitView.conflict.noActiveSession'), { description: t('gitView.conflict.noActiveSessionDescription') });
      return;
    }

    stageThreadDraft(currentSessionId, {
      text: context.visibleText,
      instructions: joinDraftInstructions(context.instructionsText, context.payloadText),
    });

    setActiveMainTab('chat');
    onClearState?.();
    onOpenChange(false);
  };

  const handleResolveInNewSession = async () => {
    const context = await buildConflictContext();
    if (signal.aborted) return;
    if (!context) {
      toast.error(t('gitView.conflict.noDetailsAvailable'));
      return;
    }

    try {
      await createThreadWithDraft(
        location ? {
          projectId: location.projectId,
          sourceSelection: {
            resourceOwner: location.source.resourceOwner,
            path: location.path,
            selection: location.selection,
            mode: location.selection.mode,
            contentMode: 'saved-files',
            captureScopes: [],
          },
        } : { directory },
        {
          text: context.visibleText,
          instructions: joinDraftInstructions(context.instructionsText, context.payloadText),
        },
      );
      onClearState?.();
      onOpenChange(false);
    } catch (error) {
      if (!signal.aborted) toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  const operationLabel = operation === 'merge' ? t('gitView.operation.merge') : t('gitView.operation.rebase');
  const displayFiles = conflictDetails?.unmergedFiles || conflictFiles;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)]">
        <div className="flex flex-col gap-4 overflow-hidden">
          <DialogHeader>
            <div className="flex items-center gap-2">
              <RiAlertLine className="size-5 shrink-0 text-[var(--status-warning)]" />
              <DialogTitle>{t('gitView.conflict.detectedTitle', { operation: operationLabel })}</DialogTitle>
            </div>
            <DialogDescription>
              {t('gitView.conflict.detectedDescription', { operation })}
            </DialogDescription>
          </DialogHeader>

          {isLoading && (
            <div className="flex items-center justify-center gap-2 py-4 text-muted-foreground">
              <RiLoader4Line className="size-4 animate-spin" />
              <span className="typography-meta">{t('gitView.conflict.loading')}</span>
            </div>
          )}

          {loadError && (
            <div className="rounded-lg bg-[var(--status-error-bg)] p-3 text-[var(--status-error)] typography-meta break-words">
              {t('gitView.conflict.errorLoadingDetails', { message: loadError })}
            </div>
          )}

          {displayFiles.length > 0 && (
            <div className="space-y-2 overflow-hidden">
              <div className="flex items-center justify-between">
                <p className="typography-meta text-muted-foreground">{t('gitView.conflict.conflictedFiles')}</p>
                <span className="typography-micro px-1.5 py-0.5 rounded bg-[var(--surface-elevated)] text-muted-foreground">
                  {displayFiles.length}
                </span>
              </div>
              <div className="bg-[var(--surface-elevated)] rounded-lg p-3 max-h-40 overflow-y-auto overflow-x-hidden">
                <ul className="space-y-1">
                  {displayFiles.map((file) => (
                    <li
                      key={file}
                      className="typography-micro text-foreground font-mono truncate block"
                      title={file}
                    >
                      {file}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {conflictDetails?.headInfo && (
            <div className="space-y-1 overflow-hidden">
              <p className="typography-meta text-muted-foreground">{t('gitView.conflict.headInfo')}</p>
              <div className="typography-micro text-foreground font-mono bg-[var(--surface-elevated)] rounded-lg p-3 max-h-24 overflow-y-auto break-words whitespace-pre-wrap">
                {conflictDetails.headInfo}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2 pt-2">
            <Button
              variant="default"
              onClick={() => {
                void handleResolveInNewSession();
              }}
              disabled={isLoading || !conflictDetails}
              className="w-full gap-2"
            >
              {isLoading ? (
                <RiLoader4Line className="size-4 animate-spin" />
              ) : (
                <RiAddLine className="size-4" />
              )}
              {t('gitView.conflict.resolveNewSession')}
            </Button>
            <Button
              variant="outline"
              onClick={() => void handleResolveInCurrentSession()}
              disabled={isLoading || !conflictDetails || !currentSessionId}
              className="w-full gap-2"
            >
              {isLoading ? (
                <RiLoader4Line className="size-4 animate-spin" />
              ) : (
                <RiChat1Line className="size-4" />
              )}
              {t('gitView.conflict.resolveCurrentSession')}
            </Button>
            <div className="flex gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={handleContinueLater} className="flex-1">
                {t('gitView.conflict.continueLater')}
              </Button>
              <Button variant="destructive" size="sm" onClick={handleAbort} className="flex-1">
                {t('gitView.conflict.abortOperation', { operation: operationLabel })}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
