import React from 'react';
import { EMPTY_THREAD_DRAFT, useThreadDraftStore } from '@/stores/useThreadDraftStore';
import type { ChatSessionSubmissionStatus, ChatUserMessage } from '../conversation/types';
import type { HistoryItem, QueuedInput } from '@varin/protocol';

/** Native history wins even when its observation beats the delivery receipt. */
export function useThreadMessagePreview(draftKey: string, hasUserHistory: boolean, history: readonly HistoryItem[] = [], inputs: readonly QueuedInput[] = []) {
  const draft = useThreadDraftStore(state => state.drafts[draftKey] ?? EMPTY_THREAD_DRAFT);
  const outgoing = draft.outgoingMessage;
  const request = outgoing ?? draft.firstSend ?? draft.firstMessageReceipt;
  const prepared = draft.pendingInput && draft.pendingInput.input.key === request?.key ? draft.pendingInput.input : undefined;
  const key = request?.key, text = request?.editorText, images = prepared?.images ?? request?.images, files = request?.files, contentReferences = request?.contentReferences, contentReferenceOccurrences = request?.contentReferenceOccurrences;
  const selectedAttachments = request?.selectedAttachments, attachmentImageReferences = request?.attachmentImageReferences;
  const timestamp = React.useMemo(() => key ? Date.now() : 0, [key]);
  const message = React.useMemo<ChatUserMessage | undefined>(() => key ? {
    role: 'user', timestamp, submissionKey: key, contentReferences, contentReferenceOccurrences,
    fileAttachments: [...files?.flatMap(file => file.attachment ? [file.attachment] : []) ?? [], ...selectedAttachments?.flatMap(file => file.attachment ? [file.attachment] : []) ?? []],
    attachmentImageReferences: { ...attachmentImageReferences, ...Object.fromEntries(files?.flatMap(file => file.attachment && file.imageReference !== undefined ? [[file.attachment.ref, file.imageReference]] : []) ?? []) },
    pendingImageFiles: files?.flatMap(file => file.mimeType.startsWith('image/') && file.imageReference !== undefined ? [{ data: file.data, filename: file.filename, reference: file.imageReference, annotation: file.annotation }] : []), pendingFiles: files?.map(file => ({ filename: file.filename, byteLength: file.data.size })),
    content: [{ type: 'text', text: text ?? '' }, ...(images ?? []).map(image => ({ type: 'image' as const, ...image }))],
  } : undefined, [key, timestamp, text, images, files, selectedAttachments, attachmentImageReferences, contentReferences, contentReferenceOccurrences]);
  const acceptedId = outgoing?.inputId ?? (draft.pendingInput?.kind === 'submit' && prepared ? draft.pendingInput.acceptedInputId : undefined);
  // Submission is conditional on the head. Until the receipt arrives, check the
  // direct successor and sent text for display only. Only a receipt consumes the draft.
  const entryId = outgoing ? history.find(item => item.source === 'user'
    && (acceptedId ? item.id === acceptedId : prepared && item.parent === outgoing.expectedHead
      && (item.content as { text?: unknown } | null)?.text === prepared.text))?.id : undefined;
  const observed = Boolean(entryId || (outgoing && acceptedId && inputs.some(input => input.id === acceptedId && input.state === 'queued')));
  React.useEffect(() => {
    if (!hasUserHistory && !observed) return;
    if (!draft.firstMessageReceipt && !(observed && outgoing?.inputId)) return;
    useThreadDraftStore.getState().patch(draftKey, current => ({
      ...(hasUserHistory && current.firstMessageReceipt === draft.firstMessageReceipt ? { firstMessageReceipt: undefined } : {}),
      ...(observed && outgoing?.inputId && current.outgoingMessage === outgoing ? { outgoingMessage: undefined } : {}),
    }));
  }, [draftKey, hasUserHistory, draft.firstMessageReceipt, observed, outgoing]);
  const status: ChatSessionSubmissionStatus = draft.pendingInput?.status === 'unknown' ? 'uncertain'
    : draft.firstSend?.status === 'failed' ? 'failed'
    : draft.firstMessageReceipt || acceptedId ? 'accepted'
    : draft.pendingInput ? 'dispatching' : 'preparing';
  return { message: (outgoing ? observed : hasUserHistory) ? undefined : message, status, editorText: text, entryId, key };
}
