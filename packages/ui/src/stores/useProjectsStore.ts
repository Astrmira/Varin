import { useSyncExternalStore } from 'react';
import { createStore, useStore } from 'zustand';
import type { ProjectEntry, ConversationOrganizationCommand } from '@varin/application-client';
import { isWorkFocusId, type WorkFocusId } from '@varin/protocol';
import type { DesktopSettings } from '@/lib/desktop';
import { fetchWebSettings, updateDesktopSettings } from '@/lib/persistence';
import { projectFolders, projectPathKey, parseProjectSourceBinding, projectResourceOwnerKey, parseVersionedProjectWorkspace } from '@varin/application-client';
import { getDeferredSafeStorage } from './utils/safeStorage';
import { useDirectoryStore } from './useDirectoryStore';
import { streamDebugEnabled } from '@/stores/utils/streamDebug';
import { PROJECT_COLORS } from '@/lib/projectMeta';
import {projectExecutionPath} from '@/lib/nativeWorkspace';
import { getHostSessionResource, runtimeFetch, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';
import { getRuntimeEndpointGeneration, getRuntimeApiBaseUrl } from '@varin/application-client';

/** Pick a color key that's least used among existing projects */
const pickAutoColor = (projects: ProjectEntry[]): string => {
  const colorKeys = PROJECT_COLORS.map((c) => c.key);
  const usageCounts = new Map<string, number>();
  for (const key of colorKeys) {
    usageCounts.set(key, 0);
  }
  for (const p of projects) {
    if (p.color && usageCounts.has(p.color)) {
      usageCounts.set(p.color, (usageCounts.get(p.color) ?? 0) + 1);
    }
  }
  // Find minimum usage, then pick randomly among those with min usage
  const minUsage = Math.min(...usageCounts.values());
  const candidates = colorKeys.filter((k) => usageCounts.get(k) === minUsage);
  return candidates[Math.floor(Math.random() * candidates.length)];
};

interface ProjectPathValidationResult {
  ok: boolean;
  normalizedPath?: string;
  reason?: string;
}

interface ProjectsStore {
  projects: ProjectEntry[];
  activeProjectId: string | null;
  manualProjectOrder: string[];

  addProject: (path: string, options?: { label?: string; id?: string; additionalPaths?: string[]; source?: ProjectEntry['source'] }) => Promise<ProjectEntry | null>;
  updateProjectFolders: (id: string, folders: string[], source?: ProjectEntry['source']) => Promise<void>;
  removeProject: (id: string) => Promise<void>;
  setActiveProject: (id: string | null) => Promise<boolean>;
  setActiveProjectIdOnly: (id: string | null) => void;
  renameProject: (id: string, label: string) => void;
  updateProjectMeta: (id: string, meta: {
    label?: string;
    icon?: string | null;
    color?: string | null;
    iconBackground?: string | null;
    defaultModel?: string | null;
    defaultWorkFocus?: WorkFocusId;
  }) => void;
  uploadProjectIcon: (id: string, file: File) => Promise<{ ok: boolean; error?: string }>;
  removeProjectIcon: (id: string) => Promise<{ ok: boolean; error?: string }>;
  discoverProjectIcon: (id: string, options?: { force?: boolean }) => Promise<{ ok: boolean; skipped?: boolean; reason?: string; error?: string }>;
  reorderProjects: (fromIndex: number, toIndex: number) => void;
  validateProjectPath: (path: string) => ProjectPathValidationResult;
  synchronizeFromSettings: (settings: DesktopSettings) => void;
  getActiveProject: () => ProjectEntry | null;
}

const safeStorage = getDeferredSafeStorage();
const getProjectOrderKey = (): string => {
  const apiBaseUrl = getRuntimeApiBaseUrl().trim().replace(/\/+$/, '');
  return apiBaseUrl ? `projects:${encodeURIComponent(apiBaseUrl)}:manualOrder` : 'projects:manualOrder';
};

const resolveTildePath = (value: string, homeDir?: string | null): string => {
  const trimmed = value.trim();
  if (!trimmed.startsWith('~')) {
    return trimmed;
  }
  if (!homeDir) {
    return trimmed;
  }
  if (trimmed === '~') {
    return homeDir;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return `${homeDir}${trimmed.slice(1)}`;
  }
  return trimmed;
};

const HEX_COLOR_PATTERN = /^#(?:[\da-fA-F]{3}|[\da-fA-F]{6})$/;

const normalizeDefaultModel = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const separatorIndex = trimmed.indexOf('/');
  if (separatorIndex <= 0 || separatorIndex >= trimmed.length - 1) {
    return undefined;
  }
  return trimmed;
};

