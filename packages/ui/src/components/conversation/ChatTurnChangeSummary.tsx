import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '@/components/icon/Icon';
import { SwapText } from '@/components/motion/SwapText';
import { useMotionLevel } from '@/hooks/usePrefersReducedMotion';
import { useI18n } from '@/lib/i18n';
import { INSTANT_TRANSITION, springTransition, TWEENS } from '@/lib/motion/tokens';
import { useUIStore } from '@/stores/useUIStore';
import { useTimelinePresentation } from './ConversationContext';
import { ChatFileChangePreview } from './ChatFileChangePreview';
import { fileChangePhase, fileChangeTargets, observedFileChanges, presentFileWrite, projectFileChanges, withFileChangePath, type FileChangePreview } from './fileChangePreview';
import { presentInvocation } from './toolInvocation';
import { FileLineCounts, WorkButton, WorkCard } from './WorkProcessParts';
import type { ChatAssistantMessage, ChatToolExecutionState, ChatToolResultMessage } from './types';

const FILE_LIST_MOTION = { height: springTransition('glide'), opacity: TWEENS.fade };

type ChangedFile = {
  path: string; callId: string; deleted: boolean;
  changes: Array<{ callId: string; diff: FileChangePreview }>;
  counts?: { added: number; removed: number };
  incomplete?: boolean;
};

export function ChatTurnChangeSummary({ messages, results, executions }: {
  messages: readonly ChatAssistantMessage[]; results: ReadonlyMap<string, ChatToolResultMessage>; executions: Record<string, ChatToolExecutionState>;
}) {
  const conversation = useTimelinePresentation();
  const enabled = useUIStore(state => state.showTurnChangedFiles);
  const files = React.useMemo(() => {
    const changed = new Map<string, ChangedFile>();
    if (!enabled) return [];
    for (const message of messages) for (const original of message.content) {
      if (original.type !== 'toolCall' || message.stopReason === 'pending') continue;
      const call = presentInvocation(original);
      const result = results.get(call.id), execution = executions[call.id];
      const targets = fileChangeTargets(call, result, execution);
      if (!targets.length) continue;
      const projected = observedFileChanges(result, execution) ?? projectFileChanges(withFileChangePath(call, targets[0]?.path));
      for (const [index, target] of targets.entries()) {
        if (fileChangePhase(execution, result, false, target.path) !== 'applied') continue;
        const key = JSON.stringify([execution?.operation?.resource_source?.live_root?.rootId, target.path]);
        const file = changed.get(key) ?? { path: target.path, callId: call.id, deleted: false, changes: [] };
        const preview = projected.find(item => item.path === target.path) ?? projected[index];
        const diff = preview && presentFileWrite(preview, target);
        file.callId = call.id;
        file.deleted = target.operation === 'delete';
        if (diff) {
          file.changes.push({ callId: call.id, diff: { ...diff, path: target.path } });
          if (diff.counts) {
            file.counts ??= { added: 0, removed: 0 };
            file.counts.added += diff.counts.added;
            file.counts.removed += diff.counts.removed;
          }
        }
        if (!diff?.counts) file.incomplete = true;
        changed.set(key, file);
      }
    }
    return [...changed.values()];
  }, [enabled, messages, results, executions]);
  return <WorkFileSummary files={files} onOpen={conversation ? (callId, path) => void conversation.openFile(callId, path) : undefined} />;
}

function WorkFileSummary({ files, onOpen }: { files: ChangedFile[]; onOpen?: (callId: string, path: string) => void }) {
  const { t } = useI18n();
  const motionLevel = useMotionLevel();
  const listId = React.useId();
  const extraId = `${listId}-extra`;
  const [all, setAll] = React.useState(false);
  const [diffs, setDiffs] = React.useState(false);
  if (!files.length) return null;
  const sum = files.reduce((counts, file) => ({
    added: counts.added + (file.counts?.added ?? 0), removed: counts.removed + (file.counts?.removed ?? 0),
  }), { added: 0, removed: 0 });
  const showExtra = files.length > 3 && (all || diffs);
  const canView = files.some(file => file.changes.some(change => change.diff.lines.length));
  const incomplete = files.some(file => file.incomplete);
  const hasCounts = files.some(file => file.counts);
  const title = t(files.length === 1 ? 'chat.workProcess.singleFileSummary' : 'chat.workProcess.fileSummary', { count: files.length });
  const renderFile = (file: ChangedFile) => <li key={JSON.stringify([file.callId, file.path])}>
    <button type="button" disabled={file.deleted || !onOpen} className="work-summary-row"
      title={file.path} data-varin-file-path={file.path} onClick={() => onOpen?.(file.callId, file.path)}>
      <SummaryFilePath path={file.path} />
      {!file.incomplete && file.counts && <FileLineCounts counts={file.counts} />}
      {file.incomplete && <span className="work-summary-unknown">{t('chat.workProcess.lineCountsUnknown')}</span>}
    </button>
    {diffs && file.changes.length > 0 && <div className="work-summary-diffs">{file.changes.map((change, index) => <ChatFileChangePreview key={change.callId + ':' + index} file={change.diff}
      previewId={change.callId + ':summary:' + index} phase="applied" openInitially
      onOpen={file.deleted || !onOpen ? undefined : () => onOpen(change.callId, file.path)} />)}</div>}
  </li>;
  return <WorkCard className="work-file-summary" icon="file-list-2" label={title} title={<>
    <span className="work-summary-title">{title}</span>
    {(hasCounts || incomplete) && <span className="work-summary-meta">
      {hasCounts && <FileLineCounts counts={sum} />}
      {incomplete && <span>{t(hasCounts ? 'chat.workProcess.partialLineCounts' : 'chat.workProcess.lineCountsUnknown')}</span>}
    </span>}
  </>} status={canView && <WorkButton className="work-summary-review" aria-controls={listId} aria-expanded={diffs}
    onClick={() => setDiffs(value => !value)}>
    {t(diffs ? 'chat.workProcess.hideChanges' : 'chat.workProcess.viewChanges')}
  </WorkButton>}>
    <div id={listId} className="work-summary-files">
      <ul className="work-summary-list">{files.slice(0, 3).map(renderFile)}</ul>
      <div id={extraId} inert={!showExtra}>
        <AnimatePresence initial={false}>
          {showExtra && <motion.div key="extra-files" className="overflow-clip"
            initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
            transition={motionLevel === 'full' ? FILE_LIST_MOTION : INSTANT_TRANSITION}>
            <ul className="work-summary-list">{files.slice(3).map(renderFile)}</ul>
          </motion.div>}
        </AnimatePresence>
      </div>
    </div>
    {files.length > 3 && !diffs && <footer>
      <button type="button" className="work-summary-more" aria-controls={extraId} aria-expanded={all} data-scroll-anchor={listId} onClick={() => setAll(value => !value)}>
        <Icon name="arrow-down-s" className="work-summary-more-icon size-4" aria-hidden="true" />
        <SwapText text={all ? t('chat.fileChange.collapse') : t('chat.workProcess.moreFiles', { count: files.length - 3 })} hold={0} />
      </button>
    </footer>}
  </WorkCard>;
}

function SummaryFilePath({ path }: { path: string }) {
  const nameStart = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
  return <span className="work-summary-path">
    {nameStart > 0 && <>
      <span className="work-summary-directory">{path.slice(0, nameStart - 1)}</span>
      <span className="work-summary-separator">{path[nameStart - 1]}</span>
    </>}
    <span className="work-summary-name">{path.slice(nameStart)}</span>
  </span>;
}
