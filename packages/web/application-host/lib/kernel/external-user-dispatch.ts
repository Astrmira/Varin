import { createHash } from 'node:crypto';
import { freezeProjectSourceSelection, type ContentReference, type ExternalConversation, type ExternalUserDispatchCatalog,
  type ExternalUserDispatchInput, type ExternalUserDispatchReceipt, type ProjectEntry, type ThreadIdentity } from '@varin/application-client';
import type { ExternalAgentsService } from '../external-agents/service.js';
import type { ConversationOrganizationService } from '../conversation-organization/service.js';
import type { ModelsService } from '../models/service.js';
import { readDelegationModelCatalog } from '../models/delegation-catalog.js';
import { currentRequestPrincipal } from './request-principal.js';
import { ThreadPreAdmissionError, type ThreadAdapter } from './thread-adapter.js';
import type { ChildProjectSourcePreparer } from './child-project-source.js';
import type { SourceDirectory } from './thread-sources.js';
import type { ThreadAttachmentOwner } from './thread-attachments.js';

const bad = (message: string): never => { throw new ThreadPreAdmissionError(Object.assign(new Error(message), { code: 'handoff-invalid' })); };
const string = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
const list = (value: unknown) => value === undefined || Array.isArray(value) && value.every(string) && new Set(value).size === value.length;

export function parseExternalUserDispatch(input: unknown): ExternalUserDispatchInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return bad('Select a source conversation and task');
  const v = input as Record<string, unknown>;
  const destination = v.destination as Record<string, unknown> | undefined;
  if (Object.keys(v).some(key => !['conversationId', 'key', 'purpose', 'text', 'name', 'destination', 'projectId', 'workMode', 'itemIds', 'attachments'].includes(key))
    || !string(v.conversationId) || !string(v.key) || !string(v.text) || v.name !== undefined && !string(v.name)
    || v.purpose !== 'assist' && v.purpose !== 'handoff' || v.projectId !== null && !string(v.projectId)
    || !['read_only', 'shared', 'isolated_write'].includes(String(v.workMode)) || !list(v.itemIds) || !list(v.attachments)
    || !destination || typeof destination !== 'object' || Array.isArray(destination)
    || (destination.kind === 'thread'
      ? !string(destination.model) || destination.thinking !== undefined && !string(destination.thinking)
        || Object.keys(destination).some(key => !['kind', 'model', 'thinking'].includes(key))
      : destination.kind !== 'external' || !string(destination.configurationId)
        || Object.keys(destination).some(key => !['kind', 'configurationId'].includes(key))
        || v.workMode !== 'shared' || v.purpose === 'assist'))
    return bad('Select an available handoff model, working mode and source');
  if (v.purpose === 'assist' && (v.projectId !== null || v.workMode !== 'read_only' || v.attachments !== undefined))
    return bad('Draft assistance uses only the selected text and history');
  return v as unknown as ExternalUserDispatchInput;
}

const ownerOf = (source: ExternalConversation) => source.executionSource?.resource_owner ?? { kind: 'local' as const };
type Owners = {
  external: ExternalAgentsService;
  threads: ThreadAdapter;
  organization: ConversationOrganizationService;
  projects(): Promise<ProjectEntry[]>;
  models: ModelsService;
  directory: Pick<SourceDirectory, 'resolve'>;
  prepareProject: ChildProjectSourcePreparer;
  attachments: ThreadAttachmentOwner;
};

/** A user can start a real Workbench task from an external conversation. The
 * original harness supplies context and a work location. The recipient's
 * normal creation and input owners retain each operation by its original key. */
