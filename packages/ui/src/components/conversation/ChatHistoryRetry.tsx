import { useI18n } from '@/lib/i18n';

export function ChatHistoryRetry({ retry }: { retry(): void }) {
  const { t } = useI18n();
  return <div role="status" className="chat-message-column flex items-center gap-2 py-1 typography-meta text-muted-foreground">
    <span>{t('chat.history.unavailable')}</span>
    <button type="button" className="text-primary hover:underline" onClick={retry}>{t('chat.history.retry')}</button>
  </div>;
}
