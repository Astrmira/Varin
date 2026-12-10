import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Icon } from '@/components/icon/Icon';
import { ModelLogo } from '@/components/ui/ModelLogo';
import { useI18n } from '@/lib/i18n';
import type { ChatAssistantMessage, ChatSessionEntry, ChatUsage } from './types';
import {
  aggregateChatUsage,
  assistantMessagesForTurn,
} from './usagePresentation';
import { ChatAssistantUsageFooter } from './ChatAssistantUsageFooter';
import { ChatGenerationSpeed } from './ChatGenerationSpeed';

export const ChatTurnUsageFooter: React.FC<{
  actions?: React.ReactNode;
  entries?: readonly ChatSessionEntry[];
  usages?: readonly ChatUsage[];
  liveAssistant?: ChatAssistantMessage;
  liveGeneration?: import('@/lib/agent-runtime/thread-projection').ProgressActivity;
  /** The turn is running; a footer that saw it run arrives with motion when it ends. */
  turnActive?: boolean;
  latest?: boolean;
}> = ({ actions, entries = [], usages: providedUsages, liveAssistant, liveGeneration, turnActive = false, latest = true }) => {
  const { t } = useI18n();
  // History footers are static. Only a turn that finished while this footer
  // was mounted staggers its actions in and rolls its numbers.
  const sawActive = React.useRef(turnActive);
  if (turnActive) sawActive.current = true;
  const arriving = sawActive.current && !turnActive;
  const assistants = assistantMessagesForTurn(entries, liveAssistant);
  const reply = assistants.filter(message => message.content.some(part => part.type === 'text' && part.text.trim())).at(-1);
  const modelName = reply?.modelDisplayName || reply?.responseModel || reply?.model;
  const usages = providedUsages ?? assistants.flatMap(message => message.usage ? [message.usage] : []);
  const groups = ['actual', 'estimated', 'missing'].flatMap(measurement => {
    const usage = aggregateChatUsage(usages.filter(usage => usage.measurement === measurement));
    return usage ? [usage] : [];
  });
  const hasDetails = Boolean(modelName || groups.length);
  if (!hasDetails && !actions && !liveGeneration?.generation) return null;
  const modelLogo = modelName && <ModelLogo modelId={reply?.model} requestModelId={reply?.responseModel} displayName={modelName} className="size-3.5" />;
  return (
    <div className="@container/reply-footer">
      <div className="work-turn-footer flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5" data-conversation-turn-footer data-latest={latest || undefined} data-arriving={arriving || undefined}>
        {actions}
        <div className="work-turn-footer-stats ms-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-1">
          {hasDetails && <>
            <div className="work-turn-usage-inline contents">
              {modelName && <span className="inline-flex min-w-0 max-w-36 items-center gap-1.5 typography-micro text-muted-foreground"
                title={modelName} data-conversation-turn-usage>{modelLogo}<span className="truncate">{modelName}</span></span>}
              {groups.map(usage => <ChatAssistantUsageFooter key={usage.measurement} usage={usage} animate={arriving} />)}
            </div>
            <Popover.Root>
              <Popover.Trigger type="button" aria-label={t('chat.replyDetails')} data-conversation-turn-usage
                className="work-turn-usage-trigger size-8 shrink-0 items-center justify-end rounded-control pe-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[popup-open]:text-foreground">
                <Icon name="bar-chart-2" className="size-4" />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="top" align="end" sideOffset={6} collisionPadding={12} className="z-50 data-[anchor-hidden]:hidden">
                  <Popover.Popup className="motion-popover w-[min(17rem,var(--available-width))] max-h-[var(--available-height)] origin-[var(--transform-origin)] space-y-2.5 overflow-auto rounded-control border border-border bg-popover p-3 text-popover-foreground shadow-md">
                    <Popover.Title className="typography-ui-label font-medium">{t('chat.replyDetails')}</Popover.Title>
                    {modelName && <div className="flex items-center justify-between gap-3 typography-meta">
                      <span className="text-muted-foreground">{t('composer.command.model')}</span>
                      <span className="flex min-w-0 items-center gap-1.5 text-end">{modelLogo}<span className="[overflow-wrap:anywhere]">{modelName}</span></span>
                    </div>}
                    {groups.map(usage => <ChatAssistantUsageFooter key={usage.measurement} usage={usage} detailed />)}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          </>}
          <ChatGenerationSpeed usages={usages} live={liveGeneration} active={turnActive} />
        </div>
      </div>
    </div>
  );
};
