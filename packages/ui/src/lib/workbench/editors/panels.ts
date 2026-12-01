import { getHostSessionResource } from '@varin/application-client';
import type {
  WorkbenchOutputSnapshot,
  WorkbenchPanelId,
  WorkbenchPanelLayout,
  WorkbenchProblemsSnapshot,
} from './types';

type PanelSnapshot = {
  layout: WorkbenchPanelLayout;
  problems: WorkbenchProblemsSnapshot;
  output: WorkbenchOutputSnapshot;
};

const defaults = (workspaceId: string): PanelSnapshot => ({
  layout: { workspaceId, visible: false, activePanelId: 'terminal', size: 0.3 },
  problems: { status: 'empty' },
  output: { status: 'empty' },
});

export const HIDDEN_WORKBENCH_PANEL = defaults('');
const panelSessionKey = Symbol('editor workbench panels');

function createWorkbenchPanelSession(signal: AbortSignal) {
  type Entry = { snapshot: PanelSnapshot; listeners: Set<() => void> };
  const entries = new Map<string, Entry>();
  const getEntry = (workspaceId: string): Entry => {
    let entry = entries.get(workspaceId);
    if (!entry) {
      entry = { snapshot: defaults(workspaceId), listeners: new Set() };
      if (!signal.aborted) entries.set(workspaceId, entry);
    }
    return entry;
  };

  const update = (entry: Entry, patch: Partial<PanelSnapshot>): void => {
    if (signal.aborted) return;
    entry.snapshot = { ...entry.snapshot, ...patch };
    for (const listener of entry.listeners) listener();
  };

  signal.addEventListener('abort', () => entries.clear(), { once: true });
  return {
    getSnapshot: (workspaceId: string): PanelSnapshot => entries.get(workspaceId)?.snapshot ?? HIDDEN_WORKBENCH_PANEL,
    subscribe(workspaceId: string, listener: () => void): () => void {
      if (signal.aborted) return () => {};
      const entry = getEntry(workspaceId);
      entry.listeners.add(listener);
      return () => { entry.listeners.delete(listener); };
    },
    setLayout(workspaceId: string, patch: Partial<Omit<WorkbenchPanelLayout, 'workspaceId'>>): WorkbenchPanelLayout {
      const entry = getEntry(workspaceId);
      const current = entry.snapshot.layout;
      const layout = { ...current, ...patch };
      if (layout.visible === current.visible && layout.activePanelId === current.activePanelId && layout.size === current.size) {
        return current;
      }
      update(entry, { layout });
      return layout;
    },
    setProblems(workspaceId: string, problems: WorkbenchProblemsSnapshot): void {
      update(getEntry(workspaceId), { problems });
    },
    setOutput(workspaceId: string, output: WorkbenchOutputSnapshot): void {
      update(getEntry(workspaceId), { output });
    },
  };
}

export const getWorkbenchPanelSession = () => getHostSessionResource(panelSessionKey, createWorkbenchPanelSession);

export const showWorkbenchPanel = (workspaceId: string, panelId: WorkbenchPanelId): WorkbenchPanelLayout =>
  getWorkbenchPanelSession().setLayout(workspaceId, { visible: true, activePanelId: panelId });
