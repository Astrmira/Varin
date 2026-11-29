import React from 'react';
import { conversationUiText, createConversationContentParser, type BotGroupPost, type ThreadsAPI } from '@varin/application-client';
import { MarkdownRenderer, SimpleMarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { InteractionDisclosure } from '@/components/interactive-ui/InteractionDisclosure';
import { InteractionTabs } from '@/components/interactive-ui/InteractionTabs';
import { useI18n } from '@/lib/i18n';
import { GroupObjectLink } from './GroupObjectLink';
import { PresentationCards } from '@/components/interactive-ui/PresentationCards';

export function GroupReplyContent({ text, id, source, api, onOpenWork, streaming }: {
  text: string; id: string; source?: BotGroupPost['source']; api?: ThreadsAPI | null;
  onOpenWork(work: NonNullable<BotGroupPost['work']>): void; streaming?: boolean;
}) {
  const { t } = useI18n();
  const parser = React.useMemo(() => createConversationContentParser(), [id]);
  const parts = React.useMemo(() => parser(text, { role: 'assistant', streaming }), [parser, text, streaming]);
  return <>{parts.map(part => {
    if (part.kind === 'pending') return null;
    if (part.kind === 'markdown') return <MarkdownRenderer key={part.start} messageId={`${id}:${part.start}`} content={part.text} isStreaming={streaming && part === parts.at(-1)} enableFileReferences={false} />;
    if (part.kind === 'invalid') return <p role="status" key={part.start}>{t('ui.content.parseFailed', { reason: part.error })}</p>;
    const node = part.node;
    if (node.type === 'disclosure') return <InteractionDisclosure key={part.start} title={node.label ?? t('ui.fragment.details')}><SimpleMarkdownRenderer content={node.content} enableFileReferences={false} /></InteractionDisclosure>;
    if (node.type === 'tabs') return <InteractionTabs key={part.start} node={node} enableFileReferences={false} />;
    if (node.type === 'cards') return <PresentationCards key={part.start} node={node} enableFileReferences={false}
      renderObject={ref => source && api ? <GroupObjectLink source={source} api={api} objectRef={ref} onOpenWork={onOpenWork} /> : <span className="typography-meta">{ref}</span>} />;
    if (node.type === 'object' && source && api) return <GroupObjectLink key={part.start} source={source} api={api} label={node.label} objectRef={node.ref} onOpenWork={onOpenWork} />;
    return <div key={part.start} className="whitespace-pre-wrap break-words">{conversationUiText(node)}</div>;
  })}</>;
}
