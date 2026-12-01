import type { ExternalAgentsAPI, ExternalInput, ThreadsAPI } from '@varin/application-client';
import { draftAttachmentImageReferences, freezeDraftContentReferences } from '@/lib/agent-editor/contentReferences';
import type { ThreadDraft } from '@/stores/useThreadDraftStore';
import { prepareDraftMarkerImages } from './draftImages';
import { attachmentImageReferences, prepareDraftFiles } from './fileAttachments';
import { prepareQuotedFiles } from './quoteAttachments';

export async function prepareExternalDraft({
  draft, draftKey, conversationId, api, nativeReader, isCurrent, text, selection,
}: {
  draft: ThreadDraft;
  draftKey: string;
  conversationId: string;
  api: Pick<ExternalAgentsAPI, 'uploadAttachment'>;
  nativeReader?: ThreadsAPI;
  isCurrent: () => boolean;
  text: string;
  selection: Pick<ExternalInput, 'model' | 'thinking' | 'mode' | 'permissionProfile' | 'config'>;
}): Promise<{ request: ExternalInput & { key: string }; captured: NonNullable<ThreadDraft['externalInputSnapshot']> } | null> {
  if (!isCurrent()) return null;
  const captured = draft.externalInputSnapshot ?? {
    editorText: draft.text,
    markerObjectIds: draft.markerObjects?.map(object => object.id),
    markerOccurrenceIds: draft.references?.map(reference => reference.id),
    images: draft.images,
    fileIds: draft.files?.map(file => file.id),
  };
  if (draft.externalInput) return { request: draft.externalInput, captured };

  const files = draft.files ?? [];
  const attachments = await prepareDraftFiles(draftKey, files, `external:${conversationId}`,
    (file, signal) => api.uploadAttachment(conversationId, {
      key: file.uploadKey ?? file.id, filename: file.filename, mimeType: file.mimeType, data: file.data,
    }, signal));
  if (!isCurrent()) return null;
  const quotedFiles = await prepareQuotedFiles({
    ...freezeDraftContentReferences(draft),
    attachments: attachments.map(({ ref }) => ({ ref })),
    attachmentImageReferences: {
      ...draftAttachmentImageReferences(draft),
      ...attachmentImageReferences(files, attachments).attachmentImageReferences,
    },
  }, undefined, input => api.uploadAttachment(conversationId, input), nativeReader, draft.markerObjects);
  if (!isCurrent()) return null;
  const images = (await prepareDraftMarkerImages(draft, nativeReader))
    .map(({ data, mimeType, reference }) => ({ data, mimeType, reference }));
  if (!isCurrent()) return null;
  return { request: { key: crypto.randomUUID(), text, ...quotedFiles, images, ...selection }, captured };
}
