import type { ReactNode } from 'react';
import { ImageAttachmentStrip } from '@/components/chat/composer/ImageAttachmentStrip';
import { removeDraftImage, updateDraftImage } from '@/components/chat/composer/imageAttachments';
import { removeComposerFile } from '@/components/chat/composer/submit/fileSelections';
import { removeDraftFile } from '@/lib/agent-runtime/fileAttachments';
import { useI18n } from '@/lib/i18n';
import type { DraftFileAttachment, DraftSelectedAttachment } from '@/stores/useThreadDraftStore';
import type { EditableImageAttachment } from '@/lib/images/annotations';
import { ComposerSelectedFiles } from './ComposerSelectedFiles';
import { ThreadFileDrafts } from './ThreadAttachments';

type AttachmentOwner =
  | { draftKey: string; onRemoveFile?: never }
  | { draftKey?: never; onRemoveFile(id: string): void };

type Props = AttachmentOwner & {
  images?: readonly EditableImageAttachment[];
  files?: readonly DraftFileAttachment[];
  selectedFiles?: readonly DraftSelectedAttachment[];
  locked: boolean;
  selectionLocked?: boolean;
  onReference?(reference: number): void;
  materials?: ReactNode;
  filesFirst?: boolean;
};

/** Display the current draft while its conversation owns submission and receipts. */
export function DraftAttachmentTray({
  draftKey, onRemoveFile, images, files, selectedFiles, locked, selectionLocked = locked,
  onReference, materials, filesFirst,
}: Props) {
  const { t } = useI18n();
  const reference = locked ? undefined : onReference;
  const imageStrip = draftKey && images?.length ? <ImageAttachmentStrip key={draftKey} images={images}
    removeLabel={t('chat.fileAttachment.actions.removeImage')}
    onUpdate={locked ? undefined : (index, image) => updateDraftImage(draftKey, index, image)}
    onReference={reference}
    onRemove={locked ? undefined : index => removeDraftImage(draftKey, index)} /> : null;
  const fileStrip = files?.length ? <ThreadFileDrafts draftKey={draftKey} files={files} locked={locked}
    onReference={reference} onRemove={onRemoveFile ?? (id => removeDraftFile(draftKey!, id))} /> : null;
  return <>
    {filesFirst ? fileStrip : imageStrip}
    {materials}
    {draftKey && selectedFiles?.length ? <ComposerSelectedFiles files={selectedFiles} locked={selectionLocked}
      onRemove={id => removeComposerFile(draftKey, id)} /> : null}
    {filesFirst ? imageStrip : fileStrip}
  </>;
}
