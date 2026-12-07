import React from 'react';
import type { ContentReference, ExternalItem } from '@varin/application-client';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';
import { WorkAction } from '@/components/conversation/WorkProcessParts';
import { insertDraftMarker, referenceMarkerObject } from '@/lib/agent-editor/contentReferences';
import { startThreadFromNavigation } from '@/lib/agent-runtime/threadNavigation';

export function externalReplyReference(id: string, title: string, items: readonly ExternalItem[], text?: string): ContentReference {
  return {
    ref: 'external-reply:' + crypto.randomUUID(), title, label: title,
    text: text ?? items.map(item => item.text).filter(Boolean).join('\n\n'),
    source: { kind: 'external', conversationId: id, ...(items[0] ? { turnId: items[0].turnId } : {}), itemIds: items.map(item => item.id) },
  };
}

export type ExternalReplyActions = {
  copy(): Promise<void>;
  quote?(): Promise<void>;
  open?(): Promise<void>;
};

export function externalReplyActions(id: string, title: string, items: readonly ExternalItem[], draftKey?: string): ExternalReplyActions {
  const reference = () => externalReplyReference(id, title, items);
  return {
    async copy() {
      const result = await copyTextToClipboard(items.map(item => item.text).filter(Boolean).join('\n\n'));
      if (!result.ok) throw new Error(result.error);
    },
    ...(draftKey ? {
      quote: () => insertDraftMarker(draftKey, referenceMarkerObject(reference())),
      async open() {
        const item = reference();
        const key = await startThreadFromNavigation();
        await insertDraftMarker(key, referenceMarkerObject(item));
      },
    } : {}),
  };
}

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
