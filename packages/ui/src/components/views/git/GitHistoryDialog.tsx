import React from 'react';
import type { CommitFileEntry, GitAPI, GitLogResponse } from '@varin/application-client';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { HistorySection } from './HistorySection';

export type GitLogDialogMode = 'history' | 'graph';
type HistoryProps = React.ComponentProps<typeof HistorySection>;

interface Props {
  mode: GitLogDialogMode | null;
  onClose(): void;
  directory?: string | null | undefined;
  git: GitAPI;
  log: HistoryProps['log'];
  loading: boolean;
  limit: number;
  baseBranch: string;
  currentBranch: string | null;
  onLimit(count: number): void;
  onRefresh(): void;
  onCopyHash(hash: string): void;
  onConflict: NonNullable<HistoryProps['onConflict']>;
  onActionSuccess: NonNullable<HistoryProps['onActionSuccess']>;
}

export function GitHistoryDialog({
  mode, onClose, directory, git, log, loading, limit, baseBranch, currentBranch,
  onLimit, onRefresh, onCopyHash, onConflict, onActionSuccess,
}: Props) {
  const { t } = useI18n();
  const graph = mode === 'graph';
  const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set());
  const [commitFiles, setCommitFiles] = React.useState<Map<string, CommitFileEntry[]>>(() => new Map());
  const [loadingCommits, setLoadingCommits] = React.useState<Set<string>>(() => new Set());
  const completed = React.useRef(new Set<string>());
  const pending = React.useRef(new Set<string>());
  const active = React.useRef(false);
  const [divider, setDivider] = React.useState<HistoryProps['branchDivider']>(null);
  const [graphLog, setGraphLog] = React.useState<GitLogResponse | null>(null);
  const [graphLoading, setGraphLoading] = React.useState(false);
  const [graphLimit, setGraphLimit] = React.useState(100);
  const [graphRefresh, setGraphRefresh] = React.useState(0);

  React.useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  React.useEffect(() => {
    if (!mode || !directory) return;
    for (const hash of expanded) {
      if (completed.current.has(hash) || pending.current.has(hash)) continue;
      pending.current.add(hash);
      setLoadingCommits(new Set(pending.current));
      void git.getCommitFiles(directory, hash).then(
        value => {
          if (!active.current) return;
          completed.current.add(hash);
          setCommitFiles(previous => new Map(previous).set(hash, value.files));
        },
        error => { if (active.current) console.error('Failed to fetch commit files:', error); },
      ).finally(() => {
        pending.current.delete(hash);
        if (active.current) setLoadingCommits(new Set(pending.current));
      });
    }
  }, [directory, expanded, git, mode]);

  const toggleCommit = (hash: string) => setExpanded(previous => {
    const next = new Set(previous);
    if (next.has(hash)) next.delete(hash);
    else next.add(hash);
    return next;
  });

  React.useEffect(() => {
    setDivider(null);
    if (mode !== 'history' || !directory || !log?.all.length || !currentBranch || !baseBranch || currentBranch === baseBranch) return;
    let cancelled = false;
    void git.getGitLog(directory, { from: baseBranch, to: 'HEAD', maxCount: limit }).then(branchLog => {
      if (cancelled) return;
      const hashes = new Set(branchLog.all.map(entry => entry.hash));
      if (!hashes.size) return;
      const index = log.all.findIndex(entry => !hashes.has(entry.hash));
      if (index !== 0) setDivider({ insertBeforeIndex: index < 0 ? log.all.length : index, branchName: currentBranch, direction: 'up' });
    }).catch(() => { /* A missing branch divider does not prevent history browsing. */ });
    return () => { cancelled = true; };
  }, [baseBranch, currentBranch, directory, git, limit, log, mode]);

  React.useEffect(() => {
    if (!graph || !directory) {
      setGraphLoading(false);
      setGraphLog(null);
      return;
    }
    let cancelled = false;
    setGraphLoading(true);
    void git.getGitLog(directory, { maxCount: graphLimit, all: true }).then(
      result => { if (!cancelled) setGraphLog(result); },
      error => { if (!cancelled) console.error('Failed to fetch graph log:', error); },
    ).finally(() => { if (!cancelled) setGraphLoading(false); });
    return () => { cancelled = true; };
  }, [directory, git, graph, graphLimit, graphRefresh]);

  const refreshing = graph ? graphLoading : loading;
  return (
    <Dialog open={mode !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-5xl h-[90vh] max-h-[90vh] flex flex-col overflow-hidden">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2">
            <DialogTitle>{graph ? t('gitView.graph.title') : t('gitView.history.title')}</DialogTitle>
            <Button type="button" variant="ghost" size="sm" className="mr-6 h-7 shrink-0 gap-1.5 px-2"
              onClick={graph ? () => setGraphRefresh(value => value + 1) : onRefresh}
              disabled={refreshing} title={t('gitView.history.refresh')} aria-label={t('gitView.history.refresh')}>
              <Icon name="refresh" className={cn('size-4', refreshing && 'animate-spin')} />
              {t('gitView.history.refresh')}
            </Button>
          </div>
          <DialogDescription>{t('gitView.history.dialogDescription')}</DialogDescription>
        </DialogHeader>
        <div className="flex-1 min-h-0">
          <HistorySection
            mode={graph ? 'graph' : 'history'}
            log={graph ? graphLog ?? log : log}
            isLogLoading={graph ? graphLoading || loading : loading}
            logMaxCount={graph ? graphLimit : limit}
            onLogMaxCountChange={graph ? setGraphLimit : onLimit}
            expandedCommitHashes={expanded}
            onToggleCommit={toggleCommit}
            commitFilesMap={commitFiles}
            loadingCommitHashes={loadingCommits}
            onCopyHash={onCopyHash}
            directory={directory ?? undefined}
            showHeader={false}
            contentMaxHeightClassName="h-full max-h-none"
            branchDivider={graph ? null : divider}
            onConflict={graph ? onConflict : undefined}
            onActionSuccess={graph ? onActionSuccess : undefined}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