const normalizeIconBackground = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
};

const normalizeProjectPath = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  const homeDirectory = safeStorage.getItem('homeDirectory') || useDirectoryStore.getState().homeDirectory || '';
  const expanded = resolveTildePath(trimmed, homeDirectory);

  const normalized = expanded.replace(/\\/g, '/');
  if (normalized === '/') return '/';
  if (/^[A-Za-z]:\/?$/.test(normalized)) return `${normalized.slice(0, 2)}/`;
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
};

const deriveProjectLabel = (path: string): string => {
  const normalized = normalizeProjectPath(path);
  if (!normalized || normalized === '/') {
    return 'Root';
  }
  const segments = normalized.split('/').filter(Boolean);
  const raw = segments[segments.length - 1] || normalized;
  return raw.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
};

const sanitizeProjectIconImage = (value: unknown): ProjectEntry['iconImage'] | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const candidate = value as Record<string, unknown>;
  const mime = typeof candidate.mime === 'string' ? candidate.mime.trim() : '';
  const updatedAt = typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
    ? Math.max(0, Math.round(candidate.updatedAt))
    : 0;
  const source = candidate.source === 'custom' || candidate.source === 'auto'
    ? candidate.source
    : null;

  if (!mime || !updatedAt || !source) {
    return undefined;
  }

  return { mime, updatedAt, source };
};

const resolveUploadMime = (file: File): 'image/png' | 'image/jpeg' | 'image/svg+xml' | null => {
  const rawType = typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  if (rawType === 'image/png' || rawType === 'image/jpeg' || rawType === 'image/svg+xml') {
    return rawType;
  }

  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.svg')) return 'image/svg+xml';

  return null;
};

const readFileAsDataUrl = async (file: File): Promise<string> => {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => {
      reject(new Error('Failed to read icon file'));
    };
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result) {
        reject(new Error('Failed to read icon file'));
        return;
      }
      resolve(result);
    };
    reader.readAsDataURL(file);
  });
};

const sanitizeProjects = (value: unknown): ProjectEntry[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const result: ProjectEntry[] = [];
  const seenIds = new Set<string>();

  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;

    const rawPath = typeof candidate.path === 'string' ? candidate.path.trim() : '';
    if (!rawPath) continue;

    const source = parseProjectSourceBinding(candidate.source);
    const normalize = source?.resourceOwner.kind === 'managed_host' ? (value: string) => value.trim() : normalizeProjectPath;
    const normalizedPath = normalize(rawPath);
    if (!normalizedPath) continue;

    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    if (!id) continue;

    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const project: ProjectEntry = {
      id,
      path: normalizedPath,
      ...(source ? { source } : {}),
      additionalPaths: projectFolders({ path: normalizedPath, additionalPaths: Array.isArray(candidate.additionalPaths)
        ? candidate.additionalPaths.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
          .map(normalize)
        : [] }).slice(1),
    };

    const versionedWorkspace=parseVersionedProjectWorkspace(candidate.versionedWorkspace);
    if(versionedWorkspace)project.versionedWorkspace=versionedWorkspace;
    if (typeof candidate.label === 'string' && candidate.label.trim().length > 0) {
      project.label = candidate.label.trim();
    }
    if (typeof candidate.icon === 'string' && candidate.icon.trim().length > 0) {
      project.icon = candidate.icon.trim();
    }
    if (candidate.iconImage === null) {
      project.iconImage = null;
    } else {
      const iconImage = sanitizeProjectIconImage(candidate.iconImage);
      if (iconImage) {
        project.iconImage = iconImage;
      }
    }
    if (typeof candidate.color === 'string' && candidate.color.trim().length > 0) {
      project.color = candidate.color.trim();
    }
    const defaultModel = normalizeDefaultModel(candidate.defaultModel);
    if (defaultModel) {
      project.defaultModel = defaultModel;
    }
    if (isWorkFocusId(candidate.defaultWorkFocus)) {
      project.defaultWorkFocus = candidate.defaultWorkFocus;
    }
    if (candidate.iconBackground === null) {
      project.iconBackground = null;
    } else {
      const iconBackground = normalizeIconBackground(candidate.iconBackground);
      if (iconBackground) {
        project.iconBackground = iconBackground;
      }
    }
    if (typeof candidate.addedAt === 'number' && Number.isFinite(candidate.addedAt) && candidate.addedAt >= 0) {
      project.addedAt = candidate.addedAt;
    }
    if (typeof candidate.lastOpenedAt === 'number' && Number.isFinite(candidate.lastOpenedAt) && candidate.lastOpenedAt >= 0) {
      project.lastOpenedAt = candidate.lastOpenedAt;
    }
    if (typeof candidate.sidebarCollapsed === 'boolean') {
      project.sidebarCollapsed = candidate.sidebarCollapsed;
    }
    result.push(project);
  }

  return result;
};

