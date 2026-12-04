import React from 'react';
import { useI18n } from '@/lib/i18n';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useWorkbenchShellActive } from '@/lib/workbench/shell-activity';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitStatus, useGitStore } from '@/stores/useGitStore';
import { useThreadStore } from '@/stores/useThreadStore';
import { useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { usePreferencesStore } from '@/stores/usePreferencesStore';
import { useUpdateStore } from '@/stores/useUpdateStore';
import { normalizeContextPanelDirectoryKey, useUIStore, type ContextPanelMode } from '@/stores/useUIStore';
import { availableContextSurfaces, CONTEXT_SURFACES, getContextRailMode } from '@/lib/surfaces/registry';
import { useFeatureFlagsStore } from '@/stores/useFeatureFlagsStore';
import { WorkbenchReplacement, WORKBENCH_REPLACEMENT_TARGETS } from '@/lib/extensions/workbench-registry';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { isCapacitorApp } from '@/lib/platform';
import { Icon } from '@/components/icon/Icon';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MobileWorkspaceFrame } from '@/components/layout/MobileWorkspaceFrame';
import { MobileServicesMenu } from '@/components/layout/MobileServicesMenu';
import { ExternalContextDetails } from '@/components/layout/ExternalContextUsage';
import { useExternalContextSnapshot } from '@/components/layout/useExternalContextSnapshot';
import { ChatView } from '@/components/views/ChatView';
import { ThreadSidebar } from '@/components/thread/ThreadSidebar';
import { DedicatedMobileAppProvider, type MobileAppActions } from '@/apps/mobileAppContext';
import { useDeepLinkHandlers } from '@/apps/deepLinkNavigation';
import { useEdgeSwipeSessionChat } from '@/apps/useEdgeSwipeSessionSwitch';

const ContextPanel = lazyWithChunkRecovery(() => import('@/components/layout/ContextPanel').then(m => ({ default: m.ContextPanel })));
const About = lazyWithChunkRecovery(() => import('@/components/sections/varin/AboutSettings').then(m => ({ default: m.AboutSettings })));
const extra = { metadata: 'mobile.header.openMetadataAria', instances: 'mobile.menu.instances', update: 'mobile.menu.update' } as const;
type Extra = keyof typeof extra | 'conversation';
const EMPTY_TABS = [] as const;

function Metadata() {
  const { t } = useI18n();
  const { git } = useRuntimeAPIs();
  const directory = useDirectoryStore(s => s.currentDirectory);
  const status = useGitStatus(directory || null);
  const { snapshot } = useExternalContextSnapshot();
  React.useEffect(() => { if (directory) void useGitStore.getState().ensureStatus(directory, git); }, [directory, git]);
  return <div className="space-y-3 p-4 typography-ui-label"><p className="flex justify-between"><span>{t('mobile.header.metadata.branch')}</span>{status?.current || t('common.unavailable')}</p>
    {snapshot && <ExternalContextDetails snapshot={snapshot} />}</div>;
}

