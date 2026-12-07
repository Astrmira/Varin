import { useConversationPresentation } from './ConversationContext';
import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { ExploreProgressActivity, ExploreSearchSnippet } from '@varin/protocol';
import type { ChatToolCall, ChatToolResultMessage } from './types';
import type { ChatToolExecutionState } from './types';
import { Icon } from '@/components/icon/Icon';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { usePrefersReducedMotion } from '@/hooks/usePrefersReducedMotion';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { explorePresentation, exploreRecord } from './explorePresentation';
import { timelinePresentationCache } from './timelinePresentationCache';
import { ChatRetrievalTrace, type RetrievalToolRenderer } from './ChatRetrievalTrace';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WorkButton, WorkPanel, WorkRow, WorkStep } from './WorkProcessParts';
import { toolStepIcon } from './toolLabels';

export function ChatExploreSteps({ id, name, count, children, initiallyExpanded }: {
  id: string; name: 'file_read' | 'file_list' | 'file_search'; count: number; children: React.ReactNode; initiallyExpanded?: boolean;
}) {
  const { t } = useI18n();
  return <WorkStep id={'group:' + id} icon={toolStepIcon(name)} initiallyExpanded={initiallyExpanded}
    title={t(name === 'file_read' ? 'chat.workProcess.readFiles' : name === 'file_list' ? 'chat.workProcess.listFolders' : 'chat.workProcess.searchFiles', { count })}>
    {children}
  </WorkStep>;
}

type ExploreView = { expanded: boolean; sequence: number };
const ExploreViews = React.createContext<Map<string, ExploreView> | undefined>(undefined);
export const ChatExploreScope: React.FC<{ children: React.ReactNode; sessionId?: string }> = ({ children, sessionId }) => {
  const [views] = React.useState(() => sessionId ? timelinePresentationCache(sessionId, 'explore', () => new Map<string, ExploreView>()) : new Map<string, ExploreView>());
  return <ExploreViews.Provider value={views}>{children}</ExploreViews.Provider>;
};

// UI clock advances only a mounted running card, from the latest Host elapsed
// receipt. Absolute server clocks may differ on a remote connection.
function useExploreElapsed(elapsed: number | undefined, running: boolean): number | undefined {
  const [clock, setClock] = React.useState({ receipt: elapsed, extra: 0 });
  React.useEffect(() => {
    if (!running || elapsed === undefined) return;
    const receivedAt = performance.now();
    const timer = window.setInterval(() => setClock({ receipt: elapsed, extra: performance.now() - receivedAt }), 1000);
    return () => window.clearInterval(timer);
  }, [elapsed, running]);
  return elapsed === undefined ? undefined : elapsed + (running && clock.receipt === elapsed ? clock.extra : 0);
}

const shortPath = (path: string) => path.replace(/\\/g, '/').split('/').at(-1) ?? path;
const snippetKey = (snippet: ExploreSearchSnippet) => JSON.stringify([snippet.path, snippet.revision, snippet.startLine, snippet.endLine]);
const EMPTY_ACTIVITIES: ExploreProgressActivity[] = [];
const PREVIEW_ROWS = 4;

