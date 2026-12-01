import { getHostSessionResource } from '@varin/application-client';
import type { ThreadDraft } from '@/stores/useThreadDraftStore';

/** The receipt consumes these exact composer entries, including when it arrives in a later view. */
export function captureDraftReceipt(draft: ThreadDraft) {
  return {
    editorText: draft.text,
    markerObjectIds: draft.markerObjects?.map(object => object.id),
    markerOccurrenceIds: draft.references?.filter(reference => reference.target.kind === 'quote' || reference.target.kind === 'image').map(reference => reference.id),
    fileIds: draft.files?.map(file => file.id),
    selectedAttachmentIds: draft.selectedAttachments?.map(file => file.id),
  };
}

const submissions = Symbol('Draft submissions');

/** A pending submission belongs to the draft even when its composer remounts. */
export function submitDraftOnce<T>(surface: 'thread-first' | 'thread' | 'external-first' | 'external' | 'group',
  draft: string, submit: () => Promise<T>): Promise<T> {
  const owner = getHostSessionResource(submissions, signal => ({ signal, pending: new Map<string, Promise<unknown>>() }));
  const key = JSON.stringify([surface, draft]);
  const pending = owner.pending.get(key);
  if (pending) return pending as Promise<T>;
  const work = Promise.resolve().then(() => {
    owner.signal.throwIfAborted();
    return submit();
  });
  owner.pending.set(key, work);
  const release = () => { if (owner.pending.get(key) === work) owner.pending.delete(key); };
  void work.then(release, release);
  return work;
}
