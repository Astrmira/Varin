import type { ContentReference, ExternalItem } from '@varin/application-client';
import { copyTextToClipboard } from '@/lib/clipboard';
import { insertDraftMarker, referenceMarkerObject } from '@/lib/agent-editor/contentReferences';
import { startThreadFromNavigation } from '@/lib/agent-runtime/threadNavigation';

export function externalReplyReference(id: string, title: string, items: readonly ExternalItem[], text?: string): ContentReference {
  return {
    ref: 'external-reply:' + crypto.randomUUID(), title, label: title,
    text: text ?? items.map(item => item.text).filter(Boolean).join('\n\n'),
    source: { kind: 'external', conversationId: id, ...(items[0] ? { turnId: items[0].turnId } : {}), itemIds: items.map(item => item.id) },
  };
}

export type ExternalReplyActions = {
  copy(): Promise<void>;
  quote?(): Promise<void>;
  open?(): Promise<void>;
};

export function externalReplyActions(id: string, title: string, items: readonly ExternalItem[], draftKey?: string): ExternalReplyActions {
  const reference = () => externalReplyReference(id, title, items);
  return {
    async copy() {
      const result = await copyTextToClipboard(items.map(item => item.text).filter(Boolean).join('\n\n'));
      if (!result.ok) throw new Error(result.error);
    },
    ...(draftKey ? {
      quote: () => insertDraftMarker(draftKey, referenceMarkerObject(reference())),
      async open() {
        const item = reference();
        const key = await startThreadFromNavigation();
        await insertDraftMarker(key, referenceMarkerObject(item));
      },
    } : {}),
  };
}
