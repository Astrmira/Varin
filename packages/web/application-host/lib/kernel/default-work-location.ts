import type { AgentRuntimeClient } from './agent-runtime-client.js';
import path from 'node:path';
import { resourceThreadSource } from './thread-context.js';
import { freezeProjectSourceSelection, parseWorkspaceLocations, parseDefaultWorkspaceLocationId, workspaceLocationSource,
  type ThreadLocationDirectory, type ProjectEntry, type ProjectSourceSelection, type ThreadIdentity, type ThreadPrepareSource, type ThreadPreparedSource } from '@varin/application-client';
import type { SourceResourceOwner, ThreadSummary } from '@varin/protocol';
import { isDeepStrictEqual } from 'node:util';
import type { SourceDirectory } from './thread-sources.js';
import { SourceAdmissionError } from './source-admission-error.js';
import type { DocumentRootGuard } from '../documents/allowed-roots.js';
import { canonicalizePathIdentity } from '../workspace/path-safety.js';
import type { ChildWorkMode, WorkbenchLocation } from './protocol.generated.js';

/** A Bot owns its data directory even when a deployment only exposes a separate
 * workspace for tools. Choose a starting path before ordinary source admission. */
export function createBotWorkingDirectoryResolver(workspace: { root: string; lockdown: boolean }, allowedRoot: DocumentRootGuard) {
  return async (homeDir: string): Promise<string> => {
    if (!workspace.lockdown) return homeDir;
    const home = await canonicalizePathIdentity(homeDir, { allowMissing: true });
    return await allowedRoot(home) ? home : workspace.root;
  };
}

/** Only for a first use, after branch history/explicit chat-only and task limits
 * have been considered. Never substitute the coordinator when a saved owner is unavailable. */
export function preferredWorkLocation(settings: { workspaceLocations?: unknown; defaultWorkspaceLocationId?: unknown }, projects: ProjectEntry[]) {
  const id = parseDefaultWorkspaceLocationId(settings.defaultWorkspaceLocationId ?? null);
  if (id === null) return null;
  const selected = parseWorkspaceLocations(settings.workspaceLocations).find(row => row.id === id);
  if (!selected) throw new Error('The default workspace location is no longer saved; choose another location');
  return { ...workspaceLocationSource(selected, projects), ...(selected.kind === 'project' ? { projectId: selected.projectId } : {}) };
}

type WorkLocation = { resourceOwner: SourceResourceOwner; path: string; workspaceId?: string | null; projectId?: string; selection?: ProjectSourceSelection; requiresProjectContext?: boolean };
export type LazyDefaultWorkLocation = { resourceOwner: SourceResourceOwner; path: string; workspaceId?: string };
export type DefaultWorkLocationSelection = ThreadPreparedSource['source'] | { lazyWorkLocation: LazyDefaultWorkLocation } | null;
type DispatchWorkLocation = { parentRunId: string; sourcePath?: string; workMode: ChildWorkMode; defaultLocation?: WorkbenchLocation };
type InitialWorkLocation = ThreadPreparedSource | { lazyWorkLocation: LazyDefaultWorkLocation } | null;

export function workbenchDefaultLocation(settings: Parameters<typeof preferredWorkLocation>[0], projects: ProjectEntry[],
  fallback: LazyDefaultWorkLocation, managedOnly = false): WorkLocation {
  const preferred = preferredWorkLocation(settings, projects);
  return !preferred || (managedOnly && preferred.resourceOwner.kind === 'local') ? fallback : preferred;
}

export function frozenWorkbenchLocation(location: WorkLocation): WorkbenchLocation {
  return { path: location.path, resource_owner: location.resourceOwner,
    ...(location.workspaceId ? { workspace_id: location.workspaceId } : {}),
    ...(location.projectId ? { project_id: location.projectId } : {}),
    ...(location.selection ? { selection: location.selection } : {}) };
}

async function resolveWorkLocation(location: WorkLocation, directory: Pick<SourceDirectory, 'resolve'>, signal?: AbortSignal) {
  const selected = location.selection?.mode === 'native_workspace'
    ? { resourceOwner: location.resourceOwner, workspaceId: location.selection.workspaceId }
    : await directory.resolve({ resourceOwner: location.resourceOwner, path: location.path }, signal);
  if (!isDeepStrictEqual(location.resourceOwner, selected.resourceOwner) || location.workspaceId && selected.workspaceId !== location.workspaceId) {
    throw new SourceAdmissionError('source_changed');
  }
  return { resourceOwner: selected.resourceOwner, workspaceId: selected.workspaceId,
    mode: location.selection?.mode ?? 'live_root', ...(location.selection ? { selection: location.selection } : {}),
  } as const;
}

