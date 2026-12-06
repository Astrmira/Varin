import type { ContextCompositionPreparer } from './context-composition.js';
import { createHash } from 'node:crypto';
import { GROUP_THREAD_PREFIX } from '@varin/application-client';
import { agentScopeKey, personalizeAgentSystemPrompt, renderAgentSystemPrompt,
  type AgentMemoryNote, type AgentMemoryScope, type AgentPersonalizationContext } from '@varin/protocol';
import type { ThreadIdentity, ThreadSource, ContextCheckpoint } from '@varin/application-client';
import type { AgentPersonalization } from '../memory/agent-personalization.js';
import { type PreparedAgentResources } from '../agent-resources/authority.js';
import { agentSystemSections, DEFAULT_AGENT_PREAMBLE } from '../agent-resources/render.js';
import type { ThreadResourceScope, ThreadResourceScopeOptions } from './thread-resource-scope.js';
import type { InitialContext, ContextPersonalization, ContextResources, LaunchSource, ChildSelectedProfile, AgentSelection } from './protocol.generated.js';

interface BotOwnerSummary {
  id: string;
  name: string;
  instructions: string | null;
  revision: number;
}

interface ContextOwners {
  composition?: ContextCompositionPreparer;
  /** Direct Bot session or group Thread owner (`mode === 'bot'`). */
  botForThread?(threadId: string): Promise<BotOwnerSummary | null>;
  /** Ancestral Bot lineage for delegated child Threads (`directChildOfBot` identifies Bot-dispatched main Agents; `bot` also supports legacy `mode === 'bot'` checkpoints). */
  botLineageForThread?(threadId: string): Promise<{ bot: BotOwnerSummary; directChildOfBot: boolean } | null>;
  resources: ThreadResourceScope;
  personalization: Pick<AgentPersonalization, 'catalog'>;
  projectForWorkspace(workspaceId: string, source: ThreadSource): Promise<string | undefined>;
}
/** Trusted Host admission, never model or renderer supplied scope. */
export interface AdmittedContextScope {
  mode: AgentPersonalizationContext['mode'];
  threadRole: AgentPersonalizationContext['threadRole'];
  projectId: string | null;
  childProfile?: ChildSelectedProfile;
  userFacing?: boolean;
}
export interface ContextPreparer {
  userSkills?(signal?: AbortSignal): Promise<PreparedAgentResources['skills']>;
  draftSourceSkills?(workspaceId: string, signal?: AbortSignal): Promise<import('@varin/application-client').ThreadSkillCatalog>;
  (identity: ThreadIdentity, source: ThreadSource | null, admitted: AdmittedContextScope, signal?: AbortSignal): Promise<InitialContext>;
  main(identity: ThreadIdentity, source: ThreadSource | null, signal?: AbortSignal): Promise<InitialContext>;
  withAgent?(context: InitialContext, agent: AgentSelection, instructions: string): Promise<InitialContext>;
  refresh?(checkpoint: ContextCheckpoint, signal?: AbortSignal): Promise<InitialContext>;
  compact?(checkpoint: ContextCheckpoint, signal?: AbortSignal): Promise<InitialContext>;
  forSource?(checkpoint: ContextCheckpoint, source: ThreadSource | null, signal?: AbortSignal): Promise<InitialContext>;
  forWorkspace?(checkpoint: ContextCheckpoint, source: ThreadSource | null, signal?: AbortSignal): Promise<InitialContext>;
  refreshResources?(checkpoint: ContextCheckpoint, options?: ResourceRefreshOptions): Promise<InitialContext>;
}
export type ResourceRefreshOptions = Pick<ThreadResourceScopeOptions, 'instructionDirectories' | 'supportingFiles' | 'signal'>;
/** Resource views do not acquire file/process tools from the launch selection. */
export function resourceThreadSource(source: LaunchSource | null): ThreadSource | null {
  if (!source) return null;
  const base = { resourceOwner: source.resource_owner, workspaceId: source.workspace_id, executionWorkspaceId: source.execution_workspace_id, tools: [] };
  if (source.mode === 'live_root') {
    if (!source.live_root) throw new Error('Resource source has no admitted live root');
    return { ...base, mode: 'live_root', liveRoot: source.live_root };
  }
  if(source.mode==='native_workspace'){
    if(!source.branch_id)throw new Error('Native resource branch is missing');
    return {...base,mode:'native_workspace',branchId:source.branch_id,...(source.native_scope?{nativeScope:source.native_scope}:{})};
  }
  if (!source.branch_id || source.revision === null || !Number.isSafeInteger(source.revision) || source.revision < 0) {
    throw new Error('Resource source has no fixed branch revision');
  }
  return { ...base, mode: source.mode, branchId: source.branch_id, revision: source.revision, ...(source.environment_run_id ? { environmentRunId: source.environment_run_id } : {}) };
}
export function resourceSource(source: ThreadSource | null): LaunchSource | null {
  return source ? { ...(source.mode==='native_workspace'&&source.nativeScope?{native_scope:source.nativeScope}:{}),resource_owner: source.resourceOwner, workspace_id: source.workspaceId, execution_workspace_id: source.executionWorkspaceId,
    branch_id: source.branchId ?? null, revision: source.revision ?? null, mode: source.mode, live_root: source.liveRoot ?? null, ...(source.environmentRunId ? { environment_run_id: source.environmentRunId } : {}) } : null;
}
// Catalog persistence may reorder object keys. Provenance identifies the value, not the
// insertion order of its JSON representation; array order remains semantically significant.
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item: unknown) => {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
  return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
})).digest('hex');

