import { ConversationOrganizationDetails } from '@/components/conversation/ConversationOrganizationDetails';
import React from 'react';
import type { ExternalContentBlock, ExternalNativeActivity } from '@varin/application-client';
import { useWorkOverviewStore } from '@/stores/useWorkOverviewStore';
import { useI18n } from '@/lib/i18n';
import { summarizePlan } from '@/lib/planSummary';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { ChildState } from '@/components/conversation/childPresentation';
import { WorkOverviewControl } from './WorkOverviewControl';
import { Icon } from '@/components/icon/Icon';
import { ExternalNativeActivityList, ExternalObservedContent } from './ExternalObservedContent';
import { useMobileAppActions } from '@/apps/mobileAppContext';

export const ExternalOverview = React.memo(function ExternalOverview({
  id,
  status,
  planText,
  planBlock,
  cwd,
  connected,
  activity,
}: {
  id: string;
  status?: string;
  planText?: string;
  planBlock?: Extract<ExternalContentBlock, { kind: 'plan' }>;
  cwd: string;
  connected: boolean;
  activity?: readonly ExternalNativeActivity[];
}) {
  const { t } = useI18n();
  const openMobileSurface = useMobileAppActions()?.openContextSurface;
  const open = useWorkOverviewStore((state) => state.bySession[id]?.overview ?? false);
  const compact = useWorkOverviewStore((state) => state.bySession[id]?.compact ?? false);
  const disclosure = useWorkOverviewStore((state) => state.setDisclosure);
  const [detail, setDetail] = React.useState<'plan' | 'activity'>();
  const plan = React.useMemo(() => {
    if (!planBlock) return summarizePlan(planText ?? '');
    const items = planBlock.steps;
    return { items, total: items.length, done: items.filter(item => item.status === 'completed').length };
  }, [planBlock, planText]);
  const active = activity?.filter(entry => entry.state === 'starting' || entry.state === 'running').length ?? 0;
  const openDetail = (section: NonNullable<typeof detail>) => {
    if (openMobileSurface) {
      disclosure(id, 'compact', false);
      openMobileSurface(section === 'activity' ? 'threads' : 'plan');
      return;
    }
    setDetail(section);
    disclosure(id, 'overview', true);
    disclosure(id, 'compact', false);
  };
  const state = (
    <div className="py-2 typography-meta">
      {status ? <ChildState state={status} /> : t(connected ? 'external.connected' : 'external.disconnected')}
    </div>
  );
  const preview = plan.total ? (
    <button
      className="w-full py-2 text-left typography-meta"
      type="button"
      onClick={() => openDetail('plan')}
    >
      <span className="mb-3 flex items-center justify-between font-medium">
        <span>{t('harness.overview.plan')}</span>
        <span className="typography-micro font-normal tabular-nums text-muted-foreground">
          {plan.done}/{plan.total}
        </span>
      </span>
      {plan.items.slice(0, 3).map((item, index) => (
        <span key={index} className="mb-2 flex gap-2">
          <Icon
            name={item.status === 'completed' ? 'check' : 'checkbox-blank-circle'}
            className="mt-1 size-3 shrink-0 text-muted-foreground"
          />
          <span className="line-clamp-2 min-w-0 break-words">{item.text}</span>
        </span>
      ))}
    </button>
  ) : null;
  const native = activity?.length ? <button type="button" onClick={() => openDetail('activity')}
    className="flex w-full items-center gap-2 rounded-md py-2 text-left typography-meta hover:bg-interactive-hover">
    <Icon name="group" className="size-3.5 shrink-0 text-muted-foreground" />
    <span className="flex-1">{t('external.nativeActivity')}</span>
    {active > 0 && <span className="typography-micro tabular-nums text-muted-foreground">{active}</span>}
    <Icon name="arrow-right-s" className="size-3.5 text-muted-foreground" />
  </button> : null;
  const mobileRow = (icon: React.ComponentProps<typeof Icon>['name'], label: string, openRow: () => void, value?: string) =>
    <button type="button" className="thread-overview-action typography-meta" onClick={openRow}>
      <Icon name={icon} className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{label}</span>
      {value && <span className="text-muted-foreground">{value}</span>}<Icon name="arrow-right-s" className="size-3.5 shrink-0 text-muted-foreground" />
    </button>;
  const openMobile = (mode: 'git' | 'context') => { disclosure(id, 'compact', false); openMobileSurface?.(mode); };
  return (
    <WorkOverviewControl
      open={open}
      compactOpen={compact}
      attention={active > 0 || status === 'waiting_user' || status === 'failed' || status === 'interrupted'}
      rows={[]}
      onOpenChange={(value) => {
        disclosure(id, 'overview', value);
        if (value) setDetail(undefined);
      }}
      onCompactChange={(value) => disclosure(id, 'compact', value)}
      onSelect={section => openDetail(section === 'threads' ? 'activity' : 'plan')}
      status={state}
      compactContent={<>{preview}{native}</>}
      mobileContent={<>
        {plan.total > 0 && mobileRow('file-text', t('harness.overview.plan'), () => openDetail('plan'), `${plan.done}/${plan.total}`)}
        {!!activity?.length && mobileRow('node-tree', t('harness.overview.threads'), () => openDetail('activity'), String(activity.length))}
        {cwd && mobileRow('git-branch', t('mobile.menu.changes'), () => openMobile('git'))}
        {mobileRow('donut-chart-fill', t('harness.overview.context'), () => openMobile('context'))}
      </>}
      detailTitle={detail ? t(detail === 'activity' ? 'external.nativeActivity' : 'harness.overview.plan') : undefined}
      onBack={() => setDetail(undefined)}
    >
      {detail === 'activity' ? (
        <ExternalNativeActivityList entries={activity ?? []} />
      ) : detail === 'plan' ? (
        planBlock ? <ExternalObservedContent blocks={[planBlock]} /> :
          <MarkdownRenderer content={planText ?? ''} messageId={`external-plan:${id}`} variant="tool" />
      ) : (
        <>
          {state}
          <ConversationOrganizationDetails reference={{ kind: 'external', id }} active={open && !compact} />
          {preview}
          {native}
          <div className="mt-4 flex min-w-0 items-start gap-2 border-t border-border/50 pt-3 typography-micro text-muted-foreground">
            <Icon name="folder" className="size-3.5 shrink-0" />
            <span className="min-w-0 break-all">{t('organization.executionWorkspace')}: {cwd}</span>
          </div>
        </>
      )}
    </WorkOverviewControl>
  );
});