export function MobileAgentWorkspace({ instances }: { instances(close: () => void): React.ReactNode }) {
  const { t } = useI18n();
  const active = useWorkbenchShellActive();
  const identity = useThreadStore(s => s.selectedIdentity);
  const title = useThreadStore(s => s.threads.find(row => row.thread_id === s.selectedIdentity?.threadId)?.title);
  const externalId = useExternalAgentStore(s => s.selectedId);
  const externalTitle = useExternalAgentStore(s => s.conversations.find(c => c.id === s.selectedId)?.title);
  const draft = useThreadStore(s => s.selectedDraftKey);
  const key = normalizeContextPanelDirectoryKey(useDirectoryStore(s => s.currentDirectory));
  const panel = useUIStore(s => s.contextPanelByDirectory[key]);
  const order = useUIStore(s => s.contextRailOrder);
  const planModeEnabled = useFeatureFlagsStore(s => s.planModeEnabled);
  const tabs = panel?.tabs ?? EMPTY_TABS;
  const activeTab = tabs.find(tab => tab.id === panel?.activeTabId);
  const surfaces = React.useMemo(() => availableContextSurfaces(order, tabs, planModeEnabled), [order, tabs, planModeEnabled]);
  const [extraTab, setExtraTab] = React.useState<Extra>();
  const [conversationDetailTitle, setConversationDetailTitle] = React.useState('');
  const [conversationDetailTarget, setConversationDetailTarget] = React.useState<HTMLDivElement | null>(null);
  const [focus, requestFocus] = React.useReducer(n => n + 1, 0);
  const [diff, setDiff] = React.useState<{ path?: string | null; staged?: boolean }>({});
  const [services, setServices] = React.useState(false);
  const [serviceTab, setServiceTab] = React.useState<'usage' | 'mcp'>('usage');
  const [settingsStage, setSettingsStage] = React.useState<'nav' | 'page-content'>('nav');
  const update = useUpdateStore(s => s.available && (s.runtimeType === 'desktop' || s.runtimeType === 'web'));
  const autoCheck = usePreferencesStore(s => s.settingsAutoUpdateChecksEnabled);
  const selectSurface = React.useCallback((mode: ContextPanelMode) => {
    const ui = useUIStore.getState();
    const current = ui.contextPanelByDirectory[key];
    const currentTab = current?.tabs.find(tab => tab.id === current.activeTabId);
    setExtraTab(undefined);
    if (currentTab && (currentTab.mode === mode || getContextRailMode(currentTab.mode) === mode)) {
      if (current?.isOpen) requestFocus();
      else ui.setActiveContextPanelTab(key, currentTab.id);
    } else {
      ui.openContextSurface(key, mode);
    }
  }, [key]);
  const openSurface = React.useCallback((mode: ContextPanelMode) => {
    setDiff({});
    selectSurface(mode);
  }, [selectSurface]);
  const openFiles = React.useCallback(() => {
    useUIStore.getState().openContextPanelTab(key, { mode: 'file' });
  }, [key]);
  const openExtra = React.useCallback((next: Extra) => {
    useUIStore.getState().closeContextPanel(key);
    setExtraTab(next);
    requestFocus();
  }, [key]);
  const openConversationDetail = React.useCallback((title: string) => {
    setConversationDetailTitle(title); openExtra('conversation');
  }, [openExtra]);
  const openSettings = React.useCallback((section?: string) => {
    const ui = useUIStore.getState();
    if (section) ui.setSettingsPage(section as Parameters<typeof ui.setSettingsPage>[0]);
    setSettingsStage(section ? 'page-content' : 'nav'); ui.setSettingsDialogOpen(true);
  }, []);
  const closeDetail = React.useCallback(() => { useUIStore.getState().closeContextPanel(key); }, [key]);
  React.useEffect(() => {
    if (!active) return;
    return useUIStore.subscribe((state, previous) => {
      const next = state.contextPanelByDirectory[key];
      const before = previous.contextPanelByDirectory[key];
      if (!next?.isOpen || (before?.isOpen && next.activeTabId === before.activeTabId)) return;
      setExtraTab(undefined); requestFocus();
    });
  }, [active, key]);
  const mobileActions = React.useMemo<MobileAppActions>(() => ({ openFiles, openSettings,
    openContextSurface: openSurface, conversationDetailTarget,
    openConversationDetail,
    openChanges: ({ diffPath, staged } = {}) => {
      setDiff({ path: diffPath, staged });
      useUIStore.getState().openContextPanelTab(key, { mode: 'git' });
    },
  }), [openFiles, openSurface, openSettings, key, openConversationDetail, conversationDetailTarget]);
  const deepLinks = React.useMemo(() => ({
    openSessions: () => useUIStore.getState().setSessionSwitcherOpen(true),
    openSettings, openChanges: ({ path, staged }: { path?: string; staged?: boolean } = {}) => mobileActions.openChanges({ diffPath: path, staged }),
    openView: (target: 'files' | 'mcp' | 'instances' | 'update') => {
      if (target === 'mcp') { useUIStore.getState().setSessionSwitcherOpen(false); setServiceTab('mcp'); setServices(true); }
      else if (target === 'files') openFiles(); else openExtra(target);
    },
  }), [mobileActions, openSettings, openFiles, openExtra]);
  useDeepLinkHandlers(deepLinks);
  const chat = React.useRef<HTMLElement>(null), contents = React.useRef<HTMLDivElement>(null);
  useEdgeSwipeSessionChat(chat, contents, identity?.threadId ?? null);
  const detail = (_visible: boolean, close: () => void) => extraTab ? <div className="h-full overflow-auto">
    <ErrorBoundary><React.Suspense fallback={null}>
      {extraTab === 'conversation' ? <div ref={setConversationDetailTarget} className="h-full p-3" />
        : extraTab === 'metadata' ? <Metadata /> : extraTab === 'instances' ? instances(close) : <About initialUpdateDialogOpen />}
    </React.Suspense></ErrorBoundary>
  </div> : <div className="mobile-context-page">
    <nav className="mobile-context-rail" aria-label={t('contextRail.aria.rail')}>
      {surfaces.map(surface => <button key={surface.id} type="button" className="mobile-context-tab" title={t(surface.labelKey)} aria-label={t(surface.labelKey)}
        aria-current={activeTab && getContextRailMode(activeTab.mode) === surface.mode ? 'page' : undefined} onClick={() => openSurface(surface.mode)}>
        <Icon name={surface.icon} className="size-5" />
      </button>)}
    </nav>
    <section className="min-h-0 min-w-0 flex-1 overflow-hidden"><ErrorBoundary><React.Suspense fallback={null}>
      <ContextPanel embedded layoutScope={key} mobile={{ close, initialDiffPath: diff.path, initialDiffStaged: diff.staged }} />
    </React.Suspense></ErrorBoundary></section>
  </div>;
  const selectedSurface = CONTEXT_SURFACES.find(surface => surface.mode === activeTab?.mode);
  const detailLabel = extraTab === 'conversation' ? conversationDetailTitle : extraTab ? t(extra[extraTab])
    : selectedSurface ? t(selectedSurface.labelKey) : t('conversationTools.title');
  const detailActions = !extraTab && <DropdownMenu><DropdownMenuTrigger asChild>
    <button type="button" className="mobile-page-action" aria-label={t('mobile.header.openMenuAria')}><Icon name="more" className="size-5" /></button>
    </DropdownMenuTrigger><DropdownMenuContent align="end">
      {(Object.keys(extra) as (keyof typeof extra)[]).filter(id => (id !== 'instances' || isCapacitorApp()) && (id !== 'update' || (autoCheck && update))).map(id =>
        <DropdownMenuItem key={id} onSelect={() => openExtra(id)}>{t(extra[id])}</DropdownMenuItem>)}
    </DropdownMenuContent></DropdownMenu>;
  const label = (externalId ? externalTitle : title) || t(identity || externalId ? 'mobile.sessions.untitled' : 'organization.newConversation');
  return <DedicatedMobileAppProvider actions={mobileActions}><MobileWorkspaceFrame scope="workbench" conversationKey={externalId ?? (identity ? JSON.stringify([identity.threadId, identity.branchId]) : draft)} identity={externalId ? null : identity} initialSettingsStage={settingsStage}
    directory={visible => <WorkbenchReplacement target={WORKBENCH_REPLACEMENT_TARGETS.sessionNavigator} fallback={<ThreadSidebar mobileVariant isVisible={visible} />} />}
    title={() => <h1 className="mobile-work-title"><strong className="truncate">{label}</strong></h1>}
    actions={page => <><MobileServicesMenu open={services} onOpenChange={setServices} tab={serviceTab} setTab={setServiceTab} />
      <button type="button" className="mobile-page-action" aria-label={t('header.actions.toggleRightSidebarAria')} aria-expanded={page.open}
        onClick={() => page.open ? page.toggle() : openSurface(activeTab ? getContextRailMode(activeTab.mode) : 'context')}><Icon name="layout-right" className="size-5" /></button></>}
    beforeBack={() => { if (!services) return false; setServices(false); return true; }}
    detailLabel={detailLabel} detail={detail} detailActions={detailActions} detailFocus={focus ? String(focus) : null} onDetailClose={closeDetail}>
    <main ref={chat} className="relative isolate min-h-0 flex-1 overflow-hidden" data-page-scroll-lock="true"><div ref={contents} className="h-full w-full"><ErrorBoundary><ChatView /></ErrorBoundary></div></main>
  </MobileWorkspaceFrame></DedicatedMobileAppProvider>;
}