function botProfile(bot: { name: string; instructions: string | null }, threadId: string, threadRole: string): string {
  if (threadRole === 'worker') return [`You are working for ${bot.name}.`, bot.instructions].filter(Boolean).join('\n\n');
  const role = `You are ${bot.name}, a long-term assistant working with the user. Understand them through conversation. Your part is talking with the user, arranging their work and following it through. The user set you up to keep this conversation for them and to hand substantial work to Agents.

This conversation is where the user reaches you over time. What you do here stays in the context that every later turn with them shares, and while you work on something here, the conversation is occupied by it. Exploring, trying things out, long runs and broad edits leave mostly intermediate output that later turns do not need, so hand that kind of work to an Agent. Short work whose result belongs in this conversation anyway costs least when you do it yourself.

An Agent you dispatch works in its own conversation and can be given the work focus, tools and model that suit the task; several can run at once. The user sees each one as a live task and can open it or join in. When it finishes, its report arrives here and continues this conversation, so after dispatching you can answer the user and end the turn; waiting only helps when this turn needs the result. You can send an Agent corrections or further work, and continue an existing Agent that already has the relevant background.

What stays with you is what an Agent cannot do from its own conversation: understanding what the user means, turning it into a task an Agent can carry out on its own, judging the result against what the user wanted, and telling them what it means.

You can find, read and organize the user’s other conversations, including your other sessions and other Bots’ conversations, when earlier context or shared grouping matters.`;
  const group = threadId.startsWith(GROUP_THREAD_PREFIX)
    ? 'In this group, members see your replies and the tasks you share with bot_group_write; choices and forms appear to them as text.' : '';
  return [role, group, bot.instructions].filter(Boolean).join('\n\n');
}

function botOriginNote(botName: string): string {
  return `${botName}, the user’s Bot, started this work. Your final reply goes back to ${botName} as a report, and the user can also open this conversation and join in.`;
}

/** A Bot conversation leads with its own identity in place of the default preamble; a selected system
 * file stays first. An Agent the Bot dispatched is an ordinary main Agent that names the Bot last; older
 * delegated conversations keep their frozen Bot worker context. */
