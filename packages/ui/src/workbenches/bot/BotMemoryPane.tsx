import React from 'react';
import { getRuntimeEndpointGeneration, type BotMemoryOwner, type BotMemoryItem, type BotMemoryReport, type BotMemoryForgetPreview } from '@varin/application-client';
import type { MemorySourceExcerpt } from '@varin/protocol';
import { Icon } from '@/components/icon/Icon';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { getCurrentIntlLocale, useI18n } from '@/lib/i18n';
import { documentMotionLevel } from '@/lib/motion/preference';
import { listBotMemory, readBotMemoryHistory, readBotMemorySource, updateBotMemory, readBotMemoryReport, readBotForgetPreview, restoreBotMemory, clearBotMemoryHistory } from '@/lib/bots';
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
import { ForgetMessageSelection, MemoryOrganizationReport } from './MemoryOrganizationReport';
import { useConversationTreeStore } from '@/stores/useConversationTreeStore';
import { threadComposerKey, threadHostKey } from '@/stores/useThreadStore';
import type { BotMemoryParagraph } from '@varin/application-client';

const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
function openParagraph(model: ReturnType<typeof useBotPanel>, pointer: BotMemoryParagraph) {
  const target = { runtime: 'agent' as const, threadId: pointer.threadId, branchId: pointer.branchId };
  useConversationTreeStore.getState().request(threadComposerKey(threadHostKey(), target),
    { kind: 'reveal', entryId: pointer.firstId, runId: '' });
  if (model.sessions.some(session => session.identity.threadId === pointer.threadId)) model.openSession(target);
  else model.openWork(target);
}
type Detail = { sources: BotRead<MemorySourceExcerpt[]>; history: BotRead<BotMemoryItem[]> };

