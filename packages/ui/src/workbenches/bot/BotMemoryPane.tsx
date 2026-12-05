import React from 'react';
import { getRuntimeEndpointGeneration, type BotMemoryOwner, type BotMemoryItem, type BotMemoryReport } from '@varin/application-client';
import type { MemorySourceExcerpt } from '@varin/protocol';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { documentMotionLevel } from '@/lib/motion/preference';
import { listBotMemory, readBotMemoryHistory, readBotMemorySource, updateBotMemory, readBotMemoryReport, readBotForgetPreview, restoreBotMemory, clearBotMemoryHistory, resolveBotMemoryConflict } from '@/lib/bots';
import { memoryFocusId, memoryFocusTarget } from '@/components/conversation/memoryNavigation';
import { subscribeVarinEvents } from '@/lib/varinEvents';
import { springTiming } from '@/lib/motion/tokens';
import { useBotLayout } from './botLayout';
import { useBotPanel } from './botPanelModel';
import { BotSegment } from './botParts';
import { memorySourceLabel } from './botPresentation';
import { useFlash, useScrollIntoFocus } from './botFocus';
import type { BotRead } from './useBotFacts';

import { BotMemorySettings } from './BotMemorySettings';
import { MemoryOrganizationReport } from './MemoryOrganizationReport';
import { useConversationTreeStore } from '@/stores/useConversationTreeStore';
import { threadComposerKey, threadHostKey } from '@/stores/useThreadStore';
import type { BotMemoryParagraph } from '@varin/application-client';
import { BotMemoryEntry, type BotMemoryEntryActions } from '@/components/conversation/BotMemoryEntry';

const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
function openParagraph(model: ReturnType<typeof useBotPanel>, pointer: BotMemoryParagraph) {
  const target = { runtime: 'agent' as const, threadId: pointer.threadId, branchId: pointer.branchId };
  useConversationTreeStore.getState().request(threadComposerKey(threadHostKey(), target),
    { kind: 'reveal', entryId: pointer.firstId, runId: '' });
  if (model.sessions.some(session => session.identity.threadId === pointer.threadId)) model.openSession(target);
  else model.openWork(target);
}
function MemoryItem({ item, owner, open, onToggle, onChanged, onForgotten }: {
  item: BotMemoryItem;
  owner: BotMemoryOwner;
  open: boolean;
  onToggle(): void;
  onChanged(): void;
  onForgotten(): void;
}) {
  const { t } = useI18n();
  const model = useBotPanel();
  const botId = model.bot.id;
  const [sources, setSources] = React.useState<BotRead<MemorySourceExcerpt[]>>();
  const [leaving, setLeaving] = React.useState(false);
  const focused = model.focus?.tab === 'memory' && model.focus.id === memoryFocusId(owner, item.id);
  const flash = useFlash(focused, model.focus?.token);
  const ref = React.useRef<HTMLElement>(null);
  useScrollIntoFocus(ref, focused, model.focus?.token);
  const actions = React.useMemo<BotMemoryEntryActions>(() => ({
    history: signal => readBotMemoryHistory(botId, item.id, signal, owner),
    preview: () => readBotForgetPreview(botId, item.id, owner),
    update: (action, content, messages) => updateBotMemory(botId, item, action, content, owner, messages),
    restore: previous => restoreBotMemory(botId, item, previous, owner),
    resolve: action => resolveBotMemoryConflict(botId, item, action, owner),
    clearHistory: id => clearBotMemoryHistory(botId, [id], owner),
  }), [botId, item, owner]);
  React.useEffect(() => {
    if (!open || item.paragraphs?.length) return;
    const controller = new AbortController();
    const host = getRuntimeEndpointGeneration();
    const current = () => !controller.signal.aborted && host === getRuntimeEndpointGeneration();
    setSources({ status: 'loading', value: null });
    void readBotMemorySource(botId, item.id, controller.signal, owner).then(value => {
      if (current()) setSources({ status: 'ready', value });
    }, cause => { if (current()) setSources({ status: 'failed', value: null, error: message(cause) }); });
    return () => controller.abort();
  }, [open, botId, item.id, item.revision, item.paragraphs?.length, owner]);
  const changed = (action?: 'forget') => {
    if (action !== 'forget') { onChanged(); return; }
    setLeaving(true);
    setTimeout(onForgotten, documentMotionLevel() === 'full' ? springTiming('glide').duration : 0);
  };
  return <article ref={ref} className={'bot-memory ' + (flash ?? '')} data-open={open} data-inactive={item.inactive || undefined} data-leaving={leaving || undefined}>
    <BotMemoryEntry item={item} actions={actions} open={open} toggle={onToggle} changed={changed}
      label={memorySourceLabel(item.sourceKind, t)} openParagraph={pointer => openParagraph(model, pointer)}
      source={sources?.status === 'failed' ? <p role="alert">{sources.error}</p> : sources?.status === 'ready' && sources.value.map((source, index) =>
        <div className="bot-source" key={source.span.id + ':' + index}>
          <button type="button" className="text-primary hover:underline" disabled={source.status === 'unavailable'} onClick={() =>
            openParagraph(model, { ...source.span, firstId: source.span.id, lastId: source.span.id })}>{t('bot.memory.openSource')}</button>
          {source.status === 'available' && source.text && <q className="text-muted-foreground">{source.text}</q>}
          {source.status === 'changed' && <span>{t('bot.memory.sourceChanged')}</span>}
          {source.status === 'unavailable' && <span>{t('settings.bots.memory.sourceUnavailable')}</span>}
        </div>)} />
  </article>;
}

