import React from 'react';
import type { ConversationUiNode } from '@varin/application-client';
import { SimpleMarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import './interaction.css';

export function InteractionTabs({ node, selected, onSelect, enableFileReferences }: {
  node: Extract<ConversationUiNode, { type: 'tabs' }>; selected?: string; onSelect?(key: string): void; enableFileReferences?: boolean;
}) {
  const id = React.useId();
  const [local, setLocal] = React.useState<string>();
  const active = node.tabs.find(tab => tab.key === (selected ?? local)) ?? node.tabs[0]!;
  const select = onSelect ?? setLocal;
  return <div><div role="tablist" aria-label={node.label} className="conversation-ui-tablist">{node.tabs.map((tab, index) =>
    <button type="button" key={tab.key} role="tab" id={`${id}:tab:${tab.key}`} aria-controls={`${id}:panel:${tab.key}`} aria-selected={active.key === tab.key} tabIndex={active.key === tab.key ? 0 : -1}
      className="conversation-ui-tab" onClick={() => select(tab.key)} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? node.tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + node.tabs.length) % node.tabs.length;
        const key = node.tabs[next]!.key;
        select(key); document.getElementById(`${id}:tab:${key}`)?.focus();
      }}>{tab.label}</button>)}</div>
    <div className="conversation-ui-tabs">{node.tabs.map(tab => <div key={tab.key} className="conversation-ui-reveal" data-open={active.key === tab.key} role="tabpanel" id={`${id}:panel:${tab.key}`} aria-labelledby={`${id}:tab:${tab.key}`} aria-hidden={active.key !== tab.key} inert={active.key !== tab.key}><div><div className="conversation-ui-tab-content"><SimpleMarkdownRenderer content={tab.content} enableFileReferences={enableFileReferences} /></div></div></div>)}</div>
  </div>;
}