const readPersistedManualOrder = (key: string): string[] => {
  try {
    const raw = safeStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};

const createProjectsStore = (signal: AbortSignal) => {
  const orderKey = getProjectOrderKey();
  const pendingProjectRemovals = new Map<string, ConversationOrganizationCommand>();
  let activeProjectSelectionGeneration = 0;
  let loaded = false;
  const loadProjects = async () => {
    const settings = await fetchWebSettings();
    signal.throwIfAborted();
    if (loaded) return;
    if (!settings) throw new Error('Could not load the current Host projects.');
    store.getState().synchronizeFromSettings(settings);
  };
  const persistManualProjectOrder = (order: string[]) => {
    try {
      safeStorage.setItem(orderKey, JSON.stringify(order));
    } catch {
      // Device preference storage is optional.
    }
  };
  const persistProjects = async (projects: ProjectEntry[], activeProjectId: string | null, order?: string[]) => {
    if (signal.aborted) return false;
    const saved = await updateDesktopSettings({ projects, activeProjectId });
    if (signal.aborted) return false;
    if (saved && order) persistManualProjectOrder(order);
    return saved;
  };
  const isCurrentSelection = (generation: number) => !signal.aborted && generation === activeProjectSelectionGeneration;
  const store = createStore<ProjectsStore>()((set, get) => ({
    projects: [],
    activeProjectId: null,
    manualProjectOrder: readPersistedManualOrder(orderKey),

    validateProjectPath: (path: string): ProjectPathValidationResult => {
      if (typeof path !== 'string' || path.trim().length === 0) {
        return { ok: false, reason: 'Provide a directory path.' };
      }

      const normalized = normalizeProjectPath(path);
      if (!normalized) {
        return { ok: false, reason: 'Directory path cannot be empty.' };
      }

      return { ok: true, normalizedPath: normalized };
    },

    addProject: async (path: string, options?: { label?: string; id?: string; additionalPaths?: string[]; source?: ProjectEntry['source'] }) => {
      signal.throwIfAborted();
      if (!loaded) await loadProjects();
      const retained = options?.id ? get().projects.find(project => project.id === options.id) : undefined;
      if (retained) {
        if (!await persistProjects(get().projects, retained.id, get().manualProjectOrder)) throw new Error('Project registration outcome is unknown; retry with the same project.');
        return retained;
      }
      const { validateProjectPath } = get();
      const validation = validateProjectPath(path);
      if (!validation.ok || !validation.normalizedPath) {
        return null;
      }

      const normalizedPath = options?.source?.resourceOwner.kind === 'managed_host' ? path.trim() : validation.normalizedPath;
      const existing = options?.label || options?.additionalPaths?.length ? undefined
        : get().projects.find((project) => projectResourceOwnerKey(project) === projectResourceOwnerKey({ source: options?.source }) && projectPathKey(project.path) === projectPathKey(normalizedPath));
      if (existing) {
        if (!await get().setActiveProject(existing.id)) {
          throw new Error('Failed to persist the selected workspace.');
        }
        return existing;
      }

      const now = Date.now();
      const label = options?.label?.trim() || deriveProjectLabel(normalizedPath);
      const id = options?.id ?? `project_${crypto.randomUUID()}`;
      const entry: ProjectEntry = {
        id,
        path: normalizedPath,
        ...(options?.source ? { source: options.source } : {}),
        additionalPaths: projectFolders({ path: normalizedPath, additionalPaths: options?.additionalPaths?.map(options.source?.resourceOwner.kind === 'managed_host' ? (value: string) => value.trim() : normalizeProjectPath) }).slice(1),
        label,
        color: pickAutoColor(get().projects),
        addedAt: now,
        lastOpenedAt: now,
      };

      const nextProjects = [...get().projects, entry];
      set({ projects: nextProjects });

      if (streamDebugEnabled()) {
        console.info('[ProjectsStore] Added project', entry);
      }

      const activated = await get().setActiveProject(entry.id);
      if (!activated) {
        // Settings may have committed before its response was lost. Retain the stable
        // entry so retry verifies/reuses it instead of creating a second project.
        throw new Error('Project registration outcome is unknown; retry with the same project.');
      }
      if (entry.source?.resourceOwner.kind !== 'managed_host') void get().discoverProjectIcon(entry.id);
      return entry;
    },

    updateProjectFolders: async (id, folders, source) => {
      signal.throwIfAborted();
      const binding = source ?? get().projects.find(project => project.id === id)?.source;
      const normalized = folders.map(binding?.resourceOwner.kind === 'managed_host' ? (value: string) => value.trim() : normalizeProjectPath).filter(Boolean);
      const path = normalized[0];
      if (!path) throw new Error('A project needs at least one folder.');
      const current = get();
      const previous = current.projects.find((project) => project.id === id);
      if (!previous) throw new Error('Project no longer exists.');
      const updated = { ...previous, source: binding, path, additionalPaths: projectFolders({ path, additionalPaths: normalized.slice(1) }).slice(1) };
      const projects = current.projects.map((project) => project.id === id ? updated : project);
      set({ projects });
      if (!await persistProjects(projects, current.activeProjectId, current.manualProjectOrder).catch(() => false)) {
        signal.throwIfAborted();
        const rollback = get().projects.map((project) => project === updated ? previous : project);
        set({ projects: rollback });
        throw new Error('Failed to save project folders.');
      }
    },

    removeProject: async (id: string) => {
      signal.throwIfAborted();
      if (!loaded) await loadProjects();
      const api = getRegisteredRuntimeAPIs()?.conversationOrganization;
      if (!api) throw new Error('Conversation organization is unavailable; project was not removed.');
      let command = pendingProjectRemovals.get(id);
      if (!command) {
        const snapshot = await api.read();
        signal.throwIfAborted();
        const node = snapshot.containers.find(container => container.projectId === id);
        if (node) {
          const parent = snapshot.containers.find(container => container.id === node.parentId);
          command = { key: `project-remove:${crypto.randomUUID()}`, operation: { action: 'dissolve', id: node.id,
            expectedRevision: node.revision, parents: [
              { containerId: node.parentId, childrenRevision: parent?.childrenRevision ?? snapshot.rootRevision },
              { containerId: node.id, childrenRevision: node.childrenRevision },
            ] } };
          pendingProjectRemovals.set(id, command);
        }
      }
      const current = get();
      const nextProjects = current.projects.filter((project) => project.id !== id);
      let nextActiveId = current.activeProjectId;

      if (current.activeProjectId === id) {
        nextActiveId = null;
      }

      const nextManualOrder = get().manualProjectOrder.filter((oid) => oid !== id);
      if (!await persistProjects(nextProjects, nextActiveId, nextManualOrder)) throw new Error('Project removal outcome is unknown; retry to verify it.');
      signal.throwIfAborted();
      set({ projects: nextProjects, activeProjectId: nextActiveId, manualProjectOrder: nextManualOrder });
      activeProjectSelectionGeneration += 1;
      if (command) {
        const result = await api.project({ projectId: id, command });
        signal.throwIfAborted();
        if (result.navigation !== 'completed') {
          if (result.failure?.code === 'conflict') pendingProjectRemovals.delete(id);
          throw new Error(`Project registration removed; navigation cleanup is pending. ${result.failure?.message ?? 'Retry to complete it.'}`);
        }
        pendingProjectRemovals.delete(id);
      }

      if (nextActiveId) {
        const nextActive = nextProjects.find((project) => project.id === nextActiveId);
        if (nextActive && nextActive.source?.resourceOwner.kind !== 'managed_host') {
          const generation=activeProjectSelectionGeneration;
          void projectExecutionPath(nextActive).then(directory=>{
            if(isCurrentSelection(generation)&&get().activeProjectId===nextActive.id)useDirectoryStore.getState().setDirectory(directory,{showOverlay:false});
          }).catch(error=>console.warn('[Projects] Workspace selection failed',error));
        }
      } else {
        void useDirectoryStore.getState().goHome();
      }
    },

    setActiveProject: async (id: string | null) => {
      if (signal.aborted) return false;
      const { projects, activeProjectId } = get();
      if (activeProjectId === id) {
        return true;
      }
      const selectionGeneration = ++activeProjectSelectionGeneration;
      if (id === null) {
        const persisted = await persistProjects(projects, null, get().manualProjectOrder).catch(() => false);
        if (!isCurrentSelection(selectionGeneration) || !persisted) return false;
        set({ activeProjectId: null });
        await useDirectoryStore.getState().goHome();
        return true;
      }
      const target = projects.find((project) => project.id === id);
      if (!target) {
        return false;
      }

      const executionPath=target.source?.resourceOwner.kind === 'managed_host' ? target.path : await projectExecutionPath(target).catch(()=>null);
      if (!executionPath || !isCurrentSelection(selectionGeneration)) return false;
      const currentProjects = get().projects;
      if (currentProjects.find(project => project.id === id) !== target) return false;
      const now = Date.now();
      const nextProjects = currentProjects.map((project) =>
        project.id === id ? { ...project, lastOpenedAt: now } : project
      );

      const persisted = await persistProjects(nextProjects, id, get().manualProjectOrder).catch(() => false);
      if (!isCurrentSelection(selectionGeneration) || !persisted) return false;
      set({ projects: nextProjects, activeProjectId: id });
      if (target.source?.resourceOwner.kind !== 'managed_host') useDirectoryStore.getState().setDirectory(executionPath, { showOverlay: false });
      return true;
    },

    setActiveProjectIdOnly: (id: string | null) => {
      if (signal.aborted) return;
      activeProjectSelectionGeneration += 1;
      const { projects, activeProjectId } = get();
      if (activeProjectId === id) {
        return;
      }
      if (id === null) {
        set({ activeProjectId: null });
        void persistProjects(projects, null, get().manualProjectOrder);
        return;
      }
      const target = projects.find((project) => project.id === id);
      if (!target) {
        return;
      }

      const now = Date.now();
      const nextProjects = projects.map((project) =>
        project.id === id ? { ...project, lastOpenedAt: now } : project
      );

      set({ projects: nextProjects, activeProjectId: id });
      void persistProjects(nextProjects, id, get().manualProjectOrder);
    },

    renameProject: (id: string, label: string) => {
      const trimmed = label.trim();
      if (!trimmed) {
        return;
      }

      const { projects, activeProjectId } = get();
      const nextProjects = projects.map((project) =>
        project.id === id ? { ...project, label: trimmed } : project
      );
      set({ projects: nextProjects });
      void persistProjects(nextProjects, activeProjectId, get().manualProjectOrder);
    },

    updateProjectMeta: (id: string, meta: {
      label?: string;
      icon?: string | null;
      color?: string | null;
      iconBackground?: string | null;
      defaultModel?: string | null;
      defaultWorkFocus?: WorkFocusId;
    }) => {
      const { projects, activeProjectId } = get();
      const nextProjects = projects.map((project) => {
        if (project.id !== id) return project;
        const updated = { ...project };
        if (meta.label !== undefined) {
          const trimmed = meta.label.trim();
          if (trimmed) updated.label = trimmed;
        }
        if (meta.icon !== undefined) updated.icon = meta.icon;
        if (meta.color !== undefined) updated.color = meta.color;
        if (meta.iconBackground !== undefined) {
          updated.iconBackground = normalizeIconBackground(meta.iconBackground);
        }
        if (meta.defaultModel !== undefined) {
          const normalized = normalizeDefaultModel(meta.defaultModel);
          if (normalized) {
            updated.defaultModel = normalized;
          } else {
            delete updated.defaultModel;
          }
        }
        if (meta.defaultWorkFocus !== undefined) updated.defaultWorkFocus = meta.defaultWorkFocus;
        return updated;
      });
      set({ projects: nextProjects });
      void persistProjects(nextProjects, activeProjectId, get().manualProjectOrder);
    },

    uploadProjectIcon: async (id: string, file: File) => {
      const mime = resolveUploadMime(file);
      if (!mime) {
        return { ok: false, error: 'Only PNG, JPEG, and SVG are supported' };
      }
      if (!Number.isFinite(file.size) || file.size <= 0) {
        return { ok: false, error: 'Icon file is empty' };
      }
      if (file.size > 5 * 1024 * 1024) {
        return { ok: false, error: 'Icon exceeds size limit (5 MB)' };
      }

      try {
        signal.throwIfAborted();
        const dataUrl = await readFileAsDataUrl(file);
        signal.throwIfAborted();
        const normalizedDataUrl = dataUrl.replace(/^data:[^;]+;/i, `data:${mime};`);

        const response = await runtimeFetch(`/api/projects/${encodeURIComponent(id)}/icon`, {
          method: 'PUT',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ dataUrl: normalizedDataUrl }),
        });

        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as { error?: string } | null;
          return { ok: false, error: payload?.error || 'Failed to upload project icon' };
        }

        const payload = (await response.json().catch(() => null)) as { settings?: DesktopSettings } | null;
        signal.throwIfAborted();
        if (payload?.settings) {
          get().synchronizeFromSettings(payload.settings);
        }
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: message || 'Failed to upload project icon' };
      }
    },

    removeProjectIcon: async (id: string) => {
      try {
        signal.throwIfAborted();
        const response = await runtimeFetch(`/api/projects/${encodeURIComponent(id)}/icon`, {
          method: 'DELETE',
          signal,
          headers: {
            Accept: 'application/json',
          },
        });

        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as { error?: string } | null;
          return { ok: false, error: payload?.error || 'Failed to remove project icon' };
        }

        const payload = (await response.json().catch(() => null)) as { settings?: DesktopSettings } | null;
        signal.throwIfAborted();
        if (payload?.settings) {
          get().synchronizeFromSettings(payload.settings);
        }
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: message || 'Failed to remove project icon' };
      }
    },

    discoverProjectIcon: async (id: string, options?: { force?: boolean }) => {
      try {
        signal.throwIfAborted();
        const response = await runtimeFetch(`/api/projects/${encodeURIComponent(id)}/icon/discover`, {
          method: 'POST',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ force: options?.force === true }),
        });

        const payload = (await response.json().catch(() => null)) as {
          error?: string;
          skipped?: boolean;
          reason?: string;
          settings?: DesktopSettings;
        } | null;

        if (!response.ok) {
          return { ok: false, error: payload?.error || 'Failed to discover project icon' };
        }

        signal.throwIfAborted();
        if (payload?.settings) {
          get().synchronizeFromSettings(payload.settings);
        }

        return {
          ok: true,
          skipped: payload?.skipped === true,
          reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: message || 'Failed to discover project icon' };
      }
    },

    reorderProjects: (fromIndex: number, toIndex: number) => {
      const { projects, activeProjectId } = get();
      if (
        fromIndex < 0 ||
        fromIndex >= projects.length ||
        toIndex < 0 ||
        toIndex >= projects.length ||
        fromIndex === toIndex
      ) {
        return;
      }

      const nextProjects = [...projects];
      const [moved] = nextProjects.splice(fromIndex, 1);
      nextProjects.splice(toIndex, 0, moved);

      const newOrder = nextProjects.map((p) => p.id);
      set({ projects: nextProjects, manualProjectOrder: newOrder });
      void persistProjects(nextProjects, activeProjectId, newOrder);
    },

    synchronizeFromSettings: (settings: DesktopSettings) => {
      if (signal.aborted) return;
      loaded = true;
      const incomingProjects = sanitizeProjects(settings.projects ?? []);
      const requestedActive = typeof settings.activeProjectId === 'string' && settings.activeProjectId.trim()
        ? settings.activeProjectId.trim()
        : null;
      const incomingActive = requestedActive && incomingProjects.some((project) => project.id === requestedActive)
        ? requestedActive
        : null;

      const current = get();

      const projectsChanged = JSON.stringify(current.projects) !== JSON.stringify(incomingProjects);
      const activeChanged = current.activeProjectId !== incomingActive;

      if (!projectsChanged && !activeChanged) {
        return;
      }

      const incomingIds = new Set(incomingProjects.map((p) => p.id));
      const cleanedOrder = get().manualProjectOrder.filter((id) => incomingIds.has(id));
      set({ projects: incomingProjects, activeProjectId: incomingActive, manualProjectOrder: cleanedOrder });
      persistManualProjectOrder(cleanedOrder);

      if (incomingActive) {
        const activeProject = incomingProjects.find((project) => project.id === incomingActive);
        if (activeProject && activeProject.source?.resourceOwner.kind !== 'managed_host') {
          const selectedGeneration=activeProjectSelectionGeneration;
          void projectExecutionPath(activeProject).then(directory=>{
            if(isCurrentSelection(selectedGeneration)&&get().activeProjectId===activeProject.id)useDirectoryStore.getState().setDirectory(directory,{showOverlay:false});
          }).catch(()=>undefined);
        }
      } else if (activeChanged) {
        void useDirectoryStore.getState().goHome();
      }
    },

    getActiveProject: () => {
      const { projects, activeProjectId } = get();
      if (!activeProjectId) {
        return null;
      }
      return projects.find((project) => project.id === activeProjectId) ?? null;
    },

  }));
  signal.addEventListener('abort', () => pendingProjectRemovals.clear(), { once: true });
  const setState: typeof store.setState = (patch, replace?: boolean) => {
    const value = typeof patch === 'function' ? patch(store.getState()) : patch;
    if (value.projects !== undefined) loaded = true;
    if (replace) store.setState(value as ProjectsStore, true);
    else store.setState(value);
  };
  return { getState: store.getState, getInitialState: store.getInitialState, subscribe: store.subscribe, setState };
};

const projectsOwner = Symbol('Host project registry');
const getProjectsStore = () => getHostSessionResource(projectsOwner, createProjectsStore);
const setProjectState: ReturnType<typeof getProjectsStore>['setState'] = (patch, replace?: boolean) => {
  const store = getProjectsStore();
  if (replace) store.setState(patch as ProjectsStore | ((state: ProjectsStore) => ProjectsStore), true);
  else store.setState(patch);
};
export const useProjectsStore = Object.assign(function useProjects<T>(selector: (state: ProjectsStore) => T): T {
  useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return useStore(getProjectsStore(), selector);
}, {
  getState: () => getProjectsStore().getState(),
  setState: setProjectState,
});

if (typeof window !== 'undefined') {
  window.addEventListener('varin:settings-synced', (event: Event) => {
    const detail = (event as CustomEvent<DesktopSettings>).detail;
    if (detail && typeof detail === 'object') {
      useProjectsStore.getState().synchronizeFromSettings(detail);
    }
  });
}
