import { useConversationOrganization, refreshConversationOrganization } from '@/stores/useConversationOrganizationStore';
import { ConversationOrganizationTree, type OrganizationNavigationHandle } from '@/components/conversation/ConversationOrganizationTree';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { listBotSessions } from '@/lib/bots';
import React from 'react';
import type { BotGroupSummary, BotSummary, ThreadIdentity } from '@varin/application-client';
import { GroupFaces } from './BotGroupChat';
import { MobileHostConnectionContext } from '@/apps/mobileHostConnectionContext';
import { MobileBotInbox } from './MobileBotInbox';
import { groupLabel } from './botGroupChatModel';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkbenchProfileSwitcher } from '@/components/layout/WorkbenchProfileSwitcher';
import { BotMenu, type BotMenuAction } from '@/components/sections/bots/BotMenu';
import { useHoverPill, useSelectionGlide } from '@/components/conversation/sidebarHighlights';
import { getCurrentIntlLocale, useI18n } from '@/lib/i18n';
import { formatSessionCompactDateLabel } from '@/lib/sessionDateLabels';
import { cn } from '@/lib/utils';
import { BotFigure } from './BotFigure';
import { BotSessionMenu, type BotSessionAction } from './BotSessionMenu';
import { isWaitingStatus, liveRun, runStatus, sessionViews, shortState, type BotFigureState, type BotSessionView } from './botPresentation';
import { useBotLayout } from './botLayout';
import { BotOrganizationList } from './BotOrganizationList';
import { BotOrganizationDialog, type BotOrganizationDialogState } from './BotOrganizationDialog';
import type { BotOrganizationController } from './useBotOrganization';
import { useThreadStore } from '@/stores/useThreadStore';

const rowId = (identity: ThreadIdentity) => `session:${identity.threadId}:${identity.branchId}`;

function SessionMark({ waiting, running, unread }: { waiting: boolean; running: boolean; unread: boolean }) {
  const { t } = useI18n();
  if (waiting) return <span className="bot-dot ml-auto" data-tone="warn" role="img" aria-label={t('bot.session.waiting')} />;
  if (running) return <span className="bot-ring ml-auto" role="img" aria-label={t('bot.session.running')} />;
  if (unread) return <span className="bot-dot ml-auto" data-arrive="" role="img" aria-label={t('bot.session.unread')} />;
  return null;
}

/**
 * Bot → conversation → branch, the same structure as the workbench's project → session (§3).
 * Keep the selected Bot's conversations live. Load another list only when
 * someone expands it, without changing the open conversation.
 */
