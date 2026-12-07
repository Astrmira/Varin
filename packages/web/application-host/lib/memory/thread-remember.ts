import type { ConversationWorkflowSource, ExternalConversation, ThreadIdentity, ThreadRememberInput, ThreadRememberReceipt, ThreadRememberScope } from '@varin/application-client';
import { agentScopeKey } from '@varin/protocol';
import type { AgentRuntimeClient } from '../kernel/agent-runtime-client.js';
import { KnowledgeMutationError } from '../knowledge/store.js';
import type { MemoryOwner, MemoryService } from './memory-service.js';
import type { AgentPersonalization } from './agent-personalization.js';
import type { BotHistory } from './bot-history.js';
import type { ConversationMemorySettings } from './memory-organization-runtime.js';
import { currentRequestPrincipal } from '../kernel/request-principal.js';

/** Explicit composer saves use the same original note/knowledge writer as settings and tools. */
export function createThreadRemember(options: {
  runtime: Pick<AgentRuntimeClient, 'thread'>;
  memory: MemoryService;
  personalization: AgentPersonalization;
  history?: BotHistory;
  external?(id: string): Promise<ExternalConversation>;
  externalBots?(principalId: string | null): Promise<{ id: string; name: string }[]>;
  settings?(threadId: string): Promise<ConversationMemorySettings>;
}) {
  const owner = async (identity: ThreadIdentity) => {
    if (identity?.runtime !== 'agent' || !identity.threadId || !identity.branchId) throw new KnowledgeMutationError('invalid', 'Choose a Thread and branch');
    const thread = await options.runtime.thread(identity.threadId);
    if (thread.deleted_at_ms != null || !thread.branches.some(branch => branch.branch_id === identity.branchId)) throw new KnowledgeMutationError('not-found', 'The selected conversation is no longer available');
    return thread;
  };
  const memoryOwner = (destination: ThreadRememberInput['destination']): MemoryOwner => destination.kind === 'bot' || destination.kind === 'session'
    ? { scope: destination.kind, ownerId: destination.id } : { scope: 'user', ownerId: null };
  const externalScopes = async (id: string): Promise<ThreadRememberScope[]> => {
    const conversation = id && await options.external?.(id);
    if (!conversation || conversation.deleted) throw new KnowledgeMutationError('not-found', 'The selected external conversation is no longer available');
    const principal = currentRequestPrincipal();
    if (principal !== undefined && (conversation.principalId ?? null) !== principal)
      throw Object.assign(new Error('Conversation access denied'), { code: 'forbidden' });
    const bots = await options.externalBots?.(conversation.principalId ?? null) ?? [];
    const destinations: { destination: ThreadRememberInput['destination']; label?: string }[] = [
      { destination: { kind: 'user' } },
      ...bots.map(bot => ({ destination: { kind: 'bot' as const, id: bot.id }, label: bot.name })),
    ];
    return [
      { destination: { kind: 'global' }, revision: (await options.personalization.catalog()).revision },
      ...await Promise.all(destinations.map(async choice => ({ ...choice, revision: await options.memory.revision(memoryOwner(choice.destination)) }))),
    ];
  };
  const scopes = async (identity: ConversationWorkflowSource): Promise<ThreadRememberScope[]> => {
    if (identity?.runtime === 'external') return externalScopes(identity.id);
    const thread = await owner(identity);
    if (thread.bot_id) {
      const settings = await options.settings?.(identity.threadId);
      const destinations: ThreadRememberInput['destination'][] = settings?.writeShared === false
        ? [{ kind: 'session', id: identity.threadId }] : [{ kind: 'bot', id: thread.bot_id }, { kind: 'user' }];
      return Promise.all(destinations.map(async destination => ({ destination, revision: await options.memory.revision(memoryOwner(destination)) })));
    }
    const context = await options.personalization.context(identity.threadId);
    if (context.mode !== 'agent') throw new KnowledgeMutationError('conflict', 'The conversation memory owner changed');
    return [{ kind: 'thread' as const, id: identity.threadId }, ...(context.projectId ? [{ kind: 'project' as const, id: context.projectId }] : []), { kind: 'global' as const }]
      .map(destination => ({ destination, revision: context.revision }));
  };
  const remember = async (input: ThreadRememberInput): Promise<ThreadRememberReceipt> => {
    if (typeof input?.key !== 'string' || !input.key.trim() || typeof input.content !== 'string' || !input.content.trim()
      || input.trigger !== undefined && typeof input.trigger !== 'string' || !input.destination) throw new KnowledgeMutationError('invalid', 'A stable save key, destination and memory text are required');
    const destination = input.destination;
    if (input.runtime === 'external') {
      const selected = (await externalScopes(input.id)).find(scope => JSON.stringify(scope.destination) === JSON.stringify(destination));
      if (!selected || typeof selected.revision !== typeof input.revision) throw new KnowledgeMutationError('invalid', 'Choose an available memory destination');
      const origin = `external-remember:${JSON.stringify([input.id, input.key])}`;
      const intent = { destination, revision: input.revision, content: input.content, trigger: input.trigger ?? '' };
      if (destination.kind === 'global' && typeof input.revision === 'number') {
        const result = await options.personalization.saveNote({ scope: destination, content: input.content, revision: input.revision,
          source: { label: 'user' } }, { origin, intent, native: true });
        return { id: result.result.id, destination, content: result.result.content, created: true };
      }
      if (typeof input.revision !== 'string') throw new KnowledgeMutationError('invalid', 'Select the current memory revision');
      const result = await options.memory.remember(memoryOwner(destination), {
        content: input.content, ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
        expectedRevision: input.revision, source: { kind: 'user-extracted' },
      }, { id: origin, intent: JSON.stringify(intent) });
      return { id: result.item.id, destination, content: result.item.content, created: result.created };
    }
    const thread = await owner(input);
    const origin = `thread-remember:${JSON.stringify([input.threadId, input.branchId, input.key])}`;
    // Replays ask the original writer for its receipt before testing a stale displayed revision.
    if (thread.bot_id) {
      const settings = await options.settings?.(input.threadId) ?? { recallShared: true, writeShared: true };
      const valid = settings.writeShared ? destination.kind === 'user' || destination.kind === 'bot' && destination.id === thread.bot_id
        : destination.kind === 'session' && destination.id === input.threadId;
      if (!valid) throw new KnowledgeMutationError('conflict', 'The Bot memory destination changed');
      if (typeof input.revision !== 'string') throw new KnowledgeMutationError('invalid', 'Select the current memory revision');
      const recent = await options.history?.recent(input) ?? [];
      const first = recent[0]?.span.id;
      const last = recent.at(-1)?.span.id;
      const source = { kind: 'user-extracted', threadId: input.threadId,
        ...(first && last ? { paragraphs: [{ threadId: input.threadId, branchId: input.branchId, firstId: first, lastId: last }] } : {}) };
      const patch = { content: input.content, ...(input.trigger === undefined ? {} : { trigger: input.trigger }), source };
      const intent = JSON.stringify({ destination, revision: input.revision, content: input.content, trigger: input.trigger ?? '' });
      const result = await options.memory.remember(memoryOwner(destination), { ...patch, expectedRevision: input.revision }, { id: origin, intent });
      if (settings.writeShared && !settings.recallShared)
        await options.memory.remember({ scope: 'session', ownerId: input.threadId }, patch, { id: origin, intent });
      return { id: result.item.id, destination, content: result.item.content, created: result.created };
    }
    if (!['thread', 'project', 'global'].includes(destination.kind)) throw new KnowledgeMutationError('invalid', 'Choose an ordinary Agent note scope');
    const context = await options.personalization.context(input.threadId);
    if (context.mode !== 'agent' || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision)) throw new KnowledgeMutationError('conflict', 'The conversation memory owner changed');
    const selected = (await scopes(input)).find(scope => agentScopeKey(scope.destination as import('@varin/protocol').AgentMemoryScope) === agentScopeKey(destination as import('@varin/protocol').AgentMemoryScope));
    if (!selected) throw new KnowledgeMutationError('invalid', 'The memory scope is outside this conversation');
    const result = await options.personalization.saveNote({ scope: destination as import('@varin/protocol').AgentMemoryScope,
      content: input.content, revision: input.revision, source: { label: 'user', threadId: input.threadId } },
    { origin, intent: { destination, revision: input.revision, content: input.content }, native: true });
    return { id: result.result.id, destination, content: result.result.content, created: true };
  };
  return { scopes, remember };
}
