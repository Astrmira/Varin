import type { OutputMediaHolder } from '@varin/protocol';
import type { ThreadIdentity, ThreadsAPI } from '@varin/application-client';
import { ThreadFileMarkdown } from './ThreadFileMarkdown';
import type { ThreadContentPart } from '@/lib/agent-runtime/thread-content';
import { ThreadAttachments } from './ThreadAttachments';
import { ThreadMedia, ThreadOutput } from './ThreadMedia';
import { useI18n } from '@/lib/i18n';

export function ThreadContent({ api, identity, holder, parts, messageId, onFileOpened }: {
  api: Pick<ThreadsAPI, 'mediaRead' | 'mediaContent'> & Partial<Pick<ThreadsAPI, 'attachments' | 'fileTarget'>>; identity: ThreadIdentity; holder: OutputMediaHolder; parts: ThreadContentPart[]; messageId: string;
  onFileOpened?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const history = 'itemId' in holder && api.fileTarget ? { fileTarget: api.fileTarget, identity, itemId: holder.itemId } : undefined;
  return <>{parts.map((part, index) => {
    switch (part.kind) {
      case 'text': return <ThreadFileMarkdown key={index} messageId={`${messageId}:${index}`} content={part.text}
        {...(history ? { history } : {})} onFileOpened={onFileOpened} />;
      case 'attachment': return api.attachments ? <ThreadAttachments key={index} api={{ attachments: api.attachments }} identity={identity} attachments={[part.attachment]} /> : <p key={index}>{part.attachment.filename}</p>;
      case 'media': return <ThreadMedia key={index} api={api} identity={identity} holder={holder} media={part.media} partIndex={part.partIndex} imageReference={part.imageReference} />;
      case 'output': return <ThreadOutput key={index} api={api} identity={identity} holder={holder} output={part.output} messageId={messageId} />;
      case 'data': return <details key={index} className="text-xs text-muted-foreground"><summary className="cursor-pointer">{t('chat.toolPart.showRawJson')}</summary><pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all pt-2">{JSON.stringify(part.data, null, 2)}</pre></details>;
      case 'status': return <p key={index} role="status">{part.text}</p>;
    }
  })}</>;
}
