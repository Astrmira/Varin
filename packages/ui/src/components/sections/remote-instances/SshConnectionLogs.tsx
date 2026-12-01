import { useEffect, useRef, useState } from 'react';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useI18n } from '@/lib/i18n';

type LogSourceProps = {
  connectionId: string;
  label: string;
  readLogs: (id: string) => Promise<string[]>;
  clearLogs: (id: string) => Promise<void>;
};

function formatLogLine(line: string): string {
  const match = line.match(/^\[(\d{10,})\]\s*(?:\[([A-Z]+)\]\s*)?(.*)$/);
  if (!match) return line;

  const date = new Date(Number(match[1]));
  const timestamp = Number.isFinite(date.getTime()) ? date.toISOString() : match[1];
  return `[${timestamp}] [${match[2] || 'INFO'}] ${match[3]}`;
}

export function SshConnectionLogs(props: LogSourceProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="outline" size="xs" className="!font-normal" onClick={() => setOpen(true)}>
        <Icon name="terminal-window" className="h-3.5 w-3.5" />
        {t('settings.remoteInstances.page.actions.logs')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('settings.remoteInstances.page.logsDialog.title')}</DialogTitle>
            <DialogDescription>{props.label}</DialogDescription>
          </DialogHeader>
          {open && <SshLogContents {...props} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SshLogContents({ connectionId, readLogs, clearLogs }: LogSourceProps) {
  const { t } = useI18n();
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (clearing) return;
    let disposed = false;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const lines = await readLogs(connectionId);
        if (disposed) return;
        setText(lines.map(formatLogLine).join('\n'));
        setError(null);
      } catch (failure) {
        if (!disposed) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        inFlight = false;
      }
    };
    const interval = window.setInterval(refresh, 1_000);
    document.addEventListener('visibilitychange', refresh);
    void refresh();
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [clearing, connectionId, readLogs]);

  const clear = async () => {
    const signal = lifetime.current?.signal;
    setClearing(true);
    try {
      await clearLogs(connectionId);
      if (signal?.aborted) return;
      setText('');
      setError(null);
      toast.success(t('settings.remoteInstances.page.toast.logsCleared'));
    } catch (failure) {
      if (signal?.aborted) return;
      toast.error(t('settings.remoteInstances.page.toast.clearLogsFailed'), {
        description: failure instanceof Error ? failure.message : String(failure),
      });
    } finally {
      if (!signal?.aborted) setClearing(false);
    }
  };
  const loading = text === null && error === null;

  return (
    <>
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="xs" className="!font-normal" disabled={clearing || !text?.trim()} onClick={async () => {
          if (text && (await copyTextToClipboard(text)).ok) toast.success(t('settings.remoteInstances.page.toast.logsCopied'));
        }}>
          <Icon name="file-copy" className="h-3.5 w-3.5" />
          {t('settings.common.actions.copyAll')}
        </Button>
        <Button type="button" variant="outline" size="xs" className="!font-normal" disabled={loading || clearing} onClick={() => void clear()}>
          <Icon name="delete-bin" className="h-3.5 w-3.5" />
          {t('settings.common.actions.clear')}
        </Button>
      </div>
      {loading ? (
        <div className="typography-meta text-muted-foreground">{t('settings.remoteInstances.page.logsDialog.loading')}</div>
      ) : error ? (
        <div className="typography-meta text-[var(--status-error)]">{error}</div>
      ) : (
        <pre className="max-h-[55vh] overflow-auto rounded-md border border-[var(--interactive-border)] bg-[var(--surface-elevated)] p-3 typography-micro text-foreground whitespace-pre-wrap break-words">
          {text || t('settings.remoteInstances.page.logsDialog.empty')}
        </pre>
      )}
    </>
  );
}
