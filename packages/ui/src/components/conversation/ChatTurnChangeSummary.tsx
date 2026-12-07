import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { useOptionalConversationPresentation } from './ConversationContext';
import { ChatFileChangePreview } from './ChatFileChangePreview';
import { fileChangePhase, fileChangeTargets, presentFileWrite, projectFileChanges, withFileChangePath, type FileChangePreview } from './fileChangePreview';
import { presentInvocation } from './toolInvocation';
import { FileLineCounts, WorkButton, WorkCard } from './WorkProcessParts';
import type { ChatAssistantMessage, ChatToolExecutionState, ChatToolResultMessage } from './types';

type ChangedFile = {
  path: string; callId: string; deleted: boolean;
  changes: Array<{ callId: string; diff: FileChangePreview }>;
  counts?: { added: number; removed: number };
  incomplete?: boolean;
};

export function ChatTurnChangeSummary({ messages, results, executions }: {
  messages: readonly ChatAssistantMessage[]; results: ReadonlyMap<string, ChatToolResultMessage>; executions: Record<string, ChatToolExecutionState>;
}) {
  const conversation = useOptionalConversationPresentation();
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
      const projected = projectFileChanges(withFileChangePath(call, targets[0]?.path));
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

export function ObservedFileSummary({ changes, onOpen }: {
  changes: ReadonlyArray<{ id: string; files: FileChangePreview[] }>;
  onOpen(path: string): void;
}) {
  const enabled = useUIStore(state => state.showTurnChangedFiles);
  const files = React.useMemo(() => {
    const byPath = new Map<string, ChangedFile>();
    if (enabled) for (const change of changes) for (const diff of change.files) {
      const file = byPath.get(diff.path) ?? { path: diff.path, callId: change.id, deleted: false, changes: [] };
      file.deleted = diff.operation === 'delete';
      file.changes.push({ callId: change.id, diff });
      if (diff.counts) {
        file.counts ??= { added: 0, removed: 0 };
        file.counts.added += diff.counts.added;
        file.counts.removed += diff.counts.removed;
      } else file.incomplete = true;
      byPath.set(diff.path, file);
    }
    return [...byPath.values()];
  }, [changes, enabled]);
  return <WorkFileSummary files={files} onOpen={(_id, path) => onOpen(path)} />;
}

function WorkFileSummary({ files, onOpen }: { files: ChangedFile[]; onOpen?: (callId: string, path: string) => void }) {
  const { t } = useI18n();
  const [all, setAll] = React.useState(false);
  const [diffs, setDiffs] = React.useState(false);
  if (!files.length) return null;
  const sum = files.reduce((counts, file) => ({
    added: counts.added + (file.counts?.added ?? 0), removed: counts.removed + (file.counts?.removed ?? 0),
  }), { added: 0, removed: 0 });
  const visible = all || diffs ? files : files.slice(0, 3);
  const canView = files.some(file => file.changes.some(change => change.diff.lines.length));
  const incomplete = files.some(file => file.incomplete);
  const hasCounts = files.some(file => file.counts);
  const title = t(files.length === 1 ? 'chat.workProcess.singleFileSummary' : 'chat.workProcess.fileSummary', { count: files.length });
  return <WorkCard icon="file-code" label={title} title={<>
    <span className="block">{title}</span>
    {(hasCounts || incomplete) && <span className="typography-micro text-muted-foreground">
      {incomplete && t(hasCounts ? 'chat.workProcess.partialLineCounts' : 'chat.workProcess.lineCountsUnknown')}
      {incomplete && hasCounts && ' · '}
      {hasCounts && <FileLineCounts counts={sum} />}
    </span>}
  </>} status={canView && <WorkButton aria-expanded={diffs} onClick={() => setDiffs(!diffs)}>
    {t(diffs ? 'chat.workProcess.hideChanges' : 'chat.workProcess.viewChanges')}
  </WorkButton>}>
    <div className="work-summary-list">
      {visible.map(file => <div key={JSON.stringify([file.callId, file.path])}>
        <button type="button" disabled={file.deleted || !onOpen} className="tool-file-link w-full"
          title={file.path} data-varin-file-path={file.path} onClick={() => onOpen?.(file.callId, file.path)}>
          <Icon name="file-code" className="size-3.5 shrink-0" /><span className="min-w-0 flex-1 truncate">{file.path}</span>
          {!file.incomplete && file.counts && <FileLineCounts counts={file.counts} />}
          {file.incomplete && <span className="typography-micro">{t('chat.workProcess.lineCountsUnknown')}</span>}
        </button>
        {diffs && file.changes.map((change, index) => <ChatFileChangePreview key={change.callId + ':' + index} file={change.diff}
          previewId={change.callId + ':summary:' + index} phase="applied" openInitially
          onOpen={file.deleted || !onOpen ? undefined : () => onOpen(change.callId, file.path)} />)}
      </div>)}
      {files.length > 3 && !diffs && <WorkButton className="justify-self-start" aria-expanded={all}
        onClick={() => setAll(!all)}>{all ? t('chat.fileChange.collapse') : t('chat.workProcess.moreFiles', { count: files.length - 3 })}</WorkButton>}
    </div>
  </WorkCard>;
}
