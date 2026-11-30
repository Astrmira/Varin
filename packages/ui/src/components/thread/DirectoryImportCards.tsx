import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { removeDirectoryImport, setDirectoryExclusion, type DirectoryImportDraft } from '@/lib/agent-runtime/directoryImports';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)) - 1, units.length - 1);
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1024 ** (index + 1))} ${units[index]}`;
}

export function DirectoryImportCards({ draftKey, imports, locked, preparing }: {
  draftKey: string; imports: readonly DirectoryImportDraft[]; locked: boolean; preparing: boolean;
}) {
  const { t } = useI18n();
  return <div className="grid gap-2 px-3 pt-3">
    {imports.map(job => {
      const uploading = job.status === 'uploading';
      const canExclude = !locked && !preparing && !job.target && job.status !== 'scanning' && job.status !== 'cancelling' && job.folders.length > 0;
      return <div key={job.id} className="rounded-lg border border-border bg-background/50 px-3 py-2">
        <div className="flex items-start gap-2.5">
          <Icon name="folder" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="truncate typography-ui-label font-medium" title={job.name}>{job.name}</div>
            <div className="typography-meta text-muted-foreground" role="status">
              {job.status === 'selected' ? t('composer.directory.details', { count: job.count, size: formatBytes(job.bytes) })
                : uploading && !job.finalizing ? t('composer.directory.progress', { sent: job.sentCount, count: job.count, size: formatBytes(job.sentBytes) })
                : t(`composer.directory.${job.status}`)}
            </div>
            {uploading && <progress className="mt-1 block h-1 w-full accent-primary" aria-label={t('composer.directory.uploading')}
              max={job.bytes || job.count || 1} value={job.finalizing ? undefined : job.bytes ? Math.min(job.bytes, job.sentBytes) : Math.min(job.count, job.sentCount)} />}
            {job.error && <div className="break-words typography-meta text-destructive">{job.error}</div>}
          </div>
          <button type="button" className="rounded p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground disabled:opacity-40"
            disabled={locked || job.status === 'cancelling' || preparing && (!uploading || job.finalizing)}
            aria-label={t('chat.attachments.remove', { name: job.name })} onClick={() => void removeDirectoryImport(draftKey, job.id)}>
            <Icon name="close" className="size-4" />
          </button>
        </div>
        {canExclude && <details className="ml-6 mt-1.5 typography-meta text-muted-foreground">
          <summary className="cursor-pointer">{t('composer.directory.contents')}</summary>
          <div className="mt-1.5 max-h-32 space-y-1 overflow-auto">
            {job.folders.map(name => <label key={name} className="flex cursor-pointer items-center gap-2">
              <input type="checkbox" checked={!job.excluded.includes(name)} onChange={event => setDirectoryExclusion(draftKey, job, name, !event.target.checked)} />
              <span className="truncate" title={name}>{name}</span>
            </label>)}
          </div>
        </details>}
      </div>;
    })}
  </div>;
}
