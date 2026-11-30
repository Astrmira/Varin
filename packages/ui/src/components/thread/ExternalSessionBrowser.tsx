import React from 'react';
import { createExternalAgentsHttpAPI, getRuntimeEndpointGeneration, type ExternalNativeHistorySelection, type ExternalNativeHistoryPage, type ExternalNativeSession, type ExternalNativeSessionPage } from '@varin/application-client';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Icon } from '@/components/icon/Icon';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { useI18n } from '@/lib/i18n';
import { openExternalConversationFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import { ExternalObservedContent } from './ExternalObservedContent';
import { externalObservedText } from './externalObservedText';

export default function ExternalSessionBrowser({ selection, name, cwd, open, onOpenChange, onClosed }: {
  selection: ExternalNativeHistorySelection;
  name: string;
  cwd?: string | undefined;
  open: boolean;
  onOpenChange(open: boolean): void;
  onClosed?(): void;
}) {
  const { t } = useI18n();
  return <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={value => { if (!value) onClosed?.(); }}>
    <DialogContent className="max-w-2xl gap-3 overflow-hidden">
      <DialogTitle>{t('external.history.title')}</DialogTitle>
      <DialogDescription>{name}</DialogDescription>
      <SessionBrowserBody selection={selection} cwd={cwd} open={open} close={() => onOpenChange(false)} />
    </DialogContent>
  </Dialog>;
}

function SessionBrowserBody({ selection, cwd, open, close }: {
  selection: ExternalNativeHistorySelection;
  cwd?: string | undefined;
  open: boolean;
  close(): void;
}) {
  const { t } = useI18n();
  const generation = React.useRef(getRuntimeEndpointGeneration()).current;
  const api = React.useMemo(() => createExternalAgentsHttpAPI(generation), [generation]);
  const [search, setSearch] = React.useState('');
  const [directoryOnly, setDirectoryOnly] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [selected, setSelected] = React.useState<ExternalNativeSession>();
  const [sessions, setSessions] = React.useState<ExternalNativeSessionPage>();
  const [history, setHistory] = React.useState<ExternalNativeHistoryPage>();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [renameDraft, setRenameDraft] = React.useState<string>();
  const [revision, retry] = React.useReducer(value => value + 1, 0);
  const pending = React.useRef<AbortController | undefined>(undefined);
  const adoptionKey = React.useRef<string | undefined>(undefined);
  const copyKeys = React.useRef(new Map<string, string>());
  const rowFocus = React.useRef<HTMLButtonElement | undefined>(undefined);
  const historyViewport = React.useRef<HTMLDivElement>(null);
  const historyAnchor = React.useRef<{ top: number; height: number } | 'end' | undefined>(undefined);
  React.useLayoutEffect(() => {
    const view = historyViewport.current, anchor = historyAnchor.current;
    if (!history || !view || anchor === undefined) return;
    historyAnchor.current = undefined;
    view.scrollTop = anchor === 'end' ? view.scrollHeight : anchor.top + view.scrollHeight - anchor.height;
  }, [history]);
  const start = React.useCallback(() => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true); setError(undefined);
    return controller;
  }, []);
  React.useEffect(() => () => pending.current?.abort(), []);

  const loadList = React.useCallback((cursor?: string) => {
    const controller = start();
    if (!cursor) setSessions(undefined);
    void api.nativeSessions({
      ...selection, ...(cursor ? { cursor } : {}), ...(query ? { search: query } : {}),
      ...(directoryOnly && cwd ? { cwd } : {}),
    }, controller.signal).then(page => {
      if (!controller.signal.aborted) setSessions(previous => ({ ...page, sessions: cursor && previous
        ? [...new Map([...previous.sessions, ...page.sessions].map(item => [item.reference, item])).values()]
        : page.sessions }));
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return controller;
  }, [api, selection, start, query, cwd, directoryOnly]);
  React.useEffect(() => {
    if (!open) { pending.current?.abort(); return; }
    const controller = loadList();
    return () => controller.abort();
  }, [loadList, revision, open]);

  const loadHistory = (session: ExternalNativeSession, cursor?: string) => {
    const controller = start();
    if (!cursor) { setSelected(session); setHistory(undefined); adoptionKey.current = undefined; }
    void api.nativeHistory({ ...selection, reference: session.reference, ...(cursor ? { cursor } : {}) }, controller.signal)
      .then(page => {
        if (!controller.signal.aborted) {
          const view = historyViewport.current;
          historyAnchor.current = cursor && view ? { top: view.scrollTop, height: view.scrollHeight } : 'end';
          setHistory(previous => ({ ...page, turns: cursor && previous
            ? [...new Map([...page.turns, ...previous.turns].map(turn => [turn.nativeId, turn])).values()]
            : page.turns }));
        }
      }).catch(reason => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
  };
  const continueSession = async (session: ExternalNativeSession) => {
    const controller = start();
    try {
      const id = session.conversationId ?? (await api.adoptNativeSession({
        ...selection, reference: session.reference, key: adoptionKey.current ??= crypto.randomUUID(),
      }, controller.signal)).id;
      if (!controller.signal.aborted && generation === getRuntimeEndpointGeneration()) {
        await openExternalConversationFromNavigation(id);
        close();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (!controller.signal.aborted) setLoading(false); }
  };
  const copySession = async (session: ExternalNativeSession, checkpoint?: string) => {
    const controller = start();
    const operation = JSON.stringify([session.reference, checkpoint]);
    const key = copyKeys.current.get(operation) ?? crypto.randomUUID();
    copyKeys.current.set(operation, key);
    try {
      const result = await api.forkNativeSession({
        ...selection, reference: session.reference, key, ...(checkpoint ? { checkpoint } : {}),
      }, controller.signal);
      copyKeys.current.delete(operation);
      if (!controller.signal.aborted && generation === getRuntimeEndpointGeneration()) {
        await openExternalConversationFromNavigation(result.id);
        close();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (!controller.signal.aborted) setLoading(false); }
  };
  const session = history?.session ?? selected;
  const canCopy = Boolean((session?.fork || session?.forkAtTurn) && session.state !== 'active');
  const rename = async (original: ExternalNativeSession, title: string) => {
    const controller = start();
    try {
      const updated = await api.renameNativeSession({ ...selection, reference: original.reference, title }, controller.signal);
      if (controller.signal.aborted) return;
      setSelected(updated);
      setHistory(current => current && { ...current, session: updated });
      setSessions(current => current && { ...current, sessions: current.sessions.map(item =>
        item.reference === original.reference ? updated : item) });
      setRenameDraft(undefined);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (!controller.signal.aborted) setLoading(false); }
  };
  return <>
    <div hidden={Boolean(selected)} className="min-h-0">
      <form className="mb-3 flex items-center gap-2" onSubmit={event => {
        event.preventDefault();
        const value = search.trim();
        if (query === value) retry(); else setQuery(value);
      }}>
        <Input aria-label={t('external.history.search')} placeholder={t('external.history.search')} value={search} onChange={event => setSearch(event.target.value)} />
        <Button type="submit" variant="outline" size="sm" aria-label={t('external.history.search')}><Icon name="search" className="size-4" /></Button>
      </form>
      {cwd && <label className="mb-2 flex items-center gap-2 typography-meta text-muted-foreground">
        <input type="checkbox" checked={directoryOnly} onChange={event => setDirectoryOnly(event.target.checked)} />{t('external.history.projectOnly')}
      </label>}
      <div className="max-h-[min(52dvh,28rem)] overflow-y-auto">
        {sessions?.sessions.map(item => <button key={item.reference} type="button" disabled={loading}
          className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-interactive-hover focus-visible:bg-interactive-hover"
          onClick={event => {
            rowFocus.current = event.currentTarget;
            loadHistory(item);
          }}>
          <Icon name="chat-4" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate typography-label">{item.title}</span>
            <span className="block truncate typography-meta text-muted-foreground" title={item.cwd}>{item.cwd}</span>
          </span>
          {item.updatedAt !== undefined && <time className="shrink-0 typography-meta text-muted-foreground"
            dateTime={new Date(item.updatedAt).toISOString()}>{new Date(item.updatedAt).toLocaleDateString()}</time>}
        </button>)}
        {sessions?.nextCursor && <Button variant="ghost" size="sm" disabled={loading} onClick={() => loadList(sessions.nextCursor)}>{t('external.history.more')}</Button>}
        {sessions && !sessions.sessions.length && <p className="p-3 typography-meta text-muted-foreground">{t('external.history.empty')}</p>}
      </div>
    </div>
    {selected && session && <section className="flex min-h-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => {
          pending.current?.abort(); setSelected(undefined); setHistory(undefined); setRenameDraft(undefined); setLoading(false); setError(undefined);
          requestAnimationFrame(() => rowFocus.current?.focus());
        }}>
          {t('external.history.back')}
        </Button>
        <span className="flex-1 truncate typography-label" title={session.title}>{session.title}</span>
        {session.rename && renameDraft === undefined && <Button size="sm" variant="ghost" disabled={loading}
          onClick={() => setRenameDraft(session.title)}>{t('external.history.rename')}</Button>}
      </div>
      {renameDraft !== undefined && <form className="flex min-w-0 items-center gap-2" onSubmit={event => {
          event.preventDefault();
          if (!loading && renameDraft.trim()) void rename(session, renameDraft);
        }}>
          <Input autoFocus className="min-w-0 flex-1" aria-label={t('external.history.rename')} value={renameDraft}
            onChange={event => setRenameDraft(event.target.value)} disabled={loading} />
          <Button type="submit" size="sm" disabled={loading || !renameDraft.trim()}>{t('external.save')}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={loading}
            onClick={() => { setRenameDraft(undefined); setError(undefined); }}>{t('external.manage.cancel')}</Button>
      </form>}
      <div ref={historyViewport} className="max-h-[min(50dvh,26rem)] space-y-3 overflow-y-auto rounded-lg border border-border/60 p-3">
        {history?.nextCursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => loadHistory(session, history.nextCursor)}>{t('external.history.older')}</Button>}
        {history?.turns.map(turn => <div key={turn.nativeId} className="space-y-2">
          {turn.items.map(item => {
          const key = JSON.stringify([turn.nativeId, item.id]);
          if (item.kind === 'tool') return <div key={key} className="space-y-1">
            <p className="typography-meta text-muted-foreground">{item.tool?.name}</p>
            <ExternalObservedContent blocks={item.blocks} />
          </div>;
          if (item.kind === 'reasoning') return null;
          return (item.text || item.images?.length || item.blocks?.length) ? <div key={key} className={item.kind === 'user' ? 'whitespace-pre-wrap rounded-lg bg-muted px-3 py-2' : ''}>
            {item.kind === 'user' ? externalObservedText(item) :
              <MarkdownRenderer content={externalObservedText(item)} messageId={key} variant="assistant" />}
            <ExternalObservedContent blocks={item.blocks} />
            {item.images?.map((image, index) => <img key={index} loading="lazy" alt="" className="mt-1 max-h-40 max-w-full rounded object-contain"
              src={`data:${image.mimeType};base64,${image.data}`} />)}
          </div> : null;
        })}
          {canCopy && turn.forkCheckpoint &&
            <Button size="sm" variant="ghost" disabled={loading} onClick={() => void copySession(session, turn.forkCheckpoint)}>
              {t('external.history.forkHere')}
            </Button>}
        </div>)}
        {history && !history.turns.length && <p className="typography-meta text-muted-foreground">
          {t(session.historyAvailable === false ? 'external.history.previewUnavailable' : 'external.history.noMessages')}
        </p>}
      </div>
      {session.state === 'active' && !session.conversationId && <p className="typography-meta text-muted-foreground">{t('external.history.busy')}</p>}
      <div className="flex justify-end gap-2">
        {canCopy && <Button size="sm" variant="outline" disabled={loading || !history}
          onClick={() => void copySession(session)}>{t('external.history.fork')}</Button>}
        <Button size="sm" disabled={loading || (!session.conversationId && (!history || session.state === 'active' || session.canResume === false))}
          onClick={() => void continueSession(session)}>{t('external.history.continue')}</Button>
      </div>
    </section>}
    {loading && <p role="status" className="typography-meta text-muted-foreground">{t('common.loading')}</p>}
    {error && <p role="alert" className="break-words typography-meta text-destructive">{error} <button type="button" className="underline"
      onClick={() => selected ? loadHistory(selected) : retry()}>{t('common.retry')}</button></p>}
  </>;
}