export function BotNavigator({ bots, selectedId, sessions, current, figures, busy, showArchived, isMobile, sessionTitle, organization, sessionRevision,
  onSelectBot, onSelectSession, onSessionAction, onNewSession, onConversationNavigate, onBotAction, onCreateBot, onToggleArchived, onRefresh, onOpenSettings, groupChats, currentGroup, onGroup, onCreateGroup }: {
  bots: BotSummary[] | null;
  organization: BotOrganizationController;
  selectedId: string | null;
  sessions: BotSessionView[] | null;
  sessionRevision: number;
  current: ThreadIdentity | null;
  figures: ReadonlyMap<string, BotFigureState>;
  busy: boolean;
  showArchived: boolean;
  isMobile: boolean;
  sessionTitle(session: BotSessionView): string;
  onSelectBot(botId: string): void;
  onSelectSession(identity: ThreadIdentity, botId?: string): void;
  onSessionAction(session: BotSessionView, identity: ThreadIdentity, action: BotSessionAction): void;
  onNewSession(bot?: BotSummary): void;
  onConversationNavigate(): void;
  onBotAction(bot: BotSummary, action: BotMenuAction): void;
  onCreateBot(): void;
  onToggleArchived(): void;
  onRefresh(): void;
  onOpenSettings(event: React.MouseEvent<HTMLButtonElement>): void;
  groupChats?: BotGroupSummary[];
  currentGroup?: string | null;
  onGroup?(id: string): void;
  onCreateGroup?(): void;
}) {
  const { t } = useI18n();
  const apis = useRuntimeAPIs();
  useConversationOrganization();
  const [conversationArchived, setConversationArchived] = React.useState(false);
  const [managedBotId, setManagedBotId] = React.useState<string | null>(null);
  const organizationRef = React.useRef<OrganizationNavigationHandle>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const [query, setQuery] = React.useState('');
  const [searching, setSearching] = React.useState(false);
  const hostLink = React.useContext(MobileHostConnectionContext);
  const [mobileBranches, setMobileBranches] = React.useState<string | null>(null);
  const [previewBot, setPreviewBot] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<{ botId: string; scope: string; sessions?: BotSessionView[]; error?: string }>();
  const [searchFolded, setSearchFolded] = React.useState<{ query: string; bots: Record<string, boolean> }>({ query: '', bots: {} });
  const folded = useBotLayout(state => state.navigatorFolded), setFolded = useBotLayout(state => state.setNavigatorFolded);
  const scope = useThreadStore(state => state.hostKey);
  const browsedBot = isMobile ? mobileBranches : previewBot;
  const previewId = browsedBot && browsedBot !== selectedId ? browsedBot : null;
  React.useEffect(() => {
    if (!previewId) { setPreview(undefined); return; }
    const controller = new AbortController();
    void listBotSessions(previewId, controller.signal).then(items => {
      if (!controller.signal.aborted) setPreview({ botId: previewId, scope, sessions: sessionViews(items, [], []) });
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setPreview({ botId: previewId, scope, error: cause instanceof Error ? cause.message : String(cause) });
    });
    return () => controller.abort();
  }, [previewId, scope, sessionRevision]);
  const [organizationDialog, setOrganizationDialog] = React.useState<BotOrganizationDialogState | null>(null);
  const selected = bots?.find(bot => bot.id === selectedId) ?? null;
  const managedBot = apis.conversationOrganization ? bots?.find(bot => bot.id === managedBotId && !bot.deletion) : undefined;
  const directoryBack = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => { directoryBack.current?.focus(); }, [managedBot?.id]);
  const targetBot = managedBot ?? selected;
  const canStart = Boolean(targetBot && !targetBot.archived && !targetBot.deletion && (targetBot.activity?.state ?? 'awake') === 'awake');
  const startConversation = () => {
    if (managedBot) organizationRef.current?.newConversation(managedBot.id);
    else onNewSession();
  };
  const manageConversations = (bot: BotSummary) => {
    setQuery('');
    setConversationArchived(false);
    setManagedBotId(bot.id);
  };
  const currentRow = currentGroup ? `group-chat:${currentGroup}` : current ? rowId(current) : null;
  const needle = query.trim().toLocaleLowerCase();
  const matchingSessions = (items: BotSessionView[] | null | undefined) => items
    ?.filter(session => !needle || sessionTitle(session).toLocaleLowerCase().includes(needle))
    .sort((a, b) => Number(b.thread.pinned) - Number(a.thread.pinned)) ?? null;
  const shownSessions = matchingSessions(sessions);
  const activePreview = preview?.scope === scope && preview.botId === previewId ? preview : undefined;
  const previewSessions = matchingSessions(activePreview?.sessions);
  const matchingGroups = new Set(organization.value.groups.filter(group => group.name.toLocaleLowerCase().includes(needle)).flatMap(group => group.botIds));
  const shownBots = bots?.filter(bot => bot.archived === showArchived && (!needle || bot.name.toLocaleLowerCase().includes(needle)
    || matchingGroups.has(bot.id) || bot.id === selectedId && !!shownSessions?.length || bot.id === previewId && !!previewSessions?.length)) ?? [];
  const displayedChats = groupChats?.filter(group => !needle || group.name.toLocaleLowerCase().includes(needle)) ?? [];
  const listLayoutKey = JSON.stringify([managedBot?.id, selectedId, displayedChats.map(group => group.id), shownBots.map(bot => bot.id), shownSessions?.map(session => [rowId(session.identity), session.branches.map(rowId), session.thread.archived]), previewId, previewSessions?.map(session => rowId(session.identity)), mobileBranches, folded, searchFolded, !!needle, organization.value.revision]);
  useSelectionGlide(list, currentRow, listLayoutKey);
  useHoverPill(list);
  const rowClass = 'flex w-full items-center gap-2 rounded-md px-2 py-2 text-left typography-ui-label text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground disabled:opacity-50';

  const renderSession = (session: BotSessionView, titleCounts: Map<string, number>, botId: string) => {
    const main = session.identity;
    const mainCurrent = current?.threadId === main.threadId && current.branchId === main.branchId;
    const title = sessionTitle(session);
    const updated = session.thread.updated_at_ms;
    return <React.Fragment key={main.threadId}>
      <BotSessionMenu session={session} identity={main} label={title} disabled={busy} onAction={action => onSessionAction(session, main, action)}>
      <button type="button" data-sidebar-row={rowId(main)} data-current={mainCurrent || undefined} aria-current={mainCurrent ? 'page' : undefined}
        className="bot-nav-row bot-nav-session" disabled={busy && !mainCurrent} onClick={() => onSelectSession(main, botId)}>
        <Icon name="chat-3" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {session.thread.pinned ? <Icon name="pushpin" className="size-3 shrink-0 text-muted-foreground" /> : null}
        {(titleCounts.get(title) ?? 0) > 1 && Number.isFinite(updated) ? <time dateTime={new Date(updated).toISOString()} title={new Date(updated).toLocaleString(getCurrentIntlLocale())}
          className="shrink-0 typography-micro font-normal text-muted-foreground">{formatSessionCompactDateLabel(updated)}</time> : null}
        <SessionMark waiting={session.waiting} running={session.running} unread={session.unread && !mainCurrent} />
      </button>
      </BotSessionMenu>
      {session.branches.map((branch, index) => {
        const branchCurrent = current?.threadId === branch.threadId && current.branchId === branch.branchId;
        const status = runStatus(liveRun(session.thread, branch.branchId, null));
        return <BotSessionMenu key={branch.branchId} session={session} identity={branch} label={`${title} · ${t('bot.session.branch', { index: index + 1 })}`} disabled={busy} onAction={action => onSessionAction(session, branch, action)}>
        <button type="button" data-sidebar-row={rowId(branch)} data-current={branchCurrent || undefined} data-branch=""
          aria-current={branchCurrent ? 'page' : undefined} className="bot-nav-row bot-nav-session" disabled={busy && !branchCurrent} onClick={() => onSelectSession(branch, botId)}>
          <Icon name="git-branch" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{t('bot.session.branch', { index: index + 1 })}</span>
          <SessionMark waiting={isWaitingStatus(status)} running={status !== null && !isWaitingStatus(status)} unread={false} />
        </button></BotSessionMenu>;
      })}
    </React.Fragment>;
  };

  const groupSection = !managedBot && !showArchived && (!!groupChats?.length || onCreateGroup) ? <section className="max-h-[40%] shrink-0 overflow-auto px-2.5 pb-2" aria-label={groupLabel('groups')}>
    {groupChats?.length ? <div className="flex min-h-8 items-center justify-between px-1.5 typography-micro text-muted-foreground">
      <span>{groupLabel('groups')}</span>
      {onCreateGroup && <button type="button" className={isMobile ? 'mobile-page-action' : 'organization-icon-button'}
        title={groupLabel('create')} aria-label={groupLabel('create')} onClick={onCreateGroup}><Icon name="add" className="size-4" /></button>}
    </div> : <button type="button" className={rowClass} onClick={onCreateGroup}><Icon name="add" className="size-4 shrink-0" />{groupLabel('create')}</button>}
    {!isMobile && displayedChats.map(group => <button type="button" data-sidebar-row={`group-chat:${group.id}`} aria-current={currentGroup === group.id ? 'page' : undefined}
      data-current={currentGroup === group.id || undefined} key={group.id} onClick={() => onGroup?.(group.id)} className="bot-nav-row group-chat-nav-row">
      <GroupFaces group={group} bots={bots ?? []} /><span className="min-w-0 flex-1"><span className="block truncate">{group.name}</span>{group.preview && <span className="group-chat-nav-preview">{group.preview}</span>}</span>
      <SessionMark waiting={group.needsAttention} running={group.active} unread={false} />
    </button>)}
  </section> : null;

  return <nav className="flex h-full min-h-0 min-w-0 flex-col" aria-label={t('bot.sidebar.aria')}>
    {isMobile ? <header className="mobile-directory-toolbar"><WorkbenchProfileSwitcher /><span className="flex-1" />
      {hostLink && <button type="button" className="mobile-page-action" onClick={hostLink.manage}
        aria-label={t('mobile.menu.instances')} title={hostLink.name}><Icon name="server" className="size-5" /></button>}
      <button type="button" className="mobile-page-action" data-varin-settings-origin="open" aria-label={t('sessions.sidebar.footer.actions.settings')} onClick={onOpenSettings}><Icon name="settings-3" className="size-5" /></button>
      <button type="button" className="mobile-page-action" disabled={!organization.ready || organization.pending} aria-label={t('bot.groups.create')} onClick={() => setOrganizationDialog({ kind: 'create' })}><Icon name="folder-add" className="size-5" /></button>
      <button type="button" className="mobile-page-action disabled:opacity-50" disabled={!canStart || busy}
        aria-label={t('organization.newConversation')} onClick={startConversation}><Icon name="chat-new" className="size-5" /></button>
    </header> : <div className="bot-nav-toolbar">
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="bot-nav-toolbar-new">
            <button type="button" disabled={!canStart || busy} onClick={startConversation}
              className="flex w-full items-center rounded-[9px] text-[13.5px] text-foreground transition-colors hover:bg-interactive-hover disabled:opacity-50">
              <Icon name="chat-new" className="size-4 shrink-0" /><span className="min-w-0 text-left">{t('organization.newConversation')}</span>
            </button>
          </span>
        </TooltipTrigger>
        {!canStart && targetBot ? <TooltipContent side="bottom">{t('bot.session.newNeedsAwake', { name: targetBot.name })}</TooltipContent> : null}
      </Tooltip>
      <Button variant="ghost" size="icon" className="bot-nav-toolbar-action text-muted-foreground" aria-label={t('bot.session.search')} aria-pressed={searching}
        onClick={() => { setSearching(value => !value); setQuery(''); }}>
        <Icon name="search" className="size-4" />
      </Button>
      <Button variant="ghost" size="icon" className="bot-nav-toolbar-action text-muted-foreground" disabled={busy} aria-label={t('tasksHub.refresh')} onClick={() => { onRefresh(); if (managedBot) void refreshConversationOrganization(); }}>
        <Icon name="refresh" className="size-4" />
      </Button>
      {!managedBot && <Button variant="ghost" size="icon" className="bot-nav-toolbar-action text-muted-foreground" disabled={!organization.ready || organization.pending} aria-label={t('bot.groups.create')} title={t('bot.groups.create')} onClick={() => setOrganizationDialog({ kind: 'create' })}>
        <Icon name="folder-add" className="size-4" />
      </Button>}
    </div>}
    {isMobile || searching ? <div className="px-2.5 pb-2">
      <input type="search" autoFocus={!isMobile} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { setSearching(false); setQuery(''); } }}
        placeholder={t('bot.session.search')} aria-label={t('bot.session.search')}
        className="h-8 w-full rounded-md border border-border bg-transparent px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]" />
    </div> : null}
    {groupSection}
    {managedBot ? <>
      <div className="flex items-center gap-1 px-3 pb-1">
        <button ref={directoryBack} type="button" className="organization-icon-button" aria-label={t('organization.backToBots')} onClick={() => setManagedBotId(null)}><Icon name="arrow-left-s" className="size-4" /></button>
        <span className="min-w-0 flex-1 truncate typography-meta">{t('organization.botConversations', { name: managedBot.name })}</span>
        <button type="button" className="organization-icon-button" title={t(conversationArchived ? 'organization.activeConversations' : 'organization.archivedConversations')}
          aria-label={t(conversationArchived ? 'organization.activeConversations' : 'organization.archivedConversations')} onClick={() => setConversationArchived(value => !value)}>
          <Icon name={conversationArchived ? 'arrow-go-back' : 'inbox-archive'} className="size-3.5" />
        </button>
      </div>
      <ConversationOrganizationTree ref={organizationRef} archived={conversationArchived} query={query} onSearchReset={() => setQuery('')}
        onNavigate={onConversationNavigate} botId={managedBot.id} viewKey="bot" />
    </> : <>
    {!isMobile && <div className="px-4 pb-2 typography-micro text-muted-foreground">{t('organization.bots')}</div>}
    <div ref={list} className="bot-nav-list min-h-0 flex-1 overflow-y-auto px-2.5">
      {isMobile && !showArchived && <MobileBotInbox bots={bots ?? []} groups={groupChats ?? []} sessions={sessions} query={query} current={current} currentGroup={currentGroup}
        open={(botId, identity) => onSelectSession(identity, botId)} openGroup={id => onGroup?.(id)} />}
      {isMobile && <div className="mobile-list-section"><span>{t('organization.bots')}</span></div>}
      {organization.error && <p role="alert" className="px-2 py-2 typography-meta text-destructive">{organization.error} <button type="button" className="underline" onClick={() => { void organization.refresh(); }}>{t('common.retry')}</button></p>}
      <BotOrganizationList bots={shownBots} organization={organization} selectedId={selectedId} query={query} scope={scope} onDialog={setOrganizationDialog} renderBot={bot => {
        const isSelected = bot.id === selectedId;
        const foldKey = JSON.stringify([scope, 'bot', bot.id]);
        const open = isMobile ? mobileBranches === bot.id : isSelected
          ? needle ? !(searchFolded.query === needle && searchFolded.bots[bot.id]) : !folded[foldKey]
          : previewId === bot.id;
        const displayed = isSelected ? shownSessions : previewId === bot.id ? previewSessions : null;
        const previewError = activePreview?.botId === bot.id ? activePreview.error : undefined;
        const archivedSessions = displayed?.filter(session => session.thread.archived) ?? [];
        const titleCounts = new Map<string, number>();
        for (const session of displayed ?? []) {
          const title = sessionTitle(session);
          titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
        }
        const render = (session: BotSessionView) => renderSession(session, titleCounts, bot.id);
        const toggle = () => {
          if (isMobile) setMobileBranches(open ? null : bot.id);
          else if (!isSelected) setPreviewBot(open ? null : bot.id);
          else if (needle) setSearchFolded(previous => ({ query: needle, bots: { ...(previous.query === needle ? previous.bots : {}), [bot.id]: open } }));
          else setFolded(foldKey, open);
        };
        const expandLabel = t(open ? 'organization.collapse' : 'organization.expand', { name: bot.name });
        const figure = figures.get(bot.id) ?? 'idle';
        const short = shortState(figure);
        return <div key={bot.id} className="bot-nav-group" data-open={open}>
          <BotMenu bot={bot} disabled={busy || organization.pending} onAction={action => onBotAction(bot, action)}
            onNewConversation={!bot.archived ? () => onNewSession(bot) : undefined}
            onManageConversations={apis.conversationOrganization ? () => manageConversations(bot) : undefined}
            onMove={organization.ready ? () => setOrganizationDialog({ kind: 'move', bot }) : undefined}>
            {!isMobile && <button type="button" className="bot-nav-expand" aria-expanded={open} aria-label={expandLabel} onClick={toggle}>
              <Icon name="arrow-down-s" className="bot-nav-chevron size-3" />
            </button>}
            <button type="button" data-sidebar-row={`bot:${bot.id}`} aria-label={bot.name}
              className="bot-nav-row bot-nav-bot min-w-0 flex-1"
              onClick={() => onSelectBot(bot.id)}>
              <BotFigure bot={bot} state={figure} size={22} still />
              <span className="truncate">{bot.name}</span>
              {bot.pinnedAt ? <Icon name="pushpin" className="size-3 shrink-0 text-muted-foreground" /> : null}
              <span className={cn('ml-auto shrink-0 text-[11.5px] font-normal', short?.tone === 'warn' ? 'text-[var(--status-warning)]' : 'text-muted-foreground')}>
                {bot.deletion ? t(bot.deletion.error ? 'settings.bots.deleteFailed' : 'settings.bots.deleting') : short ? t(short.key) : ''}
              </span>
            </button>
          </BotMenu>
          {isMobile && <button type="button" className="mobile-bot-branches" aria-expanded={open}
            onClick={toggle} aria-label={expandLabel}>
            <Icon name="git-branch" className="size-4" /></button>}
          {isSelected || previewId === bot.id ? <div className="bot-nav-sessions" inert={!open}><div>
            {previewError ? <p role="alert" className="py-2 pl-9 typography-meta text-destructive">{previewError}</p>
              : displayed === null ? <p role="status" className="py-2 pl-9 typography-meta text-muted-foreground">{t('common.loading')}</p> : null}
            {displayed?.length === 0 && needle ? <p className="py-2 pl-9 typography-meta text-muted-foreground">{t('bot.session.noMatch')}</p> : null}
            {displayed?.filter(session => !session.thread.archived).map(render)}
            {archivedSessions.length > 0 ? <Collapsible key={needle ? 'search-archive' : 'archive'} defaultOpen={Boolean(needle)}>
              <CollapsibleTrigger className="bot-nav-archive typography-meta justify-start gap-2 text-muted-foreground [&[data-panel-open]>svg:last-child]:rotate-90">
                <Icon name="archive" className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{t('bot.session.archivedList')}</span>
                <span className="tabular-nums">{archivedSessions.length}</span>
                <Icon name="arrow-right-s" className="size-3 shrink-0 transition-transform" />
              </CollapsibleTrigger>
              <CollapsibleContent>{archivedSessions.map(render)}</CollapsibleContent>
            </Collapsible> : null}
          </div></div> : null}
        </div>;
      }} />
      {needle && !shownBots.length && <p role="status" className="px-2 py-3 typography-meta text-muted-foreground">{t('bot.groups.noMatch')}</p>}
      {bots && !bots.some(bot => bot.archived === showArchived) ? <p className="px-2 py-3 typography-meta text-muted-foreground">{t(showArchived ? 'settings.bots.archivedEmpty' : 'settings.bots.empty')}</p> : null}
    </div>
    </>}
    {(!managedBot || !isMobile) && <div className="border-t border-border px-2.5 py-2">
      {!managedBot && <><button type="button" disabled={busy || !bots} onClick={onCreateBot} className={rowClass}>
        <Icon name="add" className="size-4 shrink-0" />{t('settings.bots.create')}
      </button>
      <button type="button" onClick={onToggleArchived} className={rowClass}>
        <Icon name={showArchived ? 'robot' : 'archive'} className="size-4 shrink-0" />{t(showArchived ? 'settings.bots.activeList' : 'settings.bots.archivedList')}
      </button></>}
      {!isMobile && <button type="button" onClick={onOpenSettings} className={rowClass} data-varin-settings-origin="open">
        <Icon name="settings-3" className="size-4 shrink-0" />{t('sessions.sidebar.footer.actions.settings')}
      </button>}
    </div>}
    <BotOrganizationDialog value={organizationDialog} onClose={() => setOrganizationDialog(null)} organization={organization} />
  </nav>;
}