/** Whole paragraphs with their sources; editing is one user write (§5.5). */
export function BotMemoryPane() {
  const { t } = useI18n();
  const model = useBotPanel();
  const [selected, setSelected] = React.useState<'bot' | 'user' | 'session'>('bot');
  const target = React.useMemo(() => memoryFocusTarget(model.focus?.tab === 'memory' ? model.focus.id : undefined), [model.focus]);
  const threadId = model.session?.identity.threadId ?? (typeof target?.owner === 'object' ? target.owner.threadId : undefined);
  React.useEffect(() => {
    if (target) setSelected(typeof target.owner === 'object' ? 'session' : target.owner);
  }, [target]);
  const owner = React.useMemo<BotMemoryOwner>(() =>
    selected === 'session' && threadId ? { threadId } : selected === 'user' ? 'user' : 'bot', [selected, threadId]);
  return <>
    <BotSegment<'bot' | 'user' | 'session'> label={t('bot.tab.memory')} value={typeof owner === 'object' ? 'session' : owner} onChange={setSelected}
      options={[{ value: 'bot', label: t('chat.context.owner.bot') }, { value: 'user', label: t('chat.context.owner.user') },
        ...(threadId ? [{ value: 'session' as const, label: t('chat.context.owner.session') }] : [])]} />
    {threadId && selected === 'session' && <details className="mx-2 my-2 text-sm">
      <summary className="cursor-pointer">{t('bot.memory.settings.title')}</summary>
      <BotMemorySettings botId={model.bot.id} threadId={threadId} />
    </details>}
    <MemoryList key={JSON.stringify([model.bot.id, owner])} owner={owner} />
  </>;
}

