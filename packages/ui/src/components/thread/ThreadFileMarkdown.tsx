import React from 'react';
import type { Attachment } from '@varin/protocol';
import { AttachmentPreview, downloadAttachment } from './ThreadAttachments';
import { addChatObjectReference, captureAttachmentReference } from '@/components/conversation/chatQuoteObjects';
import { deliveredFile, useToolTargets } from '@/components/conversation/toolTargetContext';
import { getRuntimeEndpointGeneration, getRuntimeKey, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { parseFileLink, type ParsedFileReference } from '@/components/chat/fileReferenceParser';
import { useOptionalConversationPresentation, useTimelinePresentation, ConversationPreviewContext } from '@/components/conversation/ConversationContext';
import { useChatFileTarget, type ChatFileTarget } from '@/components/conversation/chatFileTargets';
import { useMobilePages } from '@/contexts/mobile-pages';
import { revealResourceInEditor } from '@/lib/agent-editor/navigation';
import { workspacePathFromResourceId } from '@/lib/documents/path';
import { getDirectoryForFilePath } from '@/lib/path-utils';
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
  const [previewFile, setPreviewFile] = React.useState<Attachment>();
  const targets = useToolTargets();
  const conversation = useTimelinePresentation();
  const resolveFileTarget = history?.fileTarget;
  const itemId = history?.itemId;
  const identity = history?.identity;
  const delivery = (file: ParsedFileReference) => {
    if (!targets?.deliveries.size || !conversation || !identity || file.line ||
      identity.threadId !== conversation.identity.threadId || identity.branchId !== conversation.identity.branchId) return;
    const run = conversation.snapshot?.history.find(item => item.id === itemId)?.run_id;
    return deliveredFile(targets, run, file.path, file.deliveryOnly);
  };
  const threadId = identity?.threadId, branchId = identity?.branchId, runtime = identity?.runtime;
  React.useLayoutEffect(() => () => request.current?.abort(), [resolveFileTarget, itemId, threadId, branchId, runtime, props.isStreaming]);

  const resolve = async (file: ParsedFileReference, signal?: AbortSignal) => {
    if (!resolveFileTarget || !identity || !itemId) throw new Error(t('chat.files.no_source'));
    const target = await resolveFileTarget({ ...identity, itemId, path: file.path }, signal);
    if (target.kind === 'unavailable') throw new Error(t(`chat.files.${target.reason}`));
    return target;
  };

  const openFileLink = (file: ParsedFileReference) => {
    if (!resolveFileTarget || !identity || !itemId) return;
    setFailure(undefined);
    request.current?.abort();
    const attachment = delivery(file);
    if (attachment) { setPreviewFile(attachment); return; }
    if (file.deliveryOnly) { setFailure(t('chat.files.deliveryUnavailable')); return; }
    const controller = new AbortController();
    request.current = controller;
    const generation = getRuntimeEndpointGeneration();
    const current = () => !controller.signal.aborted && generation === getRuntimeEndpointGeneration();
    void (async () => {
      try {
        const target = await resolve(file, controller.signal);
        if (!current()) return;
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
  const hasHistoryLinks = Boolean(resolveFileTarget && itemId && identity && !props.isStreaming);
  const fileOwner = useChatFileTarget(hasHistoryLinks ? (href): ChatFileTarget | null => {
    const file = parseFileLink(href);
    if (!file) return null;
    const attachment = delivery(file);
    if (attachment && conversation && identity) return {
      path: attachment.filename,
      runtimeKey: getRuntimeKey(),
      open: () => setPreviewFile(attachment),
      delivery: { ref: attachment.ref, download: () => downloadAttachment(conversation, attachment) },
      quote: () => addChatObjectReference(identity, captureAttachmentReference(identity, attachment, itemId), conversation.api),
    };
    if (file.deliveryOnly) return null;
    return {
      path: file.path,
      runtimeKey: getRuntimeKey(),
      open: () => openFileLink(file),
      resolve: async () => {
        const { root, workspaceId, resourceId, resourceOwner } = await resolve(file);
        const path = workspacePathFromResourceId(root, resourceId);
        return { path, directory: getDirectoryForFilePath(resourceId ? root : undefined, path),
          resource: { workspaceId, resourceId },
          ...(resourceOwner?.kind === 'managed_host' ? { location: { root, workspaceId, resourceOwner } } : {}) };
      },
    };
  } : null);
  const markdown = <MarkdownRenderer {...props} openFileLink={hasHistoryLinks ? openFileLink : props.openFileLink} />;
  return <>
    {hasHistoryLinks ? <div ref={fileOwner} data-chat-history-file-owner className="contents">{markdown}</div> : markdown}
    {previewFile && conversation && <AttachmentPreview attachment={previewFile} api={conversation.api} identity={conversation.identity} onDismiss={() => setPreviewFile(undefined)} />}
    {failure && <p role="alert" className="mt-2 typography-meta text-destructive">{failure}</p>}
  </>;
}

export function AssistantFileMarkdown({ itemId, ...props }: MarkdownProps & { itemId: string }) {
  const conversation = useOptionalConversationPresentation();
  const timeline = useTimelinePresentation();
  const preview = React.useContext(ConversationPreviewContext);
  const history = !preview && conversation?.api?.fileTarget ? { fileTarget: conversation.api.fileTarget, identity: conversation.identity, itemId } : undefined;
  return <ThreadFileMarkdown {...props} {...(history ? { history } : {})}
    openFileLink={!preview && !history && timeline && !props.isStreaming ? file => { if (!file.deliveryOnly) void timeline.openFile(itemId, file.path, file.line); } : undefined}
    enableFileReferences={!preview} />;
}