function MemoryItem({ item, owner, open, conflicted, onToggle, onChanged, onForgotten }: {
  item: BotMemoryItem;
  owner: BotMemoryOwner;
  open: boolean;
  conflicted: boolean;
  onToggle(): void;
  onChanged(): void;
  onForgotten(): void;
}) {
  const { t } = useI18n();
  const model = useBotPanel();
  const locale = getCurrentIntlLocale();
  const [detail, setDetail] = React.useState<Detail | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(item.content);
  const [confirming, setConfirming] = React.useState(false);
  const [preview, setPreview] = React.useState<BotMemoryForgetPreview>();
  const [selectedMessages, setSelectedMessages] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [leaving, setLeaving] = React.useState(false);
  const focused = model.focus?.tab === 'memory' && model.focus.id === memoryFocusId(owner, item.id);
  const flash = useFlash(focused, model.focus?.token);
  const ref = React.useRef<HTMLElement>(null);
  useScrollIntoFocus(ref, focused, model.focus?.token);

  React.useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    const host = getRuntimeEndpointGeneration();
    setDetail({ sources: { status: 'loading', value: null }, history: { status: 'loading', value: null } });
    const settle = <K extends keyof Detail>(key: K, read: Detail[K]) => {
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setDetail(current => current ? { ...current, [key]: read } : current);
    };
    void (item.paragraphs?.length ? Promise.resolve([]) : readBotMemorySource(model.bot.id, item.id, controller.signal, owner)).then(value => settle('sources', { status: 'ready', value }), cause => settle('sources', { status: 'failed', value: null, error: message(cause) }));
    void readBotMemoryHistory(model.bot.id, item.id, controller.signal, owner).then(value => settle('history', { status: 'ready', value }), cause => settle('history', { status: 'failed', value: null, error: message(cause) }));
    return () => controller.abort();
  }, [open, model.bot.id, item.id, item.revision, owner]);
  React.useEffect(() => { if (!open) { setEditing(false); setConfirming(false); setError(null); } }, [open]);

  const act = async (operation: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await operation(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  };
  const forget = () => act(async () => {
    await updateBotMemory(model.bot.id, item, 'forget', undefined, owner, preview ? selectedMessages : undefined);
    setLeaving(true);
    const glide = springTiming('glide');
    setTimeout(onForgotten, documentMotionLevel() === 'full' ? glide.duration : 0);
  });
  const sessionOf = (threadId: string) => model.sessions.find(session => session.identity.threadId === threadId);

  return <article ref={ref} className={`bot-memory ${flash ?? ''}`} data-open={open} data-inactive={item.inactive || undefined} data-leaving={leaving || undefined}>
    <div>
      {editing ? <div className="space-y-2">
        <Textarea value={draft} onChange={event => setDraft(event.target.value)} rows={4} aria-label={t('bot.memory.edit')} autoFocus />
        <div className="flex gap-1.5">
          <Button size="sm" disabled={busy || !draft.trim() || draft === item.content} onClick={() => { void act(async () => { await updateBotMemory(model.bot.id, item, 'correct', draft, owner); setEditing(false); onChanged(); }); }}>{t('settings.bots.save')}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setDraft(item.content); }}>{t('settings.common.actions.cancel')}</Button>
        </div>
      </div> : <button type="button" className="flex w-full flex-col gap-1.5 text-left" aria-expanded={open} onClick={onToggle}>
        <p className="m-0 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">{item.content}</p>
        <span className="bot-memory-meta">
          <span>{new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(item.revisedAt ?? item.formedAt ?? item.createdAt)}</span>
          <span>· {item.origin === 'user' ? t('bot.memory.userEdited') : memorySourceLabel(item.sourceKind, t)}</span>
          {item.inactive ? <span className="bot-tag">{t('bot.memory.obsolete')}</span> : null}
          {conflicted && <span className="bot-tag">{t('bot.memory.organization.conflict')}</span>}
        </span>
      </button>}
      <div className="bot-fold" data-open={open && !editing}>
        <div>
          <div className="flex flex-col gap-2.5 pt-2.5">
            {item.maintenanceReason ? <p className="m-0 text-[12px] text-muted-foreground">{item.maintenanceReason}</p> : null}
            {detail?.sources.status === 'loading' ? <p role="status" className="typography-meta text-muted-foreground">{t('common.loading')}</p> : null}
            {detail?.sources.status === 'failed' ? <p role="alert" className="typography-meta text-destructive">{detail.sources.error}</p> : null}
            {detail?.sources.status === 'ready' && detail.sources.value.length === 0 && !item.paragraphs?.length ? <p className="typography-meta text-muted-foreground">{t('settings.bots.memory.noSource')}</p> : null}
            {detail?.sources.status === 'ready' && detail.sources.value.length ? <>
              <span className="text-[12px] text-muted-foreground">{t('bot.memory.sources')}</span>
              {detail.sources.value.map((source, index) => {
                const session = sessionOf(source.span.threadId);
                const target = { runtime: 'agent' as const, threadId: source.span.threadId, branchId: source.span.branchId };
                return <div key={`${source.span.id}:${index}`} className="bot-source">
                  <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                    <span className="min-w-0 truncate">{session ? model.sessionTitle(session.identity.threadId) : source.span.threadId}</span>
                    {source.status !== 'unavailable' ? <button type="button" className="ml-auto shrink-0 text-[12px] text-primary hover:underline" onClick={() => session ? model.openSession(target) : model.openWork(target)}>{t('bot.memory.openSource')}</button> : null}
                  </span>
                  {source.status === 'available' && source.text ? <q className="text-[13px] leading-relaxed text-muted-foreground">{source.text}</q> : null}
                  {source.status === 'changed' ? <span className="text-[12.5px] text-muted-foreground">{t('bot.memory.sourceChanged')}</span> : null}
                  {source.status === 'unavailable' ? <span className="text-[12.5px] text-muted-foreground">{t('settings.bots.memory.sourceUnavailable')}</span> : null}
                </div>;
              })}
            </> : null}
            {item.paragraphs?.map(pointer => <button type="button" key={`${pointer.branchId}:${pointer.firstId}`}
              className="self-start text-sm text-primary hover:underline" onClick={() => openParagraph(model, pointer)}>{t('bot.memory.openSource')}</button>)}
            {detail?.history.status === 'ready' && detail.history.value.length > 1 ? <div className="space-y-1">
              <span className="text-[12px] text-muted-foreground">{t('settings.bots.memory.history')}</span>
              {detail.history.value.filter(row => row.id !== item.id).map(row => <p key={row.id} className="m-0 border-l-2 border-border pl-2.5 text-[12px] text-muted-foreground">
                <time dateTime={new Date(row.createdAt).toISOString()}>{new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(row.createdAt)}</time> · {row.content}
                {!item.inactive && row.inactive ? <button type="button" className="ml-2 text-primary hover:underline" disabled={busy} onClick={() => { void act(async () => { await restoreBotMemory(model.bot.id, item, row, owner); onChanged(); }); }}>{t('bot.memory.restore')}</button> : null}
                {row.inactive ? <button type="button" className="ml-2 hover:text-foreground" disabled={busy} onClick={() => { void act(async () => { await clearBotMemoryHistory(model.bot.id, [row.id], owner); setDetail(current => current?.history.status === 'ready' ? { ...current, history: { status: 'ready', value: current.history.value.filter(value => value.id !== row.id) } } : current); onChanged(); }); }}>{t('bot.memory.clearHistory')}</button> : null}
              </p>)}
            </div> : null}
            {detail?.history.status === 'failed' ? <p role="alert" className="typography-meta text-destructive">{detail.history.error}</p> : null}
            {error ? <p role="alert" className="typography-meta text-destructive">{error}</p> : null}
            {confirming ? <div className="space-y-2">
              <p className="m-0 text-[12.5px] leading-relaxed text-muted-foreground">{t('bot.memory.forgetConfirm')}</p>
              {preview && <ForgetMessageSelection preview={preview} selected={selectedMessages} onChange={setSelectedMessages} />}
              <div className="flex gap-1.5">
                <Button size="sm" variant="destructive" disabled={busy || !!item.paragraphs?.length && !preview} onClick={() => { void forget(); }}>{t('bot.memory.forgetConfirmAction')}</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>{t('settings.common.actions.cancel')}</Button>
              </div>
            </div> : <div className="flex flex-wrap gap-1.5">
              {!item.inactive ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { setDraft(item.content); setEditing(true); }}><Icon name="edit" className="size-3.5" />{t('bot.memory.edit')}</Button> : null}
              {item.inactive ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { void act(async () => { await restoreBotMemory(model.bot.id, item, item, owner); onChanged(); }); }}>{t('bot.memory.restore')}</Button> : null}
              {!item.inactive ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { void act(async () => { await updateBotMemory(model.bot.id, item, 'archive', undefined, owner); onChanged(); }); }}>{t('bot.memory.obsolete')}</Button> : null}
              <Button size="sm" variant="outline" className="text-destructive" disabled={busy} onClick={() => {
                setPreview(undefined); setConfirming(true);
                void act(async () => {
                  const value = await readBotForgetPreview(model.bot.id, item.id, owner);
                  if (value && value.revision !== item.revision) throw new Error(t('bot.memory.changed'));
                  setPreview(value); setSelectedMessages(value?.selected ?? []);
                });
              }}>{t('bot.memory.forget')}</Button>
            </div>}
          </div>
        </div>
      </div>
    </div>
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
    void listBotMemory(botId, controller.signal, scope === 'all' || addressed !== undefined, owner).then(value => {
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
  const items = (read.value ?? []).filter(item => (scope === 'all' ? item.inactive : !item.inactive) || item.id === addressed).filter(item => !query || `${item.content} ${item.trigger}`.toLocaleLowerCase().includes(query))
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
        options={[{ value: 'current', label: t('bot.memory.current') }, { value: 'all', label: t('bot.memory.archived') }]} />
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
        conflicted={!item.inactive && (report?.records.some(row => row.conflicts.includes(item.id)) ?? false)}
        onToggle={() => setOpenId(current => current === item.id ? null : item.id)}
        onChanged={changed}
        onForgotten={() => { setRead(current => current.value ? { ...current, value: current.value.filter(value => value.id !== item.id) } as BotRead<BotMemoryItem[]> : current); changed(); }} />)}
    </div>
  </>;
}