export function listWorkLocations(settings: { workspaceLocations?: unknown; defaultWorkspaceLocationId?: unknown },
  projects: ProjectEntry[], servicePath: string, providerDefault?: LazyDefaultWorkLocation, managedOnly = false): ThreadLocationDirectory & { projects: ThreadLocationDirectory['locations'] } {
  const favorites = parseWorkspaceLocations(settings.workspaceLocations ?? []);
  const defaultId = parseDefaultWorkspaceLocationId(settings.defaultWorkspaceLocationId ?? null);
  const providerLocation = providerDefault && { id: 'deployment:workspace', name: 'Managed workspace', ...providerDefault };
  const locations = [...(providerLocation ? [providerLocation] : []), ...favorites.map(row => {
      if (row.kind === 'project' && !projects.some(project => project.id === row.projectId)) {
        return { id: row.id, name: row.projectId, unavailable: 'Project no longer registered' };
      }
      const { name, resourceOwner, path, workspaceId, selection } = workspaceLocationSource(row, projects);
      return { id: row.id, name, resourceOwner, path, ...(workspaceId ? { workspaceId } : {}), ...(selection ? { selection } : {}) };
    })].filter(location => !managedOnly || 'resourceOwner' in location && location.resourceOwner.kind === 'managed_host');
  return { servicePath, defaultId: (managedOnly && !locations.some(location => location.id === defaultId) ? null : defaultId) ?? providerLocation?.id ?? null,
    projects: projects.filter(project => (!managedOnly || project.source?.resourceOwner.kind === 'managed_host') && !favorites.some(row => row.kind === 'project' && row.projectId === project.id)).map(project => {
      const id = `project:${project.id}`;
      return { id, ...workspaceLocationSource({ kind: 'project', id, projectId: project.id }, projects) };
    }),
    locations };
}

/** The ordinary native input and cold work paths share this resolver. A completed
 * branch, even with no source, is not eligible for creation preferences. */
