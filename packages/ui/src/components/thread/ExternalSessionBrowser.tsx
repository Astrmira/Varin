import React from 'react';
import { LegendList } from '@legendapp/list/react';
import { createExternalAgentsHttpAPI, getRuntimeEndpointGeneration, projectContainsPath, projectPathKey, subscribeRuntimeEndpointChanged,
  type ExternalNativeHistorySelection, type ExternalNativeSession, type ThreadSourceTargets } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { HarnessIcon } from './HarnessIcon';
import { useExternalSessionScan, type AgentScan, type ScannedAgent, type ScannedSession } from './useExternalSessionScan';
import { useExternalSessionJoin, type JoinProgress, type JoinStage } from './useExternalSessionJoin';
import './external-session-browser.css';

type Selection = { rows: ScannedSession[]; openAfter: boolean };
type Group = { kind: 'directory'; key: string; cwd: string; project?: string; rows: ScannedSession[] };
type ListEntry = Group | { kind: 'session'; key: string; row: ScannedSession };
type Translate = ReturnType<typeof useI18n>['t'];
const deviceKey = (owner?: SourceResourceOwner) => owner?.kind === 'managed_host' ? JSON.stringify(owner) : 'local';
const selectable = (session: ExternalNativeSession) => !session.conversationId && session.canResume !== false && session.state !== 'active';
const Spinner = () => <Icon name="loader-4" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />;
const Mark = ({ agent }: { agent: ScannedAgent }) => <HarnessIcon configurationId={agent.id} harness={agent.harness}
  profileId={agent.profileId} className="size-4 shrink-0" />;

