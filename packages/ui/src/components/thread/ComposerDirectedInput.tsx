import React from 'react';
import type { ContentReference, ThreadsAPI } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { directedComposerKey, type ComposerWorkflowRecipient } from './composerWorkflowState';
import { ComposerRecipientPicker, type ComposerSender } from './ComposerRecipientPicker';
import { CollaborationComposer } from './CollaborationComposer';

export function ComposerDirectedInput({ api, draftKey, referenceScope, recipient, select, onSent, ...sender }: {
  api: ThreadsAPI; draftKey: string; referenceScope?: string; recipient: ComposerWorkflowRecipient;
  select(recipient?: ComposerWorkflowRecipient): void; onSent(): void;
} & ComposerSender) {
  const { t } = useI18n(), [picking, setPicking] = React.useState(false);
  const target = 'identity' in recipient ? recipient.identity : undefined;
  const external = sender.external;
  const externalTarget = external && 'externalId' in recipient ? { id: recipient.externalId, name: recipient.name, api: external.api } : undefined;
  const source: ContentReference | undefined = external ? { ref: `handoff-source:${external.id}`, title: external.title,
    source: { kind: 'external', conversationId: external.id },
    text: JSON.stringify({ tool: 'read_thread', arguments: { threadId: external.id, query: { kind: 'recent' } } }) } : undefined;
  const key = directedComposerKey(draftKey, target ?? externalTarget?.id ?? '');
  const draft = useThreadDraftStore(state => state.drafts[key]);
  const copy = () => {
    const store = useThreadDraftStore.getState(), original = store.drafts[draftKey];
    if (!original?.text || draft?.collaboration?.attempts || draft?.collaboration?.sending || draft?.externalInput) return;
    store.patch(key, current => ({ text: [current.text, original.text].filter(Boolean).join('\n\n') }));
  };
  return <section aria-label={t('composer.sendingTo', { name: recipient.name })} className="border-t border-border/50">
    <div className="flex flex-wrap items-center gap-2 px-3 pt-2 typography-ui-label"><strong className="min-w-0 flex-1 truncate">{t('composer.sendingTo', { name: recipient.name })}</strong>
      <Button type="button" size="sm" variant="ghost" onClick={() => setPicking(value => !value)}>{t('composer.workflow.changeRecipient')}</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => select()}>{t('composer.contact.cancel')}</Button>
    </div>
    {picking && <div className="p-3"><ComposerRecipientPicker api={api} {...sender} onSelect={next => { select(next); setPicking(false); }} /></div>}
    <div className="px-3 pt-1"><Button type="button" size="sm" variant="ghost" disabled={Boolean(draft?.collaboration?.attempts || draft?.collaboration?.sending || draft?.externalInput)} onClick={copy}>{t('composer.workflow.copyConversationText')}</Button></div>
    <CollaborationComposer key={key} api={api} identity={sender.identity ?? target} draftKey={key} referenceScope={referenceScope}
      direct={target} externalTarget={externalTarget} sourceReference={source}
      members={'identity' in recipient ? [{ threadId: recipient.identity.threadId, name: recipient.name, agentId: '', avatar: recipient.avatar ?? null }] : []}
      onSent={onSent} loadMembers={() => {}} moreMembers={false} />
  </section>;
}