function MemoryList({ owner }: { owner: BotMemoryOwner }) {
  const { t } = useI18n();
  const model = useBotPanel();
  const scope = useBotLayout(state => state.memoryScope);
  const setScope = useBotLayout(state => state.setMemoryScope);
  const [search, setSearch] = React.useState('');
  const [openId, setOpenId] = React.useState<number | null>(null);
  const [read, setRead] = React.useState<BotRead<BotMemoryItem[]>>({ status: 'loading', value: null });
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0);
  const [report, setReport] = React.useState<BotMemoryReport>();
  const botId = model.bot.id;
  const endpointGeneration = getRuntimeEndpointGeneration();
  React.useEffect(() => owner === 'bot' ? undefined : subscribeVarinEvents(event => {
    if (event.type === 'harness-knowledge-changed' && (owner === 'user'
      ? event.scope === 'user' : event.scope === 'session' && event.workspaceId === owner.threadId)) refresh();
  }), [owner]);
  const focus = model.focus?.tab === 'memory' ? model.focus.id : undefined;
  const targetId = memoryFocusTarget(focus)?.id;
  const addressed = targetId !== undefined && memoryFocusId(owner, targetId) === focus ? targetId : undefined;
  const sharedRevision = model.facts.memory.status === 'ready' ? model.facts.memory.value : null;
  React.useEffect(() => {
    const controller = new AbortController();
    void readBotMemoryReport(botId, owner, controller.signal).then(value => {
      if (!controller.signal.aborted) setReport(value);
    }, () => {});
    return () => controller.abort();
  }, [botId, owner, revision, sharedRevision, endpointGeneration]);
  React.useEffect(() => {
    const controller = new AbortController();
    const host = getRuntimeEndpointGeneration();
    setRead(current => ({ status: 'loading', value: current.value }));
    void listBotMemory(botId, controller.signal, scope === 'archived' || addressed !== undefined, owner).then(value => {
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setRead({ status: 'ready', value });
    }, cause => {
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setRead(current => ({ status: 'failed', value: current.value, error: message(cause) }));
    });
    return () => controller.abort();
  }, [botId, scope, revision, sharedRevision, owner, endpointGeneration, addressed]);
  React.useEffect(() => {
    if (addressed !== undefined) { setOpenId(addressed); setSearch(''); }
  }, [addressed, model.focus?.token]);
  const query = search.trim().toLocaleLowerCase();
  const items = (read.value ?? []).filter(item => (scope === 'archived' ? item.inactive : !item.inactive) || item.id === addressed).filter(item => !query || `${item.content} ${item.trigger}`.toLocaleLowerCase().includes(query))
    .sort((a, b) => Number(Boolean(a.inactive)) - Number(Boolean(b.inactive)) || b.createdAt - a.createdAt);
  const changed = () => { refresh(); model.facts.refreshMemory(); };
  return <>
    <label className="mx-1 mt-1 flex h-[34px] items-center gap-2 rounded-[9px] bg-[var(--surface-muted,var(--interactive-hover))] px-3 text-[13px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]">
      <Icon name="search" className="size-3.5 shrink-0" />
      <input value={search} onChange={event => setSearch(event.target.value)} placeholder={t('settings.bots.memory.search')} aria-label={t('settings.bots.memory.search')}
        className="min-w-0 flex-1 border-0 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
    </label>
    <div className="bot-pane-bar">
      <BotSegment label={t('bot.tab.memory')} value={scope} onChange={setScope}
        options={[{ value: 'current', label: t('bot.memory.current') }, { value: 'archived', label: t('bot.memory.archived') }]} />
    </div>
    {report && <MemoryOrganizationReport report={report} openParagraph={pointer => openParagraph(model, pointer)} />}
    {read.status === 'failed' ? <div role="alert" className="mx-2 my-2 flex gap-2 typography-meta text-destructive">
      <span className="min-w-0 flex-1 break-words">{read.error}</span>
      <button type="button" className="shrink-0 text-foreground hover:underline" onClick={refresh}>{t('settings.harness.retry')}</button>
    </div> : null}
    {read.status === 'loading' && !read.value ? <p role="status" className="px-4 py-6 text-center typography-meta text-muted-foreground">{t('common.loading')}</p> : null}
    {read.value && read.value.length === 0 ? <p className="px-4 py-7 text-center text-[13px] text-muted-foreground">{t(owner === 'bot' ? 'settings.bots.memory.empty' : 'assistant.memory.empty')}</p> : null}
    {read.value && read.value.length > 0 && !items.length ? <p className="px-4 py-7 text-center text-[13px] text-muted-foreground">{t('bot.memory.noMatch')}</p> : null}
    <div className="relative mt-1">
      {items.map(item => <MemoryItem key={`${item.id}:${item.revision}`} item={item} owner={owner} open={openId === item.id}
        onToggle={() => setOpenId(current => current === item.id ? null : item.id)}
        onChanged={changed}
        onForgotten={() => { setRead(current => current.value ? { ...current, value: current.value.filter(value => value.id !== item.id) } as BotRead<BotMemoryItem[]> : current); changed(); }} />)}
    </div>
  </>;
}
