import { useState } from 'react';
import type { ExternalItem } from '@varin/application-client';
import { ConversationImageViewer } from '@/components/images/ConversationImage';
import { useI18n } from '@/lib/i18n';

export function ExternalObservedImages({ item }: { item: Pick<ExternalItem, 'id' | 'images'> }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<number>();
  if (!item.images?.length) return null;
  const image = selected === undefined ? undefined : item.images[selected];
  return <>
    <div className="mb-3 flex flex-wrap gap-2">
      {item.images.map((value, index) => {
        const number = value.reference ?? index + 1;
        const label = t('chat.imageReference.token', { number });
        return <button key={index} type="button" data-chat-image className="relative overflow-hidden rounded-lg border border-border"
          onClick={() => setSelected(index)} aria-label={label}>
          <img src={`data:${value.mimeType};base64,${value.data}`} loading="lazy" className="size-24 object-cover" alt={label} />
          <span className="absolute bottom-1 right-1 rounded bg-background/80 px-1 typography-micro text-muted-foreground">{number}</span>
        </button>;
      })}
    </div>
    {image && selected !== undefined && <ConversationImageViewer src={`data:${image.mimeType};base64,${image.data}`}
      sourceId={`${item.id}:image:${selected}`} label={t('chat.imageReference.token', { number: image.reference ?? selected + 1 })}
      onClose={() => setSelected(undefined)} />}
  </>;
}