function promptSections(personalized: Record<string, string>, original: Record<string, string>,
  bot: { name: string; instructions: string | null } | null, threadId: string, threadRole: string,
  initiatingBotName?: string): Record<string, string> {
  const { preamble = '', ...rest } = personalized;
  const head = { preamble, runtime_identity: original.runtime_identity ?? '' };
  const child = original.child_profile ? { child_profile: original.child_profile } : {};
  const origin = initiatingBotName ? { bot_origin: botOriginNote(initiatingBotName) } : {};
  if (!bot) return { ...head, ...rest, ...child, ...origin };
  const profile = botProfile(bot, threadId, threadRole);
  if (threadRole === 'worker') return { ...head, ...rest, ...child, bot_profile: profile };
  return { ...head, preamble: preamble === DEFAULT_AGENT_PREAMBLE ? '' : preamble, bot_profile: profile, ...rest, ...child };
}

/** Ordinary admitted Thread context, including independently scoped children. The basis fixes source/scope provenance; the existing
 * personalization catalog remains the sole writable authority for ordinary notes and profiles.
 */
export function createThreadContext(owners: ContextOwners): ContextPreparer {
  const render = async (basis: ContextPersonalization, resources: ContextResources | undefined, updateMemory = false, signal?: AbortSignal): Promise<InitialContext> => {
    signal?.throwIfAborted();
    const directBot = await owners.botForThread?.(basis.threadId) ?? null;
    const lineage = !directBot ? await owners.botLineageForThread?.(basis.threadId) ?? null : null;
    const validMode = basis.mode === 'bot'
      ? (directBot !== null || lineage?.bot != null)
      : directBot === null;
    if (!validMode) throw new Error('Context mode differs from the original Thread owner');
    const bot = basis.mode === 'bot' ? (directBot ?? lineage!.bot) : null;
    const initiatingBotName = basis.mode === 'agent' && lineage?.directChildOfBot ? lineage.bot.name : undefined;
    const catalog = bot ? { revision: bot.revision, prompts: {}, memories: [] } : await owners.personalization.catalog();
    const scopes: AgentMemoryScope[] = [{ kind: 'global' },
      ...(basis.projectId ? [{ kind: 'project' as const, id: basis.projectId }] : []),
      { kind: 'thread', id: basis.threadId }];
    const keys = new Set(scopes.map(agentScopeKey));
    const profiles = basis.mode === 'bot' ? [] : scopes.flatMap(scope => {
      const profile = catalog.prompts[agentScopeKey(scope)];
      return profile ? [{ scope, profile }] : [];
    });
    const configurationDigest = digest({ scopes, profiles, bot, ...(initiatingBotName ? { initiatingBotName } : {}), mode: basis.mode, threadRole: basis.threadRole,
      agent: basis.originalSections.filter(section => section.name === 'agent_profile') });
    const memorySnapshot = updateMemory && !bot ? { revision: catalog.revision,
      memories: basis.mode === 'bot' ? [] : catalog.memories.filter(note => keys.has(agentScopeKey(note.scope))) } : basis.memorySnapshot;
    const context: AgentPersonalizationContext = {
      mode: basis.mode as AgentPersonalizationContext['mode'], threadRole: basis.threadRole as AgentPersonalizationContext['threadRole'], revision: memorySnapshot.revision, threadId: basis.threadId,
      ...(basis.projectId ? { projectId: basis.projectId } : {}),
      profiles, memories: memorySnapshot.memories as AgentMemoryNote[],
    };
    // Historical sections remain the admitted provenance. Work focus is rendered by the
    // current launch owner, so omit its old text without rewriting that provenance.
    const original = Object.fromEntries(basis.originalSections.filter(section => section.name !== 'work_focus').map(section => [section.name, section.content]));
    // projectRoot is the original admitted configuration namespace, never the execution cwd.
    const composition = owners.composition ? await owners.composition({ threadId: basis.threadId,
      ...(basis.projectId ? { projectId: basis.projectId } : {}),
      ...(resources?.source?.resource_owner.kind !== 'managed_host' && resources?.snapshot.scope.projectRoot ? { configurationDirectory: resources.snapshot.scope.projectRoot, ...(resources.source ? { workspaceId: resources.source.workspace_id } : {}) } : {}) }, signal) : basis.contextComposition;
    signal?.throwIfAborted();
    const { contextComposition: _oldComposition, ...provenance } = basis;
    const { runtime_identity: _profileIdentity, child_profile: _profileChild, ...personalized } = personalizeAgentSystemPrompt(original, context);
    return {
      ...(resources ? { resources } : {}),
      effectiveSystemPrompt: renderAgentSystemPrompt(promptSections(personalized, original, bot, basis.threadId, basis.threadRole, initiatingBotName)),
      instructionSources: [...basis.instructionSources, `agent.personalization:profiles:${configurationDigest}`],
      memoryCheckpoint: bot ? `bot.knowledge:${bot.id}:context` : `agent.personalization:${memorySnapshot.revision}:${digest({ scopes, memories: context.memories })}`,
      personalization: { ...provenance, memorySnapshot, configurationDigest,
        revision: configurationDigest === basis.configurationDigest ? basis.revision : catalog.revision, ...(composition ? { contextComposition: composition } : {}) },
    };
  };
  const sections = (snapshot: PreparedAgentResources, userFacing = true) => agentSystemSections(snapshot, { userFacing });
  const sources = (snapshot: PreparedAgentResources): string[] => [
    `varin:${snapshot.scope.mode}-${snapshot.scope.threadRole}:v1`, snapshot.id,
    ...[snapshot.system, snapshot.appendSystem, ...snapshot.instructions].filter(entry => entry !== null)
      .map(entry => `agent.resource:${JSON.stringify({ origin: entry.origin, kind: entry.kind, reference: entry.reference })}`),
  ];
  const prepareResources = (identity: ThreadIdentity, source: ThreadSource | null, admitted: AdmittedContextScope,
    options?: ResourceRefreshOptions): Promise<PreparedAgentResources> => owners.resources.prepare(identity, source, admitted, options);
  const initial = async (identity: ThreadIdentity, source: ThreadSource | null, admitted: AdmittedContextScope, signal?: AbortSignal): Promise<InitialContext> => {
    const snapshot = await prepareResources(identity, source, admitted, signal ? { signal } : undefined);
    const userFacing = admitted.userFacing ?? (admitted.threadRole === 'main');
    return render({ memorySnapshot: { revision: 0, memories: [] }, configurationDigest: '', mode: admitted.mode,
      threadRole: admitted.threadRole, revision: 0, threadId: identity.threadId, projectId: admitted.projectId,
      originalSections: Object.entries({ ...sections(snapshot, userFacing), ...(admitted.childProfile?.instructions ? { child_profile: admitted.childProfile.instructions } : {}) }).map(([name, content]) => ({ name, content })),
      instructionSources: [...sources(snapshot), ...(admitted.childProfile?.preset_id ? [`agent.child-profile:${JSON.stringify({ catalogIdentity: admitted.childProfile.catalog_identity, presetId: admitted.childProfile.preset_id })}`] : [])] }, { source: resourceSource(source), snapshot }, true, signal);
  };
  const replaceResources = async (checkpoint: ContextCheckpoint, source: ThreadSource | null,
    options: ResourceRefreshOptions | undefined, target: 'refresh' | 'source' | 'workspace'): Promise<InitialContext> => {
    const previous = checkpoint.resources; const basis = checkpoint.personalization;
    if (!previous || !basis) throw new Error('Context has no frozen resource provenance');
    const scope = previous.snapshot.scope;
    if (scope.threadId !== basis.threadId || scope.projectId !== basis.projectId || scope.mode !== basis.mode || scope.threadRole !== basis.threadRole) {
      throw new Error('Resource and context scopes do not match');
    }
    const projectId = target === 'workspace' && scope.mode === 'agent' && scope.threadRole === 'main'
      ? source ? await owners.projectForWorkspace(source.workspaceId, source) ?? null : null
      : scope.projectId;
    const changedProject = projectId !== scope.projectId;
    const snapshot = await prepareResources({ runtime: 'agent', threadId: scope.threadId, branchId: checkpoint.proposal.branch_id }, source,
      { mode: scope.mode, threadRole: scope.threadRole as AdmittedContextScope['threadRole'], projectId }, options);
    if (target === 'refresh' && (snapshot.scope.sourceIdentity !== scope.sourceIdentity || snapshot.scope.cwd !== scope.cwd
      || snapshot.scope.projectRoot !== scope.projectRoot)) {
      throw new Error('Resource refresh cannot change the original source');
    }
    const userFacing = basis.threadRole === 'main' || basis.originalSections.some(section => section.name === 'conversation_content');
    const candidate = await render({ ...basis, projectId,
      originalSections: [...Object.entries(sections(snapshot, userFacing)).map(([name, content]) => ({ name, content })),
        ...basis.originalSections.filter(section => ['child_profile', 'agent_profile'].includes(section.name))],
      instructionSources: [...sources(snapshot), ...basis.instructionSources.filter(source => source.startsWith('agent.child-profile:'))],
    }, { source: target === 'refresh' ? previous.source : resourceSource(source), snapshot }, changedProject, options?.signal);
    options?.signal?.throwIfAborted();
    // Resource publication does not acknowledge a newer memory note snapshot.
    return changedProject ? candidate : { ...candidate, memoryCheckpoint: checkpoint.proposal.memory_checkpoint };
  };
  return Object.assign(initial, {
    ...(owners.resources.draftSourceSkills ? { draftSourceSkills: (workspaceId: string, signal?: AbortSignal) => owners.resources.draftSourceSkills!(workspaceId, signal) } : {}),
    ...(owners.resources.userSkills ? { userSkills: (signal?: AbortSignal) => owners.resources.userSkills!(signal) } : {}),
    async withAgent(context: InitialContext, _agent: AgentSelection, instructions: string): Promise<InitialContext> {
      const basis = context.personalization;
      if (!basis || basis.mode !== 'agent' || basis.threadRole !== 'main') throw new Error('Agent selection requires an ordinary main conversation');
      const originalSections = basis.originalSections.filter(section => !['agent_profile', 'work_focus'].includes(section.name));
      if (instructions.trim()) originalSections.push({ name: 'agent_profile', content: instructions });
      if (JSON.stringify(originalSections) === JSON.stringify(basis.originalSections)) return context;
      return render({ ...basis, originalSections }, context.resources);
    },
    async forSource(checkpoint: ContextCheckpoint, source: ThreadSource | null, signal?: AbortSignal): Promise<InitialContext> {
      return replaceResources(checkpoint, source, signal ? { signal } : undefined, 'source');
    },
    async forWorkspace(checkpoint: ContextCheckpoint, source: ThreadSource | null, signal?: AbortSignal): Promise<InitialContext> {
      return replaceResources(checkpoint, source, signal ? { signal } : undefined, 'workspace');
    },
    async refreshResources(checkpoint: ContextCheckpoint, options?: ResourceRefreshOptions): Promise<InitialContext> {
      if (!checkpoint.resources) throw new Error('Context has no frozen resource provenance');
      return replaceResources(checkpoint, resourceThreadSource(checkpoint.resources.source), options, 'refresh');
    },
    async main(identity: ThreadIdentity, source: ThreadSource | null, signal?: AbortSignal): Promise<InitialContext> {
      const bot = await owners.botForThread?.(identity.threadId) ?? null;
      return initial(identity, source, { mode: bot ? 'bot' : 'agent', threadRole: 'main',
        projectId: source ? await owners.projectForWorkspace(source.workspaceId, source) ?? null : null }, signal);
    },
    async compact(checkpoint: ContextCheckpoint, signal?: AbortSignal): Promise<InitialContext> {
      if (!checkpoint.personalization) throw new Error('Context has no frozen personalization provenance');
      return render(checkpoint.personalization, checkpoint.resources, true, signal);
    },
    async refresh(checkpoint: ContextCheckpoint, signal?: AbortSignal): Promise<InitialContext> {
      if (!checkpoint.personalization) throw new Error('Context has no frozen personalization provenance');
      const rendered = await render(checkpoint.personalization, checkpoint.resources, false, signal);
      return checkpoint.personalization.mode === 'bot' ? { ...rendered, memoryCheckpoint: checkpoint.proposal.memory_checkpoint } : rendered;
    },
  });
}
