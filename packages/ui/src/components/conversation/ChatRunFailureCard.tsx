import React from 'react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useI18n } from '@/lib/i18n';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { WorkButton, WorkCard } from './WorkProcessParts';

export function ChatRunFailureCard({ message, detail, retry, label, title, retryLabel, hint, action }: {
  message: string; detail?: string; retry?(): void; label?: string; title?: string; retryLabel?: string;
  hint?: string; action?: { label: string; onClick(): void };
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  return <WorkCard icon="error-warning" title={title ?? t('chat.workProcess.failed')} tone="error" label={label}
    actions={<>
      {action && <WorkButton onClick={action.onClick}><Icon name="settings-3" className="size-3.5" />{action.label}</WorkButton>}
      {retry && <WorkButton onClick={retry}><Icon name="restart" className="size-3.5" />{retryLabel ?? t('common.retry')}</WorkButton>}
      {detail && <WorkButton aria-expanded={open} onClick={() => setOpen(!open)}>{t('chat.workProcess.failureDetails')}</WorkButton>}
      <WorkButton className="ms-auto" onClick={() => void copyTextToClipboard([message, detail].filter(Boolean).join('\n')).then(result => {
        if (!result.ok) toast.error(result.error);
        else toast.success(t('sessions.sidebar.session.menu.copied'));
      })}>
        <Icon name="file-copy" className="size-3.5" />{t('chat.context.copy')}
      </WorkButton>
    </>}>
    <div className="work-card-body">
      <p role="alert" className="whitespace-pre-wrap">{message}</p>
      {!title && <p className="mt-1 text-muted-foreground">{hint ?? t('chat.workProcess.failureNext')}</p>}
      {detail && open && <div className="work-raw"><pre>{detail}</pre></div>}
    </div>
  </WorkCard>;
}
