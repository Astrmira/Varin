import React from 'react';
import { LegendList } from '@legendapp/list/react';
import { createExternalAgentsHttpAPI, getRuntimeEndpointGeneration, presentExternalTool, projectPathKey, subscribeRuntimeEndpointChanged,
  harnessReplyText, type ExternalNativeHistorySelection, type ExternalNativeHistoryPage, type ExternalNativeJoinInput,
  type ExternalNativeSession, type ThreadSourceTargets } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Icon } from '@/components/icon/Icon';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { useI18n } from '@/lib/i18n';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { openExternalConversationFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import { useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { HarnessIcon } from './HarnessIcon';
import { ExternalObservedContent } from './ExternalObservedContent';
import { ExternalObservedImages } from './ExternalObservedImages';
import { useExternalSessionScan, type ScannedAgent } from './useExternalSessionScan';

type Row = { agent: ScannedAgent; session: ExternalNativeSession };
type Receipt = { row: Row; status: 'added' | 'existing' | 'failed'; error?: string };
type BatchProgress = { processed: number; total: number; title: string };
type ListEntry = { kind: 'directory'; key: string; cwd: string; project?: ExternalNativeSession['project'] }
  | { kind: 'session'; key: string; row: Row };
const deviceKey = (owner?: SourceResourceOwner) => owner?.kind === 'managed_host' ? JSON.stringify(owner) : 'local';
const resumable = (session: ExternalNativeSession) => session.canResume !== false && session.state !== 'active';

export default function ExternalSessionBrowser({ selection, resourceOwner, cwd, open, onOpenChange, onClosed }: {
  selection?: ExternalNativeHistorySelection; resourceOwner?: SourceResourceOwner; cwd?: string;
  open: boolean; onOpenChange(open: boolean): void; onClosed?(): void;
}) {
  const { t } = useI18n();
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={value => { if (!value) onClosed?.(); }}>
    <DialogContent className="max-h-[90dvh] max-w-3xl gap-3 overflow-y-auto">
      <DialogTitle>{t('external.scan.title')}</DialogTitle>
      <DialogDescription>{t('external.scan.description')}</DialogDescription>
      <SessionDevice key={generation} generation={generation} owner={selection?.resourceOwner ?? resourceOwner}
        preferred={selection?.configurationId} cwd={cwd} open={open} close={() => onOpenChange(false)} />
    </DialogContent>
  </Dialog>;
}

function SessionDevice({ generation, owner: initialOwner, preferred, cwd, open, close }: {
  generation: number; owner?: SourceResourceOwner; preferred?: string; cwd?: string; open: boolean; close(): void;
}) {
  const { t } = useI18n();
  const sources = React.useContext(RuntimeAPIContext)?.threads?.sources;
  const [targets, setTargets] = React.useState<ThreadSourceTargets>();
  const [owner, setOwner] = React.useState(initialOwner);
  React.useEffect(() => {
    if (!open || !sources) return;
    const controller = new AbortController();
    void sources.list(null, controller.signal).then(value => {
      if (!controller.signal.aborted) setTargets(value);
    }, () => {});
    return () => controller.abort();
  }, [open, sources]);
  const remote = (targets?.targets ?? []).filter(target => target.resourceOwner.kind === 'managed_host');
  const key = deviceKey(owner), initial = key === deviceKey(initialOwner);
  const renderDevice = (disabled: boolean) => <Select value={key} disabled={disabled} onValueChange={value => {
    setOwner(value === 'local' ? undefined : remote.find(target => deviceKey(target.resourceOwner) === value)?.resourceOwner ?? initialOwner);
  }}>
    <SelectTrigger size="settings" className="w-full min-w-0" aria-label={t('external.executionDevice')}><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem value="local">{t('external.currentDevice')}</SelectItem>
      {owner?.kind === 'managed_host' && !remote.some(target => deviceKey(target.resourceOwner) === key) && <SelectItem value={key}>{owner.hostId}</SelectItem>}
      {remote.map(target => <SelectItem key={deviceKey(target.resourceOwner)} value={deviceKey(target.resourceOwner)}>{target.label}</SelectItem>)}
    </SelectContent>
  </Select>;
  return <SessionBrowserBody key={key} generation={generation} owner={owner} preferred={initial ? preferred : undefined}
    cwd={initial ? cwd : undefined} renderDevice={renderDevice} open={open} close={close} />;
}

function SessionBrowserBody({ generation, owner, preferred, cwd, renderDevice, open, close }: {
  generation: number; owner?: SourceResourceOwner; preferred?: string; cwd?: string; renderDevice(disabled: boolean): React.ReactNode; open: boolean; close(): void;
}) {
  const { t } = useI18n();
  const api = React.useMemo(() => createExternalAgentsHttpAPI(generation), [generation]);
  const { directory, retryDirectory, state, scan, cancel, reset, updateSession } = useExternalSessionScan(api, generation, owner, open);
  const { agents, error: scanError } = state;
  const running = state.status === 'scanning';
  const [agentChoice, setAgentChoice] = React.useState(preferred ? `agent:${preferred}` : '');
  const scope = agentChoice === 'all' ? 'all' : directory?.agents.find(agent => agentChoice === `agent:${agent.id}`);
  const [resultAgent, setResultAgent] = React.useState('all');
  const [search, setSearch] = React.useState('');
  const [age, setAge] = React.useState('all');
  const [directoryOnly, setDirectoryOnly] = React.useState(false);
  const [checked, setChecked] = React.useState<Set<string>>(new Set());
  const [preview, setPreview] = React.useState<Row>();
  const [history, setHistory] = React.useState<ExternalNativeHistoryPage>();
  const [renameDraft, setRenameDraft] = React.useState<string>();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [batch, setBatch] = React.useState<BatchProgress>();
  const [receipts, setReceipts] = React.useState<Map<string, Receipt>>(new Map());
  const [confirm, setConfirm] = React.useState<{ kind: 'batch' | 'continue'; rows: Row[] }>();
  const pending = React.useRef<AbortController | undefined>(undefined);
  const adoptionKeys = React.useRef(new Map<string, string>());
  const copyKeys = React.useRef(new Map<string, string>());
  const rowFocus = React.useRef<HTMLButtonElement | undefined>(undefined);
  const historyViewport = React.useRef<HTMLDivElement>(null);
  const historyAnchor = React.useRef<{ top: number; height: number } | 'end' | undefined>(undefined);
  const selectionState = React.useMemo(() => ({ checked, loading }), [checked, loading]);
  const sameHost = () => generation === getRuntimeEndpointGeneration();
  React.useLayoutEffect(() => {
    const view = historyViewport.current, anchor = historyAnchor.current;
    if (!history || !view || anchor === undefined) return;
    historyAnchor.current = undefined;
    view.scrollTop = anchor === 'end' ? view.scrollHeight : anchor.top + view.scrollHeight - anchor.height;
  }, [history]);
  React.useEffect(() => {
    if (!open) pending.current?.abort();
    return () => pending.current?.abort();
  }, [open]);

  const rows = React.useMemo(() => agents.flatMap(({ agent, result }) => result?.sessions.map(session => ({ agent, session })) ?? []), [agents]);
  const resultAgents = agents.filter(row => row.result?.sessions.length);
  const resultFilter = resultAgents.some(row => resultAgent === `agent:${row.agent.id}`) ? resultAgent : 'all';
  const chosen = rows.filter(row => checked.has(row.session.reference) && resumable(row.session) && !row.session.conversationId);
  const entries = React.useMemo((): ListEntry[] => {
    const query = search.trim().toLocaleLowerCase();
    const earliest = age === 'all' ? undefined : Date.now() - Number(age) * 86400_000;
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const { session, agent } = row;
      const folder = projectPathKey(session.cwd);
      if (resultFilter !== 'all' && resultFilter !== `agent:${agent.id}` || directoryOnly && cwd && folder !== projectPathKey(cwd) ||
          earliest !== undefined && (session.updatedAt ?? 0) < earliest ||
          query && ![session.title, session.cwd, session.project?.label, agent.name].some(value => value?.toLocaleLowerCase().includes(query))) continue;
      const siblings = groups.get(folder);
      if (siblings) siblings.push(row); else groups.set(folder, [row]);
    }
    const recent = (left: Row, right: Row) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0);
    return [...groups].map(([key, values]) => ({ key, values: values.sort(recent) })).sort((a, b) => recent(a.values[0]!, b.values[0]!) || a.key.localeCompare(b.key))
      .flatMap(({ key, values }) => [{ kind: 'directory' as const, key: `directory:${key}`, cwd: values[0]!.session.cwd, project: values[0]!.session.project },
        ...values.map(row => ({ kind: 'session' as const, key: row.session.reference, row }))]);
  }, [age, cwd, directoryOnly, resultFilter, rows, search]);

  const request = (row: Row) => ({ configurationId: row.agent.id, reference: row.session.reference, ...(owner ? { resourceOwner: owner } : {}) });
  const operation = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (pending.current && !pending.current.signal.aborted || !sameHost()) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true); setError(undefined);
    try { await work(controller.signal); }
    catch (failure) { if (!controller.signal.aborted && sameHost()) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (pending.current === controller) { pending.current = undefined; if (!controller.signal.aborted && sameHost()) setLoading(false); } }
  };
  const showHistory = (row: Row, cursor?: string) => operation(async signal => {
    if (!cursor) { setPreview(row); setHistory(undefined); }
    const page = await api.nativeHistory({ ...request(row), ...(cursor ? { cursor } : {}) }, signal);
    if (signal.aborted || !sameHost()) return;
    updateSession(row.agent.id, row.session.reference, { ...page.session, reference: row.session.reference,
      conversationId: page.session.conversationId, previouslyDeleted: page.session.previouslyDeleted });
    const view = historyViewport.current;
    historyAnchor.current = cursor && view ? { top: view.scrollTop, height: view.scrollHeight } : 'end';
    setHistory(previous => ({ ...page, turns: cursor && previous
      ? [...new Map([...page.turns, ...previous.turns].map(turn => [turn.nativeId, turn])).values()] : page.turns }));
  });
  const joinInput = (row: Row, rejoinDeleted: boolean): ExternalNativeJoinInput => {
    const ref = row.session.reference;
    const key = adoptionKeys.current.get(ref) ?? crypto.randomUUID();
    adoptionKeys.current.set(ref, key);
    return { configurationId: row.agent.id, reference: ref, key, ...(rejoinDeleted && row.session.previouslyDeleted ? { rejoinDeleted: true } : {}) };
  };
  const joined = (row: Row, id: string) => {
    adoptionKeys.current.delete(row.session.reference);
    updateSession(row.agent.id, row.session.reference, { conversationId: id, previouslyDeleted: undefined });
  };
  const continueSession = (row: Row, rejoinDeleted = false) => operation(async signal => {
    let id = row.session.conversationId;
    const historyImported = !id;
    if (!id) {
      const result = await api.joinNativeSession({ ...joinInput(row, rejoinDeleted), ...(owner ? { resourceOwner: owner } : {}) }, signal);
      if (signal.aborted || !sameHost()) return;
      id = result.id;
      joined(row, id);
    }
    if (!signal.aborted && sameHost()) {
      await openExternalConversationFromNavigation(id, { historyImported });
      close();
    }
  });
  const addBatch = (selected: Row[], rejoinDeleted = false) => operation(async signal => {
    const first = selected[0];
    if (!first) return;
    const requests = selected.map(row => joinInput(row, rejoinDeleted));
    const pendingRows = new Map(requests.map((item, index) => [item.key, selected[index]!]));
    setBatch({ processed: 0, total: selected.length, title: first.session.title });
    try {
      await api.joinNativeSessions({ sessions: requests, ...(owner ? { resourceOwner: owner } : {}) }, result => {
        if (signal.aborted || !sameHost()) return;
        const row = pendingRows.get(result.key);
        if (!row) return;
        pendingRows.delete(result.key);
        const ref = row.session.reference;
        const receipt: Receipt = 'error' in result ? { row, status: 'failed', error: result.error } : { row, status: result.adoptionStatus };
        setReceipts(old => new Map(old).set(ref, receipt));
        if ('id' in result) {
          joined(row, result.id);
          setChecked(old => { const next = new Set(old); next.delete(ref); return next; });
        }
        setBatch({ processed: selected.length - pendingRows.size, total: selected.length,
          title: pendingRows.values().next().value?.session.title ?? row.session.title });
      }, signal);
    } finally {
      if (!signal.aborted && sameHost()) {
        if (pendingRows.size < selected.length) void useExternalAgentStore.getState().refresh();
        setBatch(undefined);
      }
    }
  });
  const openOrConfirm = (row: Row) => {
    if (!row.session.conversationId && row.session.previouslyDeleted) setConfirm({ kind: 'continue', rows: [row] });
    else void continueSession(row);
  };
  const copySession = (row: Row, checkpoint?: string) => operation(async signal => {
    const id = JSON.stringify([row.session.reference, checkpoint]);
    const key = copyKeys.current.get(id) ?? crypto.randomUUID();
    copyKeys.current.set(id, key);
    const result = await api.copyNativeSession({ ...request(row), key, ...(checkpoint ? { checkpoint } : {}) }, signal);
    copyKeys.current.delete(id);
    if (!signal.aborted && sameHost()) { await openExternalConversationFromNavigation(result.id, { historyImported: true }); close(); }
  });
  const rename = (row: Row, title: string) => operation(async signal => {
    const session = await api.renameNativeSession({ ...request(row), title }, signal);
    if (signal.aborted || !sameHost()) return;
    updateSession(row.agent.id, row.session.reference, session);
    setPreview({ agent: row.agent, session });
    setHistory(current => current && { ...current, session });
    setRenameDraft(undefined);
  });
  const session = preview && (rows.find(row => row.session.reference === preview.session.reference)?.session ?? history?.session ?? preview.session);
  const viewed = preview && session ? { agent: preview.agent, session: { ...session,
    ...(history?.session.forkAtTurn ? { forkAtTurn: true } : {}) } } : undefined;
  const canCopy = viewed && (viewed.session.fork || viewed.session.forkAtTurn) && viewed.session.state !== 'active';
  const scanLabel = t(state.status === 'idle' ? 'external.scan.start' : 'external.scan.rescan');
  const scanned = state.status === 'done' && !scanError && (!agents.length || agents.some(agent => agent.status === 'done'));

  return <>
    <section hidden={Boolean(viewed)} className="min-w-0 space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto]">
        {renderDevice(loading || running)}
        <Select value={scope ? agentChoice : ''} disabled={!directory?.agents.length || loading || running} onValueChange={value => {
          setAgentChoice(value); reset(); setResultAgent('all');
          setChecked(new Set()); setReceipts(new Map()); setError(undefined);
        }}>
          <SelectTrigger size="settings" className="w-full min-w-0" aria-label={t('external.scan.agent')}>
            <SelectValue>{() => scope === 'all' ? t('external.scan.allAgents') : scope?.name ?? t(directory ? 'external.scan.chooseAgent' : 'common.loading')}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {directory?.agents.map(agent => <SelectItem key={agent.id} value={`agent:${agent.id}`}>{agent.name}</SelectItem>)}
            <SelectItem value="all">{t('external.scan.allAgents')}</SelectItem>
          </SelectContent>
        </Select>
        <Button variant={running || state.status !== 'idle' ? 'outline' : 'default'} size="sm" className="col-span-2 sm:col-span-1"
          disabled={!scope || loading} onClick={running ? cancel : () => {
            if (scope) { setError(undefined); void scan(scope); }
          }}>
          {!running && <Icon name="search" className="size-4" />}
          {running ? t('external.scan.cancel') : scanLabel}
        </Button>
      </div>
      {directory?.error ? <div className="flex items-center justify-between gap-2">
        <p role="alert" className="min-w-0 break-words typography-meta text-destructive">{directory.error}</p>
        <Button size="sm" variant="outline" onClick={retryDirectory}>{t('common.retry')}</Button>
      </div> : directory?.agents.length === 0 && <p className="typography-meta text-muted-foreground">{t('external.scan.noAgents')}</p>}
      {running && agents.length === 0 && <p role="status" className="typography-meta text-muted-foreground">{t('external.scan.scanning')}</p>}
      {state.status === 'cancelled' && !agents.length && <p role="status" className="typography-meta text-muted-foreground">{t('external.scan.cancelled')}</p>}
      {!!agents.length && <ul aria-label={t('external.scan.progress')} className="flex max-h-28 flex-wrap gap-x-3 gap-y-1 overflow-y-auto typography-meta text-muted-foreground">
        {agents.map(row => <li key={row.agent.id} className="flex min-w-0 flex-wrap items-center gap-1">
          <HarnessIcon configurationId={row.agent.id} harness={row.agent.harness} profileId={row.agent.profileId} className="size-4 shrink-0" />
          <span>{row.agent.name} · {row.status === 'done' ? row.result?.sessions.length : t(`external.scan.${row.status}`)}</span>
          {!!row.result?.unavailableCount && <span>{t('external.scan.unavailableCount', { count: row.result.unavailableCount })}</span>}
          {row.error && <span className="min-w-0 break-words text-destructive">{row.error}</span>}
        </li>)}
      </ul>}
      {scanError && <p role="alert" className="typography-meta text-destructive">{scanError}</p>}
      {!!rows.length && <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
        <Input className="h-8 min-w-32 flex-1" aria-label={t('external.history.search')} placeholder={t('external.history.search')}
          value={search} onChange={event => setSearch(event.target.value)} />
        {resultAgents.length > 1 && <Select value={resultFilter} onValueChange={setResultAgent}>
          <SelectTrigger size="settings" className="min-w-28" aria-label={t('external.scan.filterAgent')}><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">{t('external.scan.allAgents')}</SelectItem>
            {resultAgents.map(({ agent }) => <SelectItem key={agent.id} value={`agent:${agent.id}`}>{agent.name}</SelectItem>)}</SelectContent>
        </Select>}
        <Select value={age} onValueChange={setAge}>
          <SelectTrigger size="settings" className="min-w-28" aria-label={t('external.scan.time')}><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">{t('external.scan.allDates')}</SelectItem><SelectItem value="7">{t('external.scan.week')}</SelectItem><SelectItem value="30">{t('external.scan.month')}</SelectItem></SelectContent>
        </Select>
        {cwd && <label className="flex items-center gap-2 typography-meta text-muted-foreground"><input type="checkbox" checked={directoryOnly}
          onChange={event => setDirectoryOnly(event.target.checked)} />{t('external.history.projectOnly')}</label>}
      </div>}
      {entries.length > 0 ? <LegendList className="h-[min(43dvh,28rem)] min-h-24" data={entries} extraData={selectionState} keyExtractor={item => item.key} estimatedItemSize={53}
        renderItem={({ item }) => item.kind === 'directory' ? <div className="border-b border-border/50 px-2 pb-1 pt-3 typography-meta">
          {item.project && <span className="mr-2 font-medium text-foreground">{item.project.label}</span>}
          <span className="break-all text-muted-foreground" title={item.cwd}>{item.cwd}</span>
        </div> : <SessionRow row={item.row} checked={checked.has(item.key)} disabled={loading}
          onChecked={value => setChecked(old => { const next = new Set(old); if (value) next.add(item.key); else next.delete(item.key); return next; })}
          onPreview={button => { rowFocus.current = button; void showHistory(item.row); }} onOpen={() => openOrConfirm(item.row)} />} />
        : !running && (scanned || rows.length > 0) && <p className="rounded-lg bg-muted/50 p-3 typography-meta text-muted-foreground">{t(rows.length ? 'external.scan.noMatches' : 'external.history.empty')}</p>}
      {batch ? <BatchJoinProgress progress={batch} /> : !!rows.length && <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
        <span className="typography-meta text-muted-foreground">{t('external.scan.selected', { count: chosen.length })}</span>
        <Button size="sm" disabled={!chosen.length || loading || running} onClick={() => {
          if (chosen.some(row => row.session.previouslyDeleted)) setConfirm({ kind: 'batch', rows: chosen });
          else void addBatch(chosen);
        }}>{t('external.scan.addSelected')}</Button>
      </div>}
      {!batch && !!receipts.size && <ul aria-label={t('external.scan.results')} className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-border/60 p-2 typography-meta">
        {[...receipts.entries()].map(([key, receipt]) => <li key={key} className={receipt.error ? 'break-words text-destructive' : 'break-words text-muted-foreground'}>
          {receipt.row.session.title} · {t(`external.scan.result.${receipt.status}`)}{receipt.error && ` · ${receipt.error}`}
        </li>)}
      </ul>}
    </section>
    {viewed && <section className="flex min-h-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => {
          pending.current?.abort(); pending.current = undefined;
          setPreview(undefined); setHistory(undefined); setRenameDraft(undefined); setLoading(false); setError(undefined);
          requestAnimationFrame(() => rowFocus.current?.focus());
        }}>{t('external.history.back')}</Button>
        <span className="flex-1 truncate typography-label" title={viewed.session.title}>{viewed.session.title}</span>
        {viewed.session.rename && renameDraft === undefined && <Button size="sm" variant="ghost" disabled={loading}
          onClick={() => setRenameDraft(viewed.session.title)}>{t('external.history.rename')}</Button>}
      </div>
      {renameDraft !== undefined && <form className="flex min-w-0 items-center gap-2" onSubmit={event => {
        event.preventDefault(); if (!loading && renameDraft.trim()) void rename(viewed, renameDraft);
      }}>
        <Input autoFocus className="min-w-0 flex-1" aria-label={t('external.history.rename')} value={renameDraft}
          onChange={event => setRenameDraft(event.target.value)} disabled={loading} />
        <Button type="submit" size="sm" disabled={loading || !renameDraft.trim()}>{t('external.save')}</Button>
        <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => { setRenameDraft(undefined); setError(undefined); }}>{t('external.manage.cancel')}</Button>
      </form>}
      <div ref={historyViewport} className="max-h-[min(50dvh,26rem)] space-y-3 overflow-y-auto rounded-lg border border-border/60 p-3">
        {history?.nextCursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => void showHistory(viewed, history.nextCursor)}>{t('external.history.older')}</Button>}
        {history?.turns.map(turn => <div key={turn.nativeId} className="space-y-2">
          {turn.items.map(item => {
            const key = JSON.stringify([turn.nativeId, item.id]);
            if (item.kind === 'tool') return <div key={key} className="space-y-1">
              <p className="typography-meta text-muted-foreground">{item.tool?.name}</p><ExternalObservedContent blocks={presentExternalTool(viewed.agent.harness, item).blocks} />
              {item.images?.length ? <ExternalObservedImages item={{ id: key, images: item.images }} /> : null}
            </div>;
            if (item.kind === 'reasoning' || !(item.text || item.images?.length || item.blocks?.length)) return null;
            return <div key={key} className={item.kind === 'user' ? 'whitespace-pre-wrap rounded-lg bg-muted px-3 py-2' : ''}>
              {item.images?.length ? <ExternalObservedImages item={{ id: key, images: item.images }} /> : null}
              {item.kind === 'user' ? harnessReplyText(item) : <MarkdownRenderer content={harnessReplyText(item)} messageId={key} variant="assistant" />}
              <ExternalObservedContent blocks={item.blocks} />
            </div>;
          })}
          {canCopy && turn.forkCheckpoint && <Button size="sm" variant="ghost" disabled={loading}
            onClick={() => void copySession(viewed, turn.forkCheckpoint)}>{t('external.history.forkHere')}</Button>}
        </div>)}
        {history && !history.turns.length && <p className="typography-meta text-muted-foreground">
          {t(viewed.session.historyAvailable === false ? 'external.history.previewUnavailable' : 'external.history.noMessages')}
        </p>}
      </div>
      {viewed.session.state === 'active' && !viewed.session.conversationId && <p className="typography-meta text-muted-foreground">{t('external.history.busy')}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {canCopy && <Button size="sm" variant="outline" disabled={loading || !history} onClick={() => void copySession(viewed)}>{t('external.history.fork')}</Button>}
        <Button size="sm" disabled={loading || (!viewed.session.conversationId && (!history || !resumable(viewed.session)))}
          onClick={() => openOrConfirm(viewed)}>{t(viewed.session.conversationId ? 'external.scan.open' : 'external.history.continue')}</Button>
      </div>
    </section>}
    {loading && !batch && <p role="status" className="typography-meta text-muted-foreground">{t('common.loading')}</p>}
    {error && <p role="alert" className="break-words typography-meta text-destructive">{error}</p>}
    <Dialog open={Boolean(confirm)} onOpenChange={value => { if (!value) setConfirm(undefined); }}>
      <DialogContent className="max-w-sm" showCloseButton={false}>
        <DialogTitle>{t('external.scan.rejoinTitle')}</DialogTitle>
        <DialogDescription>{t('external.scan.rejoinDetails', { count: confirm?.rows.filter(row => row.session.previouslyDeleted).length ?? 0 })}</DialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={() => setConfirm(undefined)}>{t('external.manage.cancel')}</Button>
          <Button onClick={() => {
            if (!confirm) return;
            setConfirm(undefined);
            if (confirm.kind === 'batch') void addBatch(confirm.rows, true);
            else if (confirm.rows[0]) void continueSession(confirm.rows[0], true);
          }}>{t('external.scan.rejoin')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

function BatchJoinProgress({ progress }: { progress: BatchProgress }) {
  const { t } = useI18n();
  const { processed, total, title } = progress;
  const label = t('external.scan.adding');
  const count = t('external.scan.processed', { done: processed, total });
  return <div className="sticky bottom-0 z-10 space-y-2 rounded-lg border border-border/60 bg-muted px-3 py-2.5">
    <div className="flex items-center justify-between gap-3 typography-meta" role="status">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium">{label}</span>
        <span className="truncate text-muted-foreground" title={title}>{title}</span>
      </div>
      <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>
    </div>
    <div className="h-1.5 overflow-hidden rounded-full bg-interactive-hover" role="progressbar" aria-label={label}
      aria-valuemin={0} aria-valuemax={total} aria-valuenow={processed} aria-valuetext={count}>
      <div className="h-full origin-left rounded-full bg-primary transition-transform duration-200 ease-out motion-reduce:transition-none"
        style={{ transform: `scaleX(${processed / total})` }} />
    </div>
  </div>;
}

function SessionRow({ row, checked, disabled, onChecked, onPreview, onOpen }: {
  row: Row; checked: boolean; disabled: boolean; onChecked(value: boolean): void; onPreview(button: HTMLButtonElement): void; onOpen(): void;
}) {
  const { t } = useI18n();
  const { agent, session } = row;
  const joined = Boolean(session.conversationId);
  const status = session.state === 'active' ? 'active' : joined ? 'joined' : session.previouslyDeleted ? 'deleted' : 'new';
  return <div className="flex min-w-0 items-center gap-2 rounded-lg px-2 hover:bg-interactive-hover">
    <label className="-ml-1 flex shrink-0 items-center p-1.5">
      <input type="checkbox" className="size-4 accent-primary" aria-label={t('external.scan.selectSession', { title: session.title })}
        checked={checked && !joined && resumable(session)} disabled={disabled || joined || !resumable(session)}
        onChange={event => onChecked(event.target.checked)} />
    </label>
    <button type="button" disabled={disabled} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-2 text-left"
      onClick={event => joined ? onOpen() : onPreview(event.currentTarget)}>
      <HarnessIcon configurationId={agent.id} harness={agent.harness} profileId={agent.profileId} className="size-5 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate typography-label" title={session.title}>{session.title}</span>
        <span className="block truncate typography-meta text-muted-foreground" title={session.cwd}>{agent.name} · {session.cwd}</span>
      </span>
      <span className="shrink-0 text-right typography-meta text-muted-foreground">
        <span className="block">{t(`external.scan.state.${status}`)}</span>
        {session.updatedAt !== undefined && <time dateTime={new Date(session.updatedAt).toISOString()}>{new Date(session.updatedAt).toLocaleDateString()}</time>}
      </span>
    </button>
    {joined && <Button variant="ghost" size="icon" className="size-7 shrink-0" disabled={disabled} aria-label={t('external.scan.preview')}
      title={t('external.scan.preview')} onClick={event => onPreview(event.currentTarget)}><Icon name="file-list-2" className="size-4" /></Button>}
  </div>;
}