export function createConversationWorkLocation({ agentRuntime, sourceDirectory, readWorkspaceSettings, prepare, botWorkingDirectory, servicePath, providerDefault, denyLocal }: {
  agentRuntime: Pick<AgentRuntimeClient, 'context' | 'launch' | 'sourceTools' | 'principalCanUseHostResources' | 'organizationCreationDefaults'>;
  sourceDirectory: Pick<SourceDirectory, 'resolve'>;
  readWorkspaceSettings(): Promise<{ projects: ProjectEntry[]; workspaceLocations?: unknown; defaultWorkspaceLocationId?: unknown }>;
  prepare(input: ThreadPrepareSource, signal?: AbortSignal): Promise<ThreadPreparedSource>;
  botWorkingDirectory(id: string): Promise<string>;
  servicePath: string;
  providerDefault?: LazyDefaultWorkLocation;
  denyLocal?(): never;
}) {
  async function creationLocation(thread: ThreadSummary, signal?: AbortSignal): Promise<WorkLocation> {
    const defaults = await agentRuntime.organizationCreationDefaults(thread.thread_id, signal);
    if (defaults?.source) return { ...defaults.source, ...(defaults.projectId ? { requiresProjectContext: true } : {}) };
    if (defaults?.projectId) {
      const project = (await readWorkspaceSettings()).projects.find(project => project.id === defaults.projectId);
      if (!project) throw new Error('The conversation’s original default project is no longer registered. Select a source explicitly.');
      return { path: project.path, resourceOwner: project.source?.resourceOwner ?? { kind: 'local' },
        ...(project.source ? { workspaceId: project.source.workspaceId } : {}), selection: freezeProjectSourceSelection(project) };
    }
    if (thread.bot_id) {
      return providerDefault ?? { resourceOwner: { kind: 'local' }, path: await botWorkingDirectory(thread.bot_id) };
    }
    const saved = await readWorkspaceSettings();
    return workbenchDefaultLocation(saved, saved.projects,
      providerDefault ?? { resourceOwner: { kind: 'local' }, path: servicePath }, !!denyLocal);
  }

  async function initialLocation(identity: ThreadIdentity, saved: WorkLocation, signal?: AbortSignal,
    mode?: 'materialized' | 'live_root'): Promise<InitialWorkLocation> {
    if (saved.resourceOwner.kind === 'local') denyLocal?.();
    if (!mode && !saved.selection && !saved.requiresProjectContext) {
      return { lazyWorkLocation: { resourceOwner: saved.resourceOwner, path: saved.path, ...(saved.workspaceId ? { workspaceId: saved.workspaceId } : {}) } };
    }
    const location = await resolveWorkLocation(saved, sourceDirectory, signal);
    const key = `creation-location:${identity.threadId}:${identity.branchId}`;
    return prepare({ ...identity, key, ...location, ...(mode ? { mode } : {}), content: { mode: 'saved-files' }, captureScopes: [] }, signal);
  }

  const forDispatch = async (identity: ThreadIdentity, thread: ThreadSummary, dispatch: DispatchWorkLocation,
    signal: AbortSignal): Promise<InitialWorkLocation> => {
    if (!await agentRuntime.principalCanUseHostResources?.(thread.principal_id)) return null;
    const frozen = dispatch.defaultLocation;
    const fallback = frozen && { resourceOwner: frozen.resource_owner, path: frozen.path,
      ...(frozen.workspace_id ? { workspaceId: frozen.workspace_id } : {}),
      ...(frozen.selection ? { selection: frozen.selection } : {}) };
    if (dispatch.sourcePath === undefined) {
      if (!fallback) throw new SourceAdmissionError('source_unavailable');
      return initialLocation(identity, fallback, signal);
    }
    const parent = (await agentRuntime.launch(dispatch.parentRunId, signal))?.selection;
    const parentDirectory = parent?.source?.live_root
      ? { resourceOwner: parent.source.resource_owner, path: parent.source.live_root.canonicalRoot }
      : parent?.lazy_work_location && { resourceOwner: parent.lazy_work_location.resource_owner, path: parent.lazy_work_location.path };
    const base = parentDirectory ?? fallback;
    if (!base) throw new SourceAdmissionError('source_unavailable');
    const paths = /^[A-Za-z]:[\\/]|^\\\\/.test(base.path) ? path.win32 : path.posix;
    const directory = paths.resolve(base.path, dispatch.sourcePath);
    return initialLocation(identity, { resourceOwner: parent?.source?.resource_owner ?? base.resourceOwner, path: directory }, signal,
      dispatch.workMode === 'isolated_write' ? 'materialized' : 'live_root');
  };
  const forConversation = async (identity: ThreadIdentity, thread: ThreadSummary, signal?: AbortSignal): Promise<DefaultWorkLocationSelection> => {
    const latest = thread.branches.find(branch => branch.branch_id === identity.branchId)?.latest_run;
    const checkpoint = await agentRuntime.context(identity.branchId, signal);
    const prior = latest ? (await agentRuntime.launch(latest.id, signal))?.selection : undefined;
    const inherited = checkpoint?.resources ? checkpoint.resources.source : prior?.source;
    if (inherited) {
      const source = resourceThreadSource(inherited);
      if (!source) throw new Error('The inherited execution source is unavailable');
      if (source.resourceOwner.kind === 'local' && source.mode !== 'fixed_branch') denyLocal?.();
      return { ...source, tools: await agentRuntime.sourceTools(source.mode, signal) };
    }
    if (thread.parent_thread_id || !await agentRuntime.principalCanUseHostResources?.(thread.principal_id)) return null;
    if (prior?.lazy_work_location && !inherited) {
      const { resource_owner: resourceOwner, path, workspace_id: workspaceId } = prior.lazy_work_location;
      if (resourceOwner.kind === 'local') denyLocal?.();
      return { lazyWorkLocation: { resourceOwner, path, ...(workspaceId ? { workspaceId } : {}) } };
    }
    if (latest || checkpoint?.resources) return null;
    const location = await initialLocation(identity, await creationLocation(thread, signal), signal);
    return location && 'source' in location ? location.source : location;
  };
  return Object.assign(forConversation, { forDispatch });
}