export default function ExternalSessionBrowser({ selection, resourceOwner, cwd, open, onOpenChange, onClosed }: {
  selection?: ExternalNativeHistorySelection; resourceOwner?: SourceResourceOwner; cwd?: string;
  open: boolean; onOpenChange(open: boolean): void; onClosed?(): void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = React.useState(false);
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return <Dialog open={open} onOpenChange={value => { if (value || !busy) onOpenChange(value); }}
    onOpenChangeComplete={value => { if (!value) onClosed?.(); }}>
    <DialogContent className="session-scan-dialog max-w-none gap-0 overflow-hidden p-0" showCloseButton={!busy}>
      <header className="session-scan-head">
        <DialogTitle>{t('external.scan.dialogTitle')}</DialogTitle>
        <DialogDescription className="session-scan-description mt-1">{t('external.scan.description')}</DialogDescription>
      </header>
      <SessionDevice key={generation} generation={generation} owner={selection?.resourceOwner ?? resourceOwner}
        preferred={selection?.configurationId} cwd={cwd} open={open} close={() => onOpenChange(false)} onBusy={setBusy} />
    </DialogContent>
  </Dialog>;
}

function SessionDevice({ generation, owner: initialOwner, preferred, cwd, open, close, onBusy }: {
  generation: number; owner?: SourceResourceOwner; preferred?: string; cwd?: string; open: boolean; close(): void; onBusy(value: boolean): void;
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
  const devices = [{ key: 'local', label: t('external.currentDevice') },
    ...remote.map(target => ({ key: deviceKey(target.resourceOwner), label: target.label }))];
  if (owner?.kind === 'managed_host' && !devices.some(device => device.key === key)) devices.push({ key, label: owner.hostId });
  const renderDevice = (disabled: boolean) => <Select value={key} disabled={disabled} onValueChange={value => {
    setOwner(remote.find(target => deviceKey(target.resourceOwner) === value)?.resourceOwner);
  }}>
    <SelectTrigger size="settings" className="w-full min-w-0" aria-label={t('external.executionDevice')}><SelectValue /></SelectTrigger>
    <SelectContent>{devices.map(device => <SelectItem key={device.key} value={device.key}>
      <span className="session-scan-option"><Icon name={device.key === 'local' ? 'computer' : 'server'} className="size-4 shrink-0" />
        <span className="truncate">{device.label}</span></span>
    </SelectItem>)}</SelectContent>
  </Select>;
  return <SessionBrowserBody key={key} generation={generation} owner={owner} preferred={initial ? preferred : undefined}
    cwd={initial ? cwd : undefined} renderDevice={renderDevice} open={open} close={close} onBusy={onBusy} />;
}

function SessionBrowserBody({ generation, owner, preferred, cwd, renderDevice, open, close, onBusy }: {
  generation: number; owner?: SourceResourceOwner; preferred?: string; cwd?: string; renderDevice(disabled: boolean): React.ReactNode;
  open: boolean; close(): void; onBusy(value: boolean): void;
}) {
  const { t } = useI18n();
  const api = React.useMemo(() => createExternalAgentsHttpAPI(generation), [generation]);
  const { directory, scans, scan, cancel, markJoined, retryDirectory } = useExternalSessionScan(api, generation, owner, open, preferred);
  const [choice, setChoice] = React.useState(preferred ? `agent:${preferred}` : 'all');
  const [search, setSearch] = React.useState('');
  const [age, setAge] = React.useState('all');
  const [projectOnly, setProjectOnly] = React.useState(false);
  const [checked, setChecked] = React.useState<Set<string>>(new Set());
  const [confirm, setConfirm] = React.useState<Selection>();
  const join = useExternalSessionJoin(api, generation, owner, open, close, (row, id) => {
    markJoined(row.agent.id, row.session.reference, id);
    changeSelection([row], false);
  });

  const busy = Boolean(join.batch || join.copying);
  const rowState = React.useMemo(() => ({ checked, busy, batch: join.batch, failures: join.failures }),
    [checked, busy, join.batch, join.failures]);
  React.useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);

  const agents = directory?.agents ?? [];
  const single = agents.find(agent => `agent:${agent.id}` === choice);
  const scope = single ? [single] : agents;
  const running = scope.filter(agent => scans[agent.id]?.scanning);
  const unscanned = scope.filter(agent => !scans[agent.id]?.result && !scans[agent.id]?.error && !scans[agent.id]?.scanning);
  const failed = scope.filter(agent => scans[agent.id]?.error && !scans[agent.id]?.scanning);
  const scanLabel = running.length ? t('external.scan.cancel')
    : !scope.length || unscanned.length === scope.length ? t(single ? 'external.scan.start' : 'external.scan.startAll')
      : unscanned.length ? t('external.scan.remaining', { count: unscanned.length }) : t('external.scan.rescan');

  const rows = React.useMemo(() => (directory?.agents ?? []).flatMap(agent =>
    (scans[agent.id]?.result?.sessions ?? []).map(session => ({ agent, session })))
    .sort((a, b) => (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0)), [directory, scans]);
  const { entries, sticky, visible, scoped } = React.useMemo(() => {
    const scoped = single ? rows.filter(row => row.agent.id === single.id) : rows;
    const needle = search.trim().toLocaleLowerCase();
    const since = age === 'all' ? 0 : Date.now() - Number(age) * 86_400_000;
    const project = cwd ? { path: cwd } : undefined;
    const groups = new Map<string, Group>();
    const visible = new Set<string>();
    for (const row of scoped) {
      const session = row.session;
      const key = projectPathKey(session.cwd);
      if (since && (session.updatedAt ?? 0) < since) continue;
      if (projectOnly && project && !projectContainsPath(project, session.cwd)) continue;
      if (needle && ![session.title, session.cwd, session.project?.label].some(text => text?.toLocaleLowerCase().includes(needle))) continue;
      let group = groups.get(key);
      if (!group) {
        group = { kind: 'directory', key: `directory:${key}`, cwd: session.cwd, project: session.project?.label, rows: [] };
        groups.set(key, group);
      }
      group.project ??= session.project?.label;
      group.rows.push(row);
      visible.add(session.reference);
    }
    const entries: ListEntry[] = [];
    const sticky: number[] = [];
    for (const group of groups.values()) {
      sticky.push(entries.length);
      entries.push(group, ...group.rows.map(row => ({ kind: 'session' as const, key: row.session.reference, row })));
    }
    return { entries, sticky, visible, scoped };
  }, [rows, single, search, age, projectOnly, cwd]);
  const chosen = scoped.filter(row => checked.has(row.session.reference) && selectable(row.session));
  const unavailable = scope.flatMap(agent => {
    const count = scans[agent.id]?.result?.unavailableCount;
    return count ? [`${agent.name} · ${t('external.scan.unavailableCount', { count })}`] : [];
  });

  function changeSelection(items: ScannedSession[], value: boolean) {
    setChecked(previous => {
      const next = new Set(previous);
      for (const { session } of items) {
        if (value) next.add(session.reference);
        else next.delete(session.reference);
      }
      return next;
    });
  }
  function add(selection: Selection) {
    if (selection.rows.some(({ session }) => session.previouslyDeleted)) setConfirm(selection);
    else void join.add(selection.rows, selection.openAfter);
  }
  function agentOption(agent?: ScannedAgent) {
    const state = agent && scans[agent.id];
    const finished = agents.filter(item => scans[item.id]?.result || scans[item.id]?.error).length;
    const totalRunning = agents.some(item => scans[item.id]?.scanning);
    const status = agent ? statusText(t, state) : totalRunning
      ? t('external.scan.scanningCount', { done: finished, total: agents.length })
      : finished ? t('external.scan.scannedCount', { done: finished, total: agents.length }) : t('external.scan.unscanned');
    return <span className="session-scan-option">
      {agent ? <Mark agent={agent} /> : <Icon name="ai-agent" className="size-4 shrink-0 text-muted-foreground" />}
      <span className="grow truncate">{agent?.name ?? t('external.scan.allAgents')}</span>
      <span className={cn('session-scan-option-status', state?.error && !state.scanning && 'text-destructive')}>
        {(agent ? state?.scanning : totalRunning) && <Spinner />}{status}
      </span>
    </span>;
  }

  const renderItem = ({ item }: { item: ListEntry }) => {
    if (item.kind === 'directory') {
      const available = item.rows.filter(row => selectable(row.session));
      const selected = available.filter(row => checked.has(row.session.reference)).length;
      return <div className="session-scan-group">
        <span className="session-scan-check"><Checkbox checked={selected > 0 && selected === available.length}
          indeterminate={selected > 0 && selected < available.length} disabled={busy || !available.length}
          ariaLabel={t('external.scan.selectGroup', { directory: item.project ?? item.cwd })}
          onChange={value => changeSelection(available, value)} /></span>
        <Icon name="folder-3" className="size-4 shrink-0 text-muted-foreground" />
        {item.project && <span className="session-scan-project-name truncate">{item.project}</span>}
        <span className="session-scan-path" title={item.cwd}>{item.cwd}</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{item.rows.length}</span>
      </div>;
    }
    const { row } = item;
    const selected = checked.has(row.session.reference);
    const stage = join.batch?.current?.row.session.reference === row.session.reference ? join.batch.current.stage
      : join.batch?.pending.has(row.session.reference) ? { step: 'queued' as const } : undefined;
    return <SessionRow row={row} selected={selected} busy={busy} stage={stage} failure={join.failures[row.session.reference]}
      onToggle={() => changeSelection([row], !selected)} onContinue={() => row.session.conversationId
        ? void join.openOrCopy(row, false) : add({ rows: [row], openAfter: true })}
      onCopy={() => void join.openOrCopy(row, true)} />;
  };

  const errors = failed.map(agent => <ScanNotice key={agent.id} agent={agent} error={scans[agent.id]!.error!}
    onRetry={() => scan([agent])} disabled={busy} />);
  const footnote = unavailable.length ? <p className="session-scan-footnote">{unavailable.join(' · ')}</p> : null;
  const hasResults = scoped.length > 0;
  function renderEmpty() {
    if (directory?.error) return <Empty icon="error-warning" title={t('external.scan.failed')} body={directory.error}
      action={<Button variant="outline" size="sm" onClick={retryDirectory}>{t('common.retry')}</Button>} />;
    if (!directory || (running.length > 0 && !hasResults)) return <Skeleton />;
    if (!agents.length) return <Empty icon="search" title={t('external.scan.noAgents')} />;
    if (single && failed.length && !hasResults) return <Empty icon="error-warning" title={t('external.scan.agentFailed', { agent: single.name })}
      body={scans[single.id]?.error} action={<Button variant="outline" size="sm" disabled={busy} onClick={() => scan([single])}>{t('common.retry')}</Button>} />;
    if (hasResults) return <Empty icon="search" title={t('external.scan.noMatches')} />;
    if (unscanned.length === scope.length) return <Empty icon={single ? <Mark agent={single} /> : 'search'}
      title={single ? t('external.scan.singleIdle', { agent: single.name }) : t('external.scan.idle')} body={t('external.scan.idleHint')} />;
    return <Empty icon="inbox-archive" title={t('external.history.empty')} />;
  }

  return <>
    <div className="session-scan-controls">
      <div className="session-scan-device">{renderDevice(busy || Object.values(scans).some(state => state.scanning))}</div>
      <Select value={single ? choice : 'all'} disabled={!agents.length} onValueChange={setChoice}>
        <SelectTrigger size="settings" className="session-scan-agent w-full min-w-0" aria-label={t('external.scan.agent')}>
          <SelectValue>{() => agentOption(single)}</SelectValue>
        </SelectTrigger>
        <SelectContent className="session-scan-agent-menu">
          <SelectItem value="all">{agentOption()}</SelectItem>
          <SelectSeparator />
          {agents.map(agent => <SelectItem key={agent.id} value={`agent:${agent.id}`}>{agentOption(agent)}</SelectItem>)}
        </SelectContent>
      </Select>
      <Button variant={unscanned.length === scope.length ? 'default' : 'outline'} size="sm" className="h-9" disabled={busy || !scope.length}
        onClick={() => running.length ? cancel(running) : scan(unscanned.length ? unscanned : scope)}>
        {running.length ? <Spinner /> : <Icon name="scan-2" className="size-4" />}{scanLabel}
      </Button>
    </div>
    <div className="session-scan-filters">
      <label className="session-scan-search"><Icon name="search" className="size-4 shrink-0 text-muted-foreground" />
        <Input className="h-8 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0" type="search"
          aria-label={t('external.scan.search')} placeholder={t('external.scan.search')} value={search}
          disabled={!hasResults} onChange={event => setSearch(event.target.value)} />
      </label>
      <Select value={age} disabled={!hasResults} onValueChange={setAge}>
        <SelectTrigger size="settings" className="session-scan-age" aria-label={t('external.scan.time')}><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="all">{t('external.scan.allDates')}</SelectItem>
          <SelectItem value="7">{t('external.scan.week')}</SelectItem><SelectItem value="30">{t('external.scan.month')}</SelectItem></SelectContent>
      </Select>
      {cwd && <Button variant={projectOnly ? 'secondary' : 'outline'} size="sm" disabled={!hasResults}
        aria-pressed={projectOnly} onClick={() => setProjectOnly(!projectOnly)}>
        <Icon name="folder-3" className="size-4" />{t('external.scan.currentProject')}
      </Button>}
    </div>
    <div className="session-scan-list" role="list" aria-busy={running.length > 0}>
      {entries.length ? <LegendList data={entries} renderItem={renderItem} keyExtractor={item => item.key}
        estimatedItemSize={42} stickyHeaderIndices={sticky} extraData={rowState} className="session-scan-scroll"
        ListHeaderComponent={errors.length ? <div className="session-scan-notices">{errors}</div> : null}
        ListFooterComponent={footnote} /> : <div className="session-scan-empty-scroll">
        {(!single || hasResults) && errors.length > 0 && <div className="session-scan-notices">{errors}</div>}
        {renderEmpty()}{footnote}
      </div>}
    </div>
    <footer className="session-scan-footer">
      {join.batch ? <BatchProgress progress={join.batch} /> : <div className="session-scan-footer-text" aria-live="polite">
        {chosen.length > 0 && <div className="flex flex-wrap items-center gap-x-2">
          <span>{t('external.scan.selected', { count: chosen.length })}</span>
          {chosen.some(row => !visible.has(row.session.reference)) && <span className="text-muted-foreground">{t('external.scan.hiddenSelected')}</span>}
          <Button variant="ghost" size="xs" onClick={() => changeSelection(chosen, false)}>{t('external.scan.clear')}</Button>
        </div>}
        {join.summary && <p className="text-muted-foreground">{t('external.scan.summary', join.summary)}</p>}
        {!chosen.length && !join.summary && hasResults && <p className="text-muted-foreground">{t('external.scan.selectHint')}</p>}
      </div>}
      {join.batch ? join.batch.total > 1 && <Button variant="outline" size="sm" disabled={join.batch.stopping} onClick={join.stopAfterCurrent}>
        {t(join.batch.stopping ? 'external.scan.stopping' : 'external.scan.stop')}
      </Button> : <Button size="sm" disabled={busy || !chosen.length} onClick={() => add({ rows: chosen, openAfter: false })}>{t('external.scan.addSelected')}</Button>}
      {join.error && <p role="alert" className="basis-full text-destructive">{join.error}</p>}
    </footer>
    <Dialog open={Boolean(confirm)} onOpenChange={value => { if (!value) setConfirm(undefined); }}>
      <DialogContent className="max-w-sm" showCloseButton={false}>
        <DialogTitle>{t('external.scan.rejoinTitle')}</DialogTitle>
        <DialogDescription>{t('external.scan.rejoinDetails', { count: confirm?.rows.filter(row => row.session.previouslyDeleted).length ?? 0 })}</DialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => setConfirm(undefined)}>{t('external.manage.cancel')}</Button>
          <Button size="sm" onClick={() => {
            if (confirm) void join.add(confirm.rows, confirm.openAfter);
            setConfirm(undefined);
          }}>{t('external.scan.rejoin')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

function statusText(t: Translate, state?: AgentScan) {
  if (state?.scanning) return t('external.scan.scanning');
  if (state?.error) return t('external.scan.failed');
  return state?.result ? t('external.scan.sessionCount', { count: state.result.sessions.length }) : t('external.scan.unscanned');
}

function stageText(t: Translate, stage: JoinStage, agent: string) {
  switch (stage.step) {
    case 'queued': return t('external.scan.pending');
    case 'launch': return t('external.scan.launch', { agent });
    case 'read': return stage.fraction === undefined ? t('external.scan.reading') : t('external.scan.readPercent', { percent: Math.floor(stage.fraction * 100) });
    case 'write': return t('external.scan.writing');
  }
}

function BatchProgress({ progress }: { progress: JoinProgress }) {
  const { t } = useI18n();
  const { current, percent, total, processed } = progress;
  const label = t('external.scan.adding', { percent });
  return <div className="session-scan-batch" role="status">
    <div className="session-scan-batch-line">
      <strong className="shrink-0 font-medium tabular-nums">{label}</strong>
      {total > 1 && <span className="shrink-0 text-muted-foreground tabular-nums">{t('external.scan.position', { current: Math.min(total, processed + 1), total })}</span>}
      {current && <span className="session-scan-batch-current">
        <span className="truncate" title={current.row.session.title}>{current.row.session.title}</span>
        <span className="shrink-0">· {stageText(t, current.stage, current.row.agent.name)}</span>
      </span>}
    </div>
    <div className="session-scan-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <span style={{ width: `${percent}%` }} />
    </div>
  </div>;
}

function SessionRow({ row, selected, busy, stage, failure, onToggle, onContinue, onCopy }: {
  row: ScannedSession; selected: boolean; busy: boolean; stage?: JoinStage; failure?: string;
  onToggle(): void; onContinue(): void; onCopy(): void;
}) {
  const { t, locale } = useI18n();
  const { session, agent } = row;
  const canSelect = selectable(session);
  const active = session.state === 'active';
  const canAct = !active && (canSelect || Boolean(session.conversationId));
  const canCopy = !active && Boolean(session.fork || session.forkAtTurn);
  const primary = t(session.conversationId ? 'external.scan.open' : failure ? 'common.retry' : 'external.scan.continue');
  const status = stage ? stageText(t, stage, agent.name) : failure ? t('external.scan.result.failed') : active
    ? t('external.scan.state.active') : session.conversationId ? t('external.scan.state.joined') : session.previouslyDeleted ? t('external.scan.state.deleted') : undefined;
  const detail = failure ?? (active ? t('external.scan.activeHint', { agent: agent.name }) : session.previouslyDeleted ? t('external.scan.deletedHint') : undefined);
  const stop = (event: React.SyntheticEvent) => event.stopPropagation();
  const date = session.updatedAt === undefined ? undefined : new Date(session.updatedAt);
  const chip = <span className={cn('session-scan-status', failure && 'text-destructive', stage?.step !== 'queued' && stage && 'text-primary')}
    tabIndex={detail ? 0 : undefined}>
    {stage ? stage.step === 'queued' ? <Icon name="time" className="size-3.5 shrink-0" /> : <Spinner /> : failure
      ? <Icon name="error-warning" className="size-3.5 shrink-0" /> : active ? <span className="session-scan-dot" />
        : session.conversationId ? <Icon name="check" className="size-3.5 shrink-0" /> : null}
    <span className="truncate">{status}</span>
  </span>;
  return <div role="listitem" className={cn('session-scan-row', selected && canSelect && 'is-selected', !canSelect && 'is-static')}
    onClick={canSelect && !busy ? event => { if (event.currentTarget.contains(event.target as Node)) onToggle(); } : undefined}>
    <span className="session-scan-check" onClick={stop}>{canSelect && <Checkbox checked={selected} disabled={busy}
      ariaLabel={t('external.scan.selectSession', { title: session.title })} onChange={onToggle} />}</span>
    <Tooltip><TooltipTrigger asChild><span className="flex shrink-0"><Mark agent={agent} /></span></TooltipTrigger><TooltipContent>{agent.name}</TooltipContent></Tooltip>
    <span className="session-scan-row-title" title={session.title}>{session.title}</span>
    {status && (detail ? <Tooltip><TooltipTrigger asChild>{chip}</TooltipTrigger>
      <TooltipContent className="max-w-72">{detail}</TooltipContent></Tooltip> : chip)}
    <span className="session-scan-tail">
      <time className="session-scan-time" dateTime={date?.toISOString()} title={date?.toLocaleString(locale)}>{date && sessionDate(date, locale)}</time>
      {!busy && (canAct || canCopy) && <span className="session-scan-actions" onClick={stop}>
        {canAct && <Button className="session-scan-desktop-action" variant="ghost" size="xs" onClick={onContinue}>{primary}</Button>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button className={cn('session-scan-more', !canCopy && 'session-scan-touch-only')}
            variant="ghost" size="xs" aria-label={t('external.scan.moreActions')}><Icon name="more-2-fill" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {canAct && <DropdownMenuItem className="session-scan-touch-only" onClick={onContinue}>
              {session.conversationId || failure ? primary : t('external.scan.addAndOpen')}</DropdownMenuItem>}
            {canCopy && <DropdownMenuItem onClick={onCopy}><span className="flex flex-col">
              {t('external.scan.copy')}<span className="typography-micro text-muted-foreground">{t('external.scan.copyHint')}</span>
            </span></DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>}
    </span>
  </div>;
}

function sessionDate(date: Date, locale: ReturnType<typeof useI18n>['locale']) {
  const now = new Date();
  const minutes = Math.max(1, Math.floor((now.getTime() - date.getTime()) / 60_000));
  if (minutes < 7 * 1440) {
    const relative = new Intl.RelativeTimeFormat(locale, { style: 'short' });
    if (minutes < 60) return relative.format(-minutes, 'minute');
    if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour');
    return relative.format(-Math.floor(minutes / 1440), 'day');
  }
  return date.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}

function ScanNotice({ agent, error, onRetry, disabled }: { agent: ScannedAgent; error: string; onRetry(): void; disabled: boolean }) {
  const { t } = useI18n();
  return <div className="session-scan-notice" role="alert"><Mark agent={agent} />
    <div className="min-w-0 grow"><p className="font-medium">{t('external.scan.agentFailed', { agent: agent.name })}</p>
      <p className="break-words text-muted-foreground">{error}</p></div>
    <Button variant="ghost" size="xs" disabled={disabled} onClick={onRetry}>{t('common.retry')}</Button>
  </div>;
}

function Empty({ icon, title, body, action }: {
  icon: React.ComponentProps<typeof Icon>['name'] | React.ReactElement; title: string; body?: string; action?: React.ReactNode;
}) {
  return <div className="session-scan-empty">
    <div className="session-scan-empty-icon">{typeof icon === 'string' ? <Icon name={icon} className="size-5" /> : icon}</div>
    <p className="font-medium">{title}</p>
    {body && <p className="max-w-xs break-words text-muted-foreground">{body}</p>}{action}
  </div>;
}

function Skeleton() {
  return <div className="session-scan-skeleton" aria-hidden>
    {[62, 48, 71, 40, 55, 66].map(width => <div key={width}><span /><span style={{ width: `${width}%` }} /></div>)}
  </div>;
}