export const ChatExploreCard: React.FC<{
  call: ChatToolCall;
  cwd: string;
  execution?: ChatToolExecutionState;
  result?: ChatToolResultMessage;
  generating?: boolean;
  rawDetails: React.ReactNode;
  renderTool?: RetrievalToolRenderer;
}> = ({ call, cwd, execution, result, generating, rawDetails, renderTool }) => {
  const { t } = useI18n();
  const presentation = React.useMemo(() => explorePresentation(execution, result, generating), [execution, result, generating]);
  const { phase, progress, snippets, details, running, stopping: stopRequested, returnedFiles } = presentation;
  const contentId = React.useId();
  const views = React.useContext(ExploreViews);
  const activities = progress?.activities ?? EMPTY_ACTIVITIES;
  const [view] = React.useState(() => views?.get(call.id) ?? { expanded: false, sequence: activities.at(-1)?.sequence ?? -1 });
  const [expanded, setExpanded] = React.useState(view.expanded);
  const [selectedKey, setSelectedKey] = React.useState<string>();
  const [stopping, setStopping] = React.useState(false);
  const [stopError, setStopError] = React.useState<string>();
  const selected = snippets?.find(snippet => snippetKey(snippet) === selectedKey);
  const reducedMotion = usePrefersReducedMotion();
  const conversation = useConversationPresentation();
  React.useLayoutEffect(() => {
    views?.set(call.id, view);
    view.sequence = activities.at(-1)?.sequence ?? view.sequence;
  }, [activities, call.id, view, views]);
  const elapsed = useExploreElapsed(progress?.elapsedMs, running);
  const args = exploreRecord(call.arguments);
  const question = typeof args?.question === 'string' ? args.question : '';
  const paths = Array.isArray(args?.paths) ? args.paths.filter((path): path is string => typeof path === 'string') : [cwd];
  const warning = ['partial', 'failed', 'invalid', 'unavailable'].includes(phase);
  const showResults = snippets !== undefined && !running;
  const visibleSnippets = expanded ? snippets : snippets?.slice(0, PREVIEW_ROWS);
  const visibleActivities = expanded ? activities : activities.slice(-PREVIEW_ROWS);
  const toggle = () => { view.expanded = !expanded; setExpanded(view.expanded); };
  const open = (path: string, line: number) => conversation.openFile(call.id, path, line);
  const seconds = (ms: number) => t('chat.explore.seconds', { count: (ms / 1000).toFixed(1) });
  const stop = async () => {
    if (!execution?.operationId || stopping || stopRequested) return;
    setStopping(true); setStopError(undefined);
    try {
      await conversation.api.cancelOperation(execution.operationId);
    } catch { setStopping(false); setStopError(t('chat.explore.stopUnavailable')); }
  };
  const diagnostics = Array.isArray(details?.diagnostics) ? details.diagnostics.flatMap(item => {
    const value = exploreRecord(item);
    return typeof value?.message === 'string' ? [value] : [];
  }) : [];
  const activity = (item: ExploreProgressActivity, recent: boolean) => <motion.li key={item.sequence}
    layout={recent && !reducedMotion ? 'position' : false}
    initial={recent && !reducedMotion && item.sequence > view.sequence ? { opacity: 0, y: 8 } : false}
    animate={{ opacity: 1, y: 0 }} exit={recent ? { opacity: 0, y: -8 } : undefined}
    transition={{ duration: recent && !reducedMotion ? 0.22 : 0 }}
    className={cn('flex min-w-0 items-center gap-2 px-3 py-1 typography-meta text-muted-foreground',
      recent && item.sequence > view.sequence && 'conversation-explore-arrival')}
    data-explore-sequence={item.sequence}>
    {item.kind === 'read' ? <FileTypeIcon filePath={item.path} className="size-3.5" /> : <Icon name={item.kind === 'phase' ? 'arrow-right-s'
      : ['failed', 'unavailable', 'incomplete'].includes(item.source.status) ? 'error-warning'
        : ['running', 'pending'].includes(item.source.status) ? 'arrow-right-s' : item.source.status === 'ready' ? 'check' : 'subtract'}
      className="size-3.5 shrink-0" />}
    {item.kind === 'read' ? <button type="button" className="flex min-w-0 flex-1 items-baseline gap-1.5 text-left hover:text-foreground hover:underline"
      title={t('chat.explore.openCurrent', { path: item.path })} onClick={() => void open(item.path, item.startLine)}>
      <span className="truncate">{shortPath(item.path)}</span>
      <span className="shrink-0 font-mono typography-micro text-muted-foreground">L{item.startLine}–{item.endLine}</span>
    </button> : <span className="min-w-0 flex-1 truncate"
      title={item.kind === 'source' ? item.source.targets?.join(' · ') : undefined}>
      {item.kind === 'phase' ? t(`chat.explore.phase.${item.phase}`)
        : <>{t(`chat.explore.source.${item.source.family}`)}{item.source.targets?.length ? ` · ${item.source.targets.join(' · ')}` : ''}</>}
    </span>}
    {item.kind === 'source' ? <span className="shrink-0 typography-micro">{t(`chat.explore.sourceStatus.${item.source.status}`)}</span> : null}
    {item.kind === 'read' && progress?.selectedViewIds?.includes(item.viewId) ? <span className="shrink-0 typography-micro">{t('chat.explore.selected')}</span> : null}
  </motion.li>;

  const receipt = [
    warning || running || phase === 'cancelled' ? t(running && (stopRequested || stopping) ? 'chat.explore.stopping' : running && !progress ? 'chat.explore.investigating' : `chat.explore.phase.${phase}`) : '',
    showResults ? t('chat.explore.returned', { snippets: snippets.length, files: returnedFiles ?? 0 })
      : running && progress?.receivedSnippets ? t('chat.explore.received', { snippets: progress.receivedSnippets, files: progress.receivedFiles }) : '',
    elapsed !== undefined ? seconds(elapsed) : '',
  ].filter(Boolean).join(' · ');
  const body = <div id={contentId} className="min-w-0 py-1">
      {typeof details?.answer === 'string' && details.answer && <div className={cn('px-3 py-2', !expanded && 'line-clamp-4')}>
        <MarkdownRenderer content={details.answer} messageId={`${call.id}:retrieval-answer`} />
      </div>}
      {execution?.operationId && renderTool && !progress && snippets === undefined
        ? <ChatRetrievalTrace operationId={execution.operationId} running={running} expanded={expanded} renderTool={renderTool} /> : null}
      {showResults && visibleSnippets?.length ? <ol data-conversation-tool-scroll={expanded || undefined}
        tabIndex={expanded ? 0 : undefined}
        className={cn(expanded && 'max-h-72 overflow-auto overscroll-contain')} aria-label={t('chat.explore.results')}>
        {visibleSnippets.map((snippet, index) => <li key={`${snippetKey(snippet)}:${index}`}
          className="flex min-w-0 items-center gap-2 px-3 py-1 typography-meta transition-colors hover:bg-muted/35">
          <FileTypeIcon filePath={snippet.path} className="size-3.5" />
          <button type="button" className="flex min-w-0 flex-1 items-baseline gap-1.5 rounded px-1 text-left hover:bg-interactive-hover"
            title={t('chat.explore.openCurrent', { path: snippet.path })} onClick={() => void open(snippet.path, snippet.startLine)}>
            <span className="truncate font-medium">{shortPath(snippet.path)}</span>
            <span className="shrink-0 font-mono typography-micro text-muted-foreground">L{snippet.startLine}–{snippet.endLine}</span>
          </button>
          {expanded ? <WorkButton aria-expanded={selected === snippet} onClick={() => setSelectedKey(selected === snippet ? undefined : snippetKey(snippet))}>{t('chat.explore.excerpt')}</WorkButton> : null}
        </li>)}
      </ol> : running && visibleActivities.length > 0 ? <div className={cn('overflow-hidden', expanded && 'max-h-72 overflow-auto overscroll-contain')}
        tabIndex={expanded ? 0 : undefined} data-conversation-tool-scroll={expanded || undefined}>
        <ol className="relative" aria-label={t('chat.explore.process')}>
          <AnimatePresence initial={false} mode="popLayout">{visibleActivities.map(item => activity(item, !expanded))}</AnimatePresence>
        </ol>
      </div> : null}
      {phase !== 'cancelled' && (typeof details?.error === 'string' || typeof details?.detail === 'string') ? <p className={cn('break-words px-3 py-2 typography-meta text-muted-foreground', !expanded && 'line-clamp-2')}>{String(details?.detail ?? details?.message ?? details?.error)}</p> : null}
      {expanded && selected ? <div className="mx-3 my-2 overflow-hidden rounded-lg border border-border/50">
        <div className="break-all bg-muted/20 px-3 py-2 typography-micro text-muted-foreground">
          {selected.path}:{selected.startLine}–{selected.endLine} · {t('chat.explore.snapshot')} · {selected.source} · {selected.revision}
        </div>
        <pre data-conversation-tool-scroll="true" className="max-h-72 overflow-auto overscroll-contain whitespace-pre-wrap break-words px-3 py-2 font-mono typography-code"><code>{selected.text}</code></pre>
        {selected.why ? <p className="break-words px-3 pb-2 typography-micro text-muted-foreground">{selected.why}</p> : null}
      </div> : null}
      {expanded ? <div className="space-y-2 px-3 py-2">
        {diagnostics.map((diagnostic, index) => <p key={index} className="break-words typography-meta text-muted-foreground">
          {typeof diagnostic.path === 'string' ? `${diagnostic.path} · ` : ''}{String(diagnostic.message)}
        </p>)}
        {details?.partial === true ? <p className="typography-meta text-[var(--status-warning)]">{t('chat.explore.partialNote')}</p> : null}
        <div className="break-words typography-micro text-muted-foreground">{t('chat.explore.scope')} · {paths.join(' · ')}</div>
      </div> : null}
    </div>;
  return <section data-conversation-explore={call.id} data-conversation-tool-disclosure={'tool:' + call.id}>
    <WorkRow icon="binoculars" title={<>{t('chat.explore.title')}{question && ' · ' + question}</>} meta={receipt}
      status={phase === 'failed' || phase === 'invalid' ? 'error' : running ? 'running' : phase === 'cancelled' ? 'cancelled' : 'success'}
      expanded={expanded} controls={contentId} onClick={toggle} />
    {expanded ? <WorkPanel raw={rawDetails}>{body}</WorkPanel> : running || warning ? body : null}
    {stopError && <p role="alert" className="work-step-error">{stopError}</p>}
    {running && execution?.operationId && !conversation.readOnly && <div className="work-panel-actions">
      <WorkButton disabled={stopping || stopRequested} onClick={() => void stop()}>{t(stopping || stopRequested ? 'chat.explore.stopping' : 'chat.explore.stop')}</WorkButton>
    </div>}
  </section>;
};
