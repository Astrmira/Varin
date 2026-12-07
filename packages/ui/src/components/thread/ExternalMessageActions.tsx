import React from 'react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';
import { WorkAction } from '@/components/conversation/WorkProcessParts';
import type { ExternalReplyActions } from './externalReplyActions';

const invoke = (action: () => Promise<void>) => void action().catch(error => toast.error(String(error)));
export function ExternalReplyMenu({ actions, fork, children }: { actions?: ExternalReplyActions; fork?: () => void; children: React.ReactElement }) {
  const { t } = useI18n();
  if (!actions && !fork) return children;
  return <ContextMenu><ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
    <ContextMenuContent>
      {actions && <ContextMenuItem onSelect={() => invoke(actions.copy)}>{t('chat.context.copy')}</ContextMenuItem>}
      {actions?.quote && <ContextMenuItem onSelect={() => invoke(actions.quote!)}>{t('chat.workProcess.quoteReply')}</ContextMenuItem>}
      {actions?.open && <ContextMenuItem onSelect={() => invoke(actions.open!)}>{t('chat.messageBody.actions.openThread')}</ContextMenuItem>}
      {fork && <ContextMenuItem onSelect={fork}>{t('external.history.forkHere')}</ContextMenuItem>}
    </ContextMenuContent></ContextMenu>;
}

export function ExternalReplyButtons({ actions }: { actions: ExternalReplyActions }) {
  const { t } = useI18n();
  return <>
    <WorkAction icon="file-copy" label={t('chat.messageBody.actions.copyMessageAria')} onClick={() => invoke(actions.copy)} />
    {actions.quote && <WorkAction icon="chat-quote" label={t('chat.workProcess.quoteReply')} onClick={() => invoke(actions.quote!)} />}
  </>;
}
