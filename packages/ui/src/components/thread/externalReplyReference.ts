import type { ContentReference, ExternalItem } from '@varin/application-client';

export function externalReplyReference(id: string, title: string, items: readonly ExternalItem[], text?: string): ContentReference {
  return {
    ref: 'external-reply:' + crypto.randomUUID(), title, label: title,
    text: text ?? items.map(item => item.text).filter(Boolean).join('\n\n'),
    source: { kind: 'external', conversationId: id, ...(items[0] ? { turnId: items[0].turnId } : {}), itemIds: items.map(item => item.id) },
  };
}