export function createExternalUserDispatch(owners: Owners) {
  async function authorize(id: string, signal: AbortSignal) {
    const source = await owners.external.inspect(id, signal);
    if (source.deleted || (source.principalId ?? null) !== (currentRequestPrincipal() ?? null))
      throw Object.assign(new Error('The original external conversation is unavailable'), { code: 'forbidden' });
    return source;
  }
  async function content(source: ExternalConversation, input: ExternalUserDispatchInput, signal: AbortSignal) {
    const ids = new Set(input.itemIds ?? []);
    const selected = new Map<string, string>();
    let before: number | undefined;
    while (ids.size !== selected.size) {
      const page = await owners.external.read(source.id, before, signal);
      for (const item of page.items) if (ids.has(item.id) && item.complete && ['user', 'assistant', 'notice'].includes(item.kind))
        selected.set(item.id, item.text);
      if (!page.previous || page.previous === before) break;
      before = page.previous;
    }
    if (selected.size !== ids.size) return bad('Some selected messages are unavailable. Review the original conversation and select them again.');
    const text = (input.itemIds ?? []).map(id => selected.get(id)).join('\n\n');
    const reference: ContentReference = { ref: `external-handoff:${input.key}`, title: source.title,
      source: { kind: 'external', conversationId: source.id, ...(input.itemIds ? { itemIds: input.itemIds } : {}) },
      text: text || JSON.stringify({ tool: 'read_thread', arguments: { threadId: source.id, query: { kind: 'recent' } } }) };
    return [reference];
  }
  async function copyAttachments(sourceId: string, refs: string[], key: string, signal: AbortSignal,
    upload: (metadata: { key: string; filename: string; mimeType: string; byteLength: number }, stream: AsyncIterable<Uint8Array>) => Promise<{ ref: string }>) {
    const copied = [];
    for (const ref of refs) {
      const { attachment, stream } = await owners.external.readAttachment(sourceId, ref, signal);
      const { filename, mimeType, byteLength } = attachment;
      copied.push({ ref: (await upload({ key: `${key}:attachment:${ref}`, filename, mimeType, byteLength }, stream)).ref });
    }
    return copied;
  }
  return {
    async catalog(id: string, signal: AbortSignal): Promise<ExternalUserDispatchCatalog> {
      const source = await authorize(id, signal);
      const [models, projects, settings] = await Promise.all([
        readDelegationModelCatalog(owners.models, { enabled: false }),
        owners.projects(), owners.external.settings(signal, ownerOf(source), true),
      ]);
      return { directory: source.cwd,
        projects: projects.map(project => ({ id: project.id, name: project.label || project.path, path: project.path })),
        models: models.candidates.map(({ id, name, channelName, thinkingLevels, defaultThinkingLevel }) => ({ id, name, channelName, thinkingLevels, defaultThinkingLevel })),
        executors: settings.agents.filter(agent => agent.enabled && agent.availability !== 'disabled' &&
          (agent.availability !== 'auto' || settings.discoveredAgentIds?.includes(agent.id))).map(({ id, name }) => ({ id, name })),
      };
    },
    async dispatch(input: ExternalUserDispatchInput, signal: AbortSignal): Promise<ExternalUserDispatchReceipt> {
      const source = await authorize(input.conversationId, signal);
      const owner = source.principalId ?? null;
      const project = input.projectId === null ? undefined : (await owners.projects()).find(project => project.id === input.projectId);
      if (input.projectId !== null && !project) return bad('The selected project is unavailable');
      const location = input.purpose === 'assist' ? null : project ? { path: project.path, resourceOwner: project.source?.resourceOwner ?? { kind: 'local' as const } }
        : { path: source.cwd, resourceOwner: ownerOf(source) };
      const organization = input.purpose === 'assist' ? undefined : await owners.organization.read(owner, { limit: 1 }, signal).then(async snapshot => {
        if (project) {
          const container = snapshot.containers.find(container => container.projectId === project.id);
          return container && { containerId: container.id };
        }
        const entry = await owners.organization.entry(owner, { kind: 'external', id: source.id }, signal);
        return { containerId: entry.position.containerId };
      });
      const key = 'external-handoff:' + createHash('sha256').update(JSON.stringify([source.id, input.key])).digest('hex');
      const contentReferences = await content(source, input, signal);
      if (input.destination.kind === 'external') {
        const target = await owners.external.create({ key, configurationId: input.destination.configurationId,
          ...(input.name ? { title: input.name } : {}), ...(location ? { source: location } : {}), ...(organization ? { organization } : {}) }, owner);
        const attachments = await copyAttachments(source.id, input.attachments ?? [], key, signal,
          (metadata, stream) => owners.external.uploadAttachment(target.id, metadata, stream, signal));
        const turn = await owners.external.send(target.id, key, { text: input.text, attachments, contentReferences });
        return { kind: 'external', id: target.id, turnId: turn.id };
      }
      const selected = input.destination;
      const model = (await readDelegationModelCatalog(owners.models, { enabled: false }, selected.model)).candidates[0];
      const thinking = model?.thinkingLevels.find(level => level === selected.thinking);
      if (!model || selected.thinking && !thinking) return bad('The selected model or thinking level is unavailable');
      const target: ThreadIdentity = await owners.threads.create(key, organization ? { organization } : undefined);
      if (input.name) {
        const snapshot = await owners.threads.snapshot(target);
        if (!snapshot.thread.title || snapshot.thread.title === 'New thread') {
          await owners.threads.update({ runtime: 'agent', threadId: target.threadId, key: key + ':name', title: input.name,
            expectedRevision: snapshot.thread.revision });
        }
      }
      const workspace = !location ? null : project
        ? (await owners.prepareProject({ id: project.id, name: project.label || project.path, path: project.path,
          resource_owner: location.resourceOwner, selection: freezeProjectSourceSelection(project) }, target, key, input.workMode, null, signal)).source
        : await owners.directory.resolve(location, signal).then(resolved => owners.threads.prepareSource({
          ...target, key, workspaceId: resolved.workspaceId, resourceOwner: resolved.resourceOwner,
          mode: input.workMode === 'shared' ? 'live_root' : input.workMode === 'read_only' ? 'fixed_branch' : 'materialized',
          content: { mode: 'saved-files' }, captureScopes: [],
        }, signal)).then(prepared => prepared.source);
      const attachments = await copyAttachments(source.id, input.attachments ?? [], key, signal,
        (metadata, stream) => owners.attachments.upload(target, metadata, stream, signal));
      signal.throwIfAborted();
      const receipt = await owners.threads.submit({ ...target, key, expectedHead: null, text: input.text, source: workspace,
        model: { providerId: model.providerId, modelId: model.modelId, ...(thinking ? { thinkingLevel: thinking } : {}) },
        attachments, contentReferences });
      return { kind: 'thread', identity: target, runId: receipt.run_id };
    },
  };
}
