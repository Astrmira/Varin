import type { ThreadIdentity } from '@varin/application-client';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { ExternalNativeActivityList, ExternalObservedContent } from '@/components/thread/ExternalObservedContent';
import { ThreadPlan } from '@/components/thread/ThreadPlan';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useI18n } from '@/lib/i18n';
import { useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { useThreadStore } from '@/stores/useThreadStore';
import { ContextPanelContent } from './ContextSidebarTab';
import { ExternalContextDetails } from './ExternalContextUsage';
import { useExternalContextSnapshot } from './useExternalContextSnapshot';

export function MobileConversationContext({ mode, identity, active, readOnly, jobRunId }: {
  mode: 'context' | 'plan' | 'threads'; identity?: ThreadIdentity; active: boolean; readOnly?: boolean; jobRunId?: string;
}) {
  const { t } = useI18n();
  const selected = useThreadStore(state => state.selectedIdentity);
  const thread = identity ?? selected;
  const externalId = useExternalAgentStore(state => state.selectedId);
  const external = useExternalAgentStore(state => externalId ? state.snapshots[externalId] : undefined);
  const measured = useExternalContextSnapshot(externalId ?? undefined).snapshot;
  const planAPI = useRuntimeAPIs().threads?.plan;
  if (mode === 'context') {
    if (thread || !externalId) return <ContextPanelContent identity={identity} active={active} readOnly={readOnly} jobRunId={jobRunId} />;
    return <div className="h-full overflow-auto p-4">{measured ? <ExternalContextDetails snapshot={measured} /> : <p className="typography-meta text-muted-foreground">{t('contextUsage.tooltip.unavailable')}</p>}</div>;
  }
  if (mode === 'threads') return <div className="h-full overflow-auto p-3">
    {external?.nativeActivity?.length ? <ExternalNativeActivityList entries={external.nativeActivity} /> : <p className="typography-meta text-muted-foreground">{t('harness.overview.empty')}</p>}
  </div>;
  const plan = external?.plan;
  const planBlock = plan?.blocks?.find(block => block.kind === 'plan');
  return <div className="h-full overflow-auto px-3 pb-3">
    {thread && planAPI ? <ThreadPlan api={planAPI} identity={thread} readOnly={readOnly} />
      : planBlock ? <ExternalObservedContent blocks={[planBlock]} />
        : plan?.text ? <MarkdownRenderer content={plan.text} messageId={`external-plan:${externalId}`} variant="tool" />
          : <p className="pt-3 typography-meta text-muted-foreground">{t('harness.overview.empty')}</p>}
  </div>;
}
