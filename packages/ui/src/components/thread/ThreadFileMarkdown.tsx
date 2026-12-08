import React from 'react';
import { getRuntimeEndpointGeneration, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import type { ParsedFileReference } from '@/components/chat/fileReferenceParser';
import { useOptionalConversationPresentation, useTimelinePresentation, ConversationPreviewContext } from '@/components/conversation/ConversationContext';
import { useMobilePages } from '@/contexts/mobile-pages';
import { revealResourceInEditor } from '@/lib/agent-editor/navigation';
import { workspacePathFromResourceId } from '@/lib/documents/path';
import { useI18n } from '@/lib/i18n';
import { useBotWorkspaceNavigation } from '@/workbenches/bot/botWorkspaceViews';

type MarkdownProps = React.ComponentProps<typeof MarkdownRenderer>;
type FileHistory = { fileTarget: ThreadsAPI['fileTarget']; identity: ThreadIdentity; itemId: string };

export function ThreadFileMarkdown({ history, onFileOpened, ...props }: MarkdownProps & { history?: FileHistory; onFileOpened?: () => void }) {
  const { t } = useI18n();
  const bot = useBotWorkspaceNavigation();
  const mobile = useMobilePages();
  const request = React.useRef<AbortController | null>(null);
  const [failure, setFailure] = React.useState<string>();
  const resolveFileTarget = history?.fileTarget;
  const itemId = history?.itemId;
  const identity = history?.identity;
  const threadId = identity?.threadId, branchId = identity?.branchId, runtime = identity?.runtime;
  React.useLayoutEffect(() => () => request.current?.abort(), [resolveFileTarget, itemId, threadId, branchId, runtime, props.isStreaming]);

  const openFileLink = (file: ParsedFileReference) => {
    if (!resolveFileTarget || !identity || !itemId) return;
    setFailure(undefined);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const generation = getRuntimeEndpointGeneration();
    const current = () => !controller.signal.aborted && generation === getRuntimeEndpointGeneration();
    void (async () => {
      try {
        const target = await resolveFileTarget({ ...identity, itemId, path: file.path }, controller.signal);
        if (!current()) return;
        if (target.kind === 'unavailable') throw new Error(t(`chat.files.${target.reason}`));
        const location = { resourceOwner: target.resourceOwner ?? { kind: 'local' as const }, root: target.root, workspaceId: target.workspaceId };
        const position = { line: file.line, column: file.column };
        const path = workspacePathFromResourceId(target.root, target.resourceId);
        if (bot) bot.openFile(location, target.resourceId, position);
        else if (mobile) mobile.openDocument({ path, directory: target.root, ...position, resource: { location, resourceId: target.resourceId, ...position } });
        else revealResourceInEditor({ workspaceId: target.workspaceId, resourceOwner: target.resourceOwner, workspaceRoot: target.root,
          resourceId: target.resourceId, thread: identity, entryId: itemId, ...position });
        onFileOpened?.();
      } catch (error) {
        if (current()) setFailure(error instanceof Error ? error.message : String(error));
      } finally {
        if (request.current === controller) request.current = null;
      }
    })();
  };
  return <>
    <MarkdownRenderer {...props} openFileLink={resolveFileTarget && itemId && identity && !props.isStreaming ? openFileLink : props.openFileLink} />
    {failure && <p role="alert" className="mt-2 typography-meta text-destructive">{failure}</p>}
  </>;
}

export function AssistantFileMarkdown({ itemId, ...props }: MarkdownProps & { itemId: string }) {
  const conversation = useOptionalConversationPresentation();
  const timeline = useTimelinePresentation();
  const preview = React.useContext(ConversationPreviewContext);
  const history = !preview && conversation?.api?.fileTarget ? { fileTarget: conversation.api.fileTarget, identity: conversation.identity, itemId } : undefined;
  return <ThreadFileMarkdown {...props} {...(history ? { history } : {})}
    openFileLink={!preview && !history && timeline && !props.isStreaming ? file => void timeline.openFile(itemId, file.path, file.line) : undefined}
    enableFileReferences={!preview} />;
}
