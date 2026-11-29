import type { ReactNode } from 'react';
import type { ConversationUiCards } from '@varin/application-client';
import { SimpleMarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { bindCardSource, type cardSources } from '@/lib/interactive-ui/card-source';
import './interaction.css';

export function PresentationCards({ node, sources, renderObject, enableFileReferences }: {
  node: ConversationUiCards;
  sources?: ReturnType<typeof cardSources>;
  renderObject(ref: string): ReactNode;
  enableFileReferences?: boolean;
}) {
  return <section className="conversation-cards my-3 min-w-0" aria-label={node.label}
    data-chat-card-source={sources ? '' : undefined} ref={element => { if (element && sources) bindCardSource(element, sources.block); }}>
    {node.label && <div className="conversation-cards-label">{node.label}</div>}
    <div className="conversation-cards-grid">
      {node.items.map((card, index) => <article key={card.key} className="conversation-card" data-chat-card-source={sources ? '' : undefined}
        ref={element => { const source = sources?.items[index]; if (element && source) bindCardSource(element, source); }}>
        <div className="conversation-card-title">{card.title}</div>
        {card.value && <div className="conversation-card-value">{card.value}</div>}
        {card.detail && <SimpleMarkdownRenderer content={card.detail} enableFileReferences={enableFileReferences} />}
        {card.fields?.length ? <dl className="conversation-card-fields">{card.fields.map((field, index) => <div key={index}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}</dl> : null}
        {card.ref && renderObject(card.ref)}
      </article>)}
    </div>
    {node.note && <div className="conversation-cards-note"><SimpleMarkdownRenderer content={node.note} enableFileReferences={enableFileReferences} /></div>}
  </section>;
}
