import React from 'react';
import { ConversationImageViewer } from '@/components/images/ConversationImage';
import { ThreadMedia } from '@/components/thread/ThreadMedia';
import { useI18n } from '@/lib/i18n';
import { useOptionalConversationPresentation } from './ConversationContext';
import type { ViewedImage } from './viewedImages';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { ChatMoreButton } from './ChatContextMenu';

export function ChatViewedImages({ callId, images }: {
  callId: string; images: ViewedImage[];
}) {
  const { t } = useI18n();
  const conversation = useOptionalConversationPresentation();
  const [preview, setPreview] = React.useState<{src:string;id:string}>();
  return <div className="work-image-grid">
        {images.map(image => {
          if (image.kind === 'stored') return conversation
            ? <ThreadMedia key={`${JSON.stringify(image.holder)}:${image.partIndex}`} api={conversation.api} identity={conversation.identity}
              holder={image.holder}
              media={image.media} partIndex={image.partIndex} thumbnail />
            : <span key={image.partIndex} className="typography-micro text-muted-foreground">{t('chat.images.unavailable')}</span>;
          const src = image.image.data.startsWith('data:') ? image.image.data : `data:${image.image.mimeType};base64,${image.image.data}`;
          return <div key={image.partIndex} className="work-image"><button type="button" className="tool-viewed-image" aria-label={t('chat.media.view')} onClick={() => setPreview({src,id:`${callId}:${image.partIndex}`})}>
            <img src={src} alt={t('chat.media.image')} loading="lazy" decoding="async" />
          </button><div className="work-hover-actions"><Button asChild variant="ghost" size="icon" className="work-action">
            <a href={src} download aria-label={t('chat.media.download')} title={t('chat.media.download')}><Icon name="download" className="size-3.5" /></a>
          </Button><ChatMoreButton /></div></div>;
        })}
      {preview && <ConversationImageViewer src={preview.src} sourceId={preview.id} onClose={()=>setPreview(undefined)} />}
  </div>;
}
